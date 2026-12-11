/**
 * 应急告警的信道层：HTTP 邮件 API（主）+ SMTP（备）。
 *
 * 这里只负责"把一封已经写好的信交给服务商"，不关心收件人是谁、密钥是什么。
 * 供应商差异收敛成三种内置模板（resend / sendgrid / custom），
 * 其它厂商（阿里云邮件推送、腾讯云 SES、企业自建网关）统一用 custom：
 * 配一个 JSON 模板，把 ${to} / ${subject} / ${text} / ${html} 等占位符交给它替换。
 *
 * 依赖：fetch（HTTP）、node:fs（读附件）、Buffer（Base64）。
 */
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { sanitizeAddress, sendSmtp } from './smtp.mjs';

export const HTTP_PROVIDERS = ['custom', 'resend', 'sendgrid'];

export const PROVIDER_DEFAULT_URL = {
  resend: 'https://api.resend.com/emails',
  sendgrid: 'https://api.sendgrid.com/v3/mail/send',
  custom: '',
};

function jsonLiteral(value) {
  // 把值塞进 JSON 模板时，用 JSON.stringify 去掉最外层引号，避免二次转义把模板弄坏
  return JSON.stringify(String(value ?? '')).slice(1, -1);
}

function applyTemplate(template, values) {
  return String(template).replace(/\$\{([a-z_]+)\}/gi, (whole, name) => {
    if (Object.prototype.hasOwnProperty.call(values, name)) return String(values[name]);
    return whole;
  });
}

function authHeaders({ apiKey, authHeader = 'Authorization', authScheme = 'Bearer' }) {
  if (!apiKey) return {};
  const header = String(authHeader || 'Authorization').trim();
  if (!header) return {};
  const scheme = String(authScheme ?? 'Bearer').trim();
  return { [header]: scheme ? `${scheme} ${apiKey}` : String(apiKey) };
}

/** 读取附件；超过上限直接抛错，不静默截断 */
export function readAttachments(list = [], { maxBytes = 8 * 1024 * 1024 } = {}) {
  const out = [];
  let total = 0;
  for (const item of Array.isArray(list) ? list : []) {
    const file = path.resolve(String(item.path || item));
    const stat = statSync(file);
    if (!stat.isFile()) throw new Error(`附件不是普通文件: ${file}`);
    total += stat.size;
    if (total > maxBytes) throw new Error(`附件总大小超过上限 ${Math.round(maxBytes / 1024)}KB`);
    out.push({
      path: file,
      filename: item.filename || path.basename(file),
      contentType: item.contentType || 'application/octet-stream',
      content: readFileSync(file).toString('base64'),
      size: stat.size,
    });
  }
  return out;
}

/**
 * 构造一次 HTTP 邮件请求。
 * @param {object} options
 * @param {'custom'|'resend'|'sendgrid'} [options.provider]
 * @param {string} [options.url] 覆盖供应商默认地址
 * @param {string} [options.apiKey]
 * @param {string} [options.authHeader]
 * @param {string} [options.authScheme]
 * @param {string} [options.from] 发件人，可含显示名（"网关 <a@b>"）
 * @param {string|string[]} [options.to]
 * @param {string} [options.subject]
 * @param {string} [options.text]
 * @param {string} [options.html]
 * @param {string} [options.template] custom 的 JSON 模板
 * @param {object} [options.headers] 额外请求头
 * @param {Array} [options.attachments]
 * @returns {{url: string, method: string, headers: object, body: string, provider: string}}
 */
export function buildMailRequest({
  provider = 'custom',
  url,
  apiKey,
  authHeader = 'Authorization',
  authScheme = 'Bearer',
  from,
  fromName,
  to,
  subject,
  text,
  html,
  template,
  headers = {},
  attachments = [],
  eventId,
  severity,
}) {
  const kind = HTTP_PROVIDERS.includes(provider) ? provider : 'custom';
  const endpoint = String(url || PROVIDER_DEFAULT_URL[kind] || '').trim();
  if (!endpoint) throw new Error('未配置 HTTP 邮件 API 地址');

  const recipients = (Array.isArray(to) ? to : [to]).map(sanitizeAddress).filter(Boolean);
  if (recipients.length === 0) throw new Error('没有合法收件人');

  const sender = sanitizeAddress(from);
  if (!sender) throw new Error('发件人地址不合法');
  const displayName = fromName ? String(fromName) : '';
  const fromWithName = displayName
    ? `${displayName.replace(/["\r\n]/g, '')} <${sender}>`
    : sender;

  const baseHeaders = {
    'content-type': 'application/json; charset=utf-8',
    'user-agent': 'ascend-smart-gateway/emergency',
    ...authHeaders({ apiKey, authHeader, authScheme }),
    ...Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [String(k), String(v)])),
  };

  let payload;
  if (kind === 'resend') {
    payload = {
      from: fromWithName,
      to: recipients,
      subject,
      text,
      html,
      ...(attachments.length > 0
        ? { attachments: attachments.map((a) => ({ filename: a.filename, content: a.content })) }
        : {}),
    };
  } else if (kind === 'sendgrid') {
    payload = {
      personalizations: [{ to: recipients.map((email) => ({ email })) }],
      from: { email: sender, ...(displayName ? { name: displayName } : {}) },
      subject,
      content: [
        { type: 'text/plain', value: text || '' },
        { type: 'text/html', value: html || '' },
      ].filter((item) => item.value),
      ...(attachments.length > 0
        ? {
            attachments: attachments.map((a) => ({
              content: a.content,
              filename: a.filename,
              type: a.contentType,
              disposition: 'attachment',
            })),
          }
        : {}),
    };
  } else if (template && String(template).trim()) {
    const rendered = applyTemplate(template, {
      to: jsonLiteral(recipients[0]),
      to_list: recipients.map((email) => `"${jsonLiteral(email)}"`).join(','),
      from: jsonLiteral(sender),
      from_name: jsonLiteral(displayName),
      subject: jsonLiteral(subject),
      text: jsonLiteral(text),
      html: jsonLiteral(html),
      event_id: jsonLiteral(eventId),
      severity: jsonLiteral(severity),
    });
    let parsed;
    try {
      parsed = JSON.parse(rendered);
    } catch (e) {
      throw new Error(`邮件模板不是合法 JSON（${e.message}）。模板里的占位符必须放在引号内，例如 {"to":"\${to}"}`);
    }
    payload = parsed;
  } else {
    payload = {
      from: fromWithName,
      to: recipients,
      subject,
      text,
      html,
      ...(attachments.length > 0
        ? { attachments: attachments.map((a) => ({ filename: a.filename, content: a.content, contentType: a.contentType })) }
        : {}),
    };
  }

  return {
    url: endpoint,
    method: 'POST',
    headers: baseHeaders,
    body: JSON.stringify(payload),
    provider: kind,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 发送 HTTP 邮件，带指数退避重试。
 * 429 / 5xx / 网络错误会重试；其余 4xx 直接失败（是配置或密钥问题，重试没意义）。
 */
export async function sendHttpMail(options, {
  fetchImpl = fetch,
  timeoutMs = 10_000,
  retries = 2,
  retryBaseMs = 800,
  sleepImpl = sleep,
} = {}) {
  const request = buildMailRequest(options);
  const maxAttempts = Math.max(1, Math.min(5, Number(retries) + 1));
  let last = { ok: false, status: null, error: '未执行', attempts: 0, providerId: null };

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    try {
      const res = await fetchImpl(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal,
      });
      const text = await res.text().catch(() => '');
      let providerId = null;
      try {
        const parsed = JSON.parse(text);
        providerId = parsed && (parsed.id || parsed.data?.id || parsed.messageId || parsed.RequestId) || null;
      } catch {
        /* 非 JSON 响应不影响判定 */
      }
      last = {
        ok: res.ok,
        status: res.status,
        providerId,
        error: res.ok ? null : `HTTP ${res.status}${text ? `：${text.slice(0, 300)}` : ''}`,
        attempts: attempt,
        responseText: text.slice(0, 500),
      };
      if (res.ok) return last;
      if (!(res.status === 429 || res.status >= 500)) return last;
    } catch (e) {
      last = { ok: false, status: null, error: e.message, attempts: attempt, providerId: null };
    }
    if (attempt < maxAttempts) await sleepImpl(retryBaseMs * 2 ** (attempt - 1));
  }
  return last;
}

/**
 * 按配置顺序投递：HTTP 优先，SMTP 兜底。任何一跳成功即返回。
 * @returns {Promise<{ok: boolean, transport: string, attempts: number, httpStatus: number|null,
 *   providerId: string|null, error: string|null, tried: string[]}>}
 */
export async function deliverMail({
  mail = {},
  smtp = {},
  message,
  fetchImpl = fetch,
  sleepImpl = sleep,
} = {}) {
  const tried = [];
  const recipients = (Array.isArray(message.to) ? message.to : [message.to]).filter(Boolean);
  const attachments = message.attachments || [];

  if (mail && mail.url) {
    tried.push('http');
    const result = await sendHttpMail(
      {
        provider: mail.provider,
        url: mail.url,
        apiKey: mail.apiKey,
        authHeader: mail.authHeader,
        authScheme: mail.authScheme,
        from: mail.from,
        fromName: mail.fromName,
        to: recipients,
        subject: message.subject,
        text: message.text,
        html: message.html,
        template: mail.template,
        headers: mail.headers,
        attachments,
        eventId: message.eventId,
        severity: message.severity,
      },
      {
        fetchImpl,
        timeoutMs: mail.timeoutMs,
        retries: mail.retries,
        retryBaseMs: mail.retryBaseMs,
        sleepImpl,
      },
    );
    if (result.ok) {
      return {
        ok: true,
        transport: 'http',
        attempts: result.attempts,
        httpStatus: result.status,
        providerId: result.providerId,
        error: null,
        tried,
      };
    }
    // HTTP 失败但没配 SMTP：直接返回 HTTP 的错误，便于排障
    if (!smtp || !smtp.host) {
      return {
        ok: false,
        transport: 'http',
        attempts: result.attempts,
        httpStatus: result.status,
        providerId: null,
        error: result.error,
        tried,
      };
    }
  }

  if (smtp && smtp.host) {
    tried.push('smtp');
    try {
      const result = await sendSmtp({
        host: smtp.host,
        port: smtp.port,
        secure: smtp.secure,
        starttls: smtp.starttls,
        user: smtp.user,
        pass: smtp.pass,
        from: smtp.from || mail.from,
        to: recipients,
        subject: message.subject,
        text: message.text,
        html: message.html,
        attachments,
        timeoutMs: smtp.timeoutMs || mail.timeoutMs,
        rejectUnauthorized: smtp.rejectUnauthorized !== false,
        ehloName: smtp.ehloName,
      });
      return {
        ok: true,
        transport: 'smtp',
        attempts: 1,
        httpStatus: null,
        providerId: result.messageId,
        error: null,
        tried,
      };
    } catch (e) {
      return {
        ok: false,
        transport: 'smtp',
        attempts: 1,
        httpStatus: null,
        providerId: null,
        error: e.message,
        tried,
      };
    }
  }

  return {
    ok: false,
    transport: 'none',
    attempts: 0,
    httpStatus: null,
    providerId: null,
    error: '邮件通道未配置（HTTP 邮件 API 与 SMTP 均为空）',
    tried,
  };
}
