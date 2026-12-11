/**
 * 极简 SMTP 客户端：只做"把一封告警信投出去"，不做队列、不做账号管理。
 *
 * 为什么自带一个 SMTP 实现：局点里最常见的应急条件恰恰是"公网 HTTP 出去不通，
 * 只有内网邮件中继能用"。HTTP 邮件 API 是主通道，SMTP 是兜底通道，
 * 两者都只依赖 Node 内置模块（node:net / node:tls / node:crypto / node:fs / node:dns）。
 *
 * 支持：
 *   * 25 明文 / 587 STARTTLS / 465 隐式 TLS
 *   * AUTH PLAIN 与 AUTH LOGIN
 *   * multipart/alternative（纯文本 + HTML），可选 file 附件
 *   * 多收件人、超时、错误码原样带回
 *
 * 不支持（也不需要）：DKIM 签名、8BITMIME 协商、批量并发投递。
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

const CRLF = '\r\n';
const DEFAULT_TIMEOUT_MS = 12_000;

/** 地址里不允许出现换行：防头注入（收件人来自 CSV，必须视为不可信输入） */
export function sanitizeAddress(addr) {
  const text = String(addr || '').replace(/[\r\n]+/g, ' ').trim();
  if (!text) return '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text.replace(/^.*<([^>]+)>.*$/, '$1'))) return '';
  return text;
}

/** 非 ASCII 头（中文主题/发件人）按 RFC 2047 编码 */
export function encodeHeader(value) {
  const text = String(value || '');
  if (/^[\x20-\x7E]*$/.test(text)) return text;
  return `=?UTF-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`;
}

function wrapBase64(text, width = 76) {
  const b64 = Buffer.from(String(text), 'utf8').toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += width) lines.push(b64.slice(i, i + width));
  return lines.join(CRLF);
}

function formatDate(date = new Date()) {
  return date.toUTCString();
}

/**
 * 构造完整 MIME 报文。
 * @param {{from: string, to: string[], subject: string, text: string, html?: string,
 *   attachments?: Array<{path: string, filename?: string, contentType?: string}>, date?: Date}} msg
 */
export function buildMimeMessage({ from, to, subject, text, html, attachments = [], date = new Date() }) {
  const fromAddr = sanitizeAddress(from);
  if (!fromAddr) throw new Error('发件人地址不合法');
  const recipients = (Array.isArray(to) ? to : [to]).map(sanitizeAddress).filter(Boolean);
  if (recipients.length === 0) throw new Error('没有合法收件人');

  const domain = (fromAddr.replace(/^.*@/, '') || 'smart-gate.local').replace(/[^A-Za-z0-9.-]/g, '');
  const messageId = `<${randomBytes(12).toString('hex')}.${Date.now()}@${domain}>`;
  const altBoundary = `=_smartgate_alt_${randomBytes(9).toString('hex')}`;
  const mixedBoundary = `=_smartgate_mix_${randomBytes(9).toString('hex')}`;
  const hasAttachments = attachments.length > 0;

  const headers = [
    `From: ${fromAddr}`,
    `To: ${recipients.join(', ')}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${formatDate(date)}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'X-Mailer: ascend-smart-gateway-emergency',
    `Content-Type: ${hasAttachments ? `multipart/mixed; boundary="${mixedBoundary}"` : `multipart/alternative; boundary="${altBoundary}"`}`,
  ];

  const alternative = [
    `--${altBoundary}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(text || ''),
    `--${altBoundary}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrapBase64(html || `<pre>${(text || '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))}</pre>`),
    `--${altBoundary}--`,
    '',
  ].join(CRLF);

  let body = alternative;
  if (hasAttachments) {
    const parts = [
      `--${mixedBoundary}`,
      `Content-Type: multipart/alternative; boundary="${altBoundary}"`,
      '',
      alternative,
    ];
    for (const item of attachments) {
      const file = path.resolve(item.path);
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      const name = item.filename || path.basename(file);
      const content = readFileSync(file).toString('base64');
      const lines = [];
      for (let i = 0; i < content.length; i += 76) lines.push(content.slice(i, i + 76));
      parts.push(
        `--${mixedBoundary}`,
        `Content-Type: ${item.contentType || 'application/octet-stream'}; name="${name}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${name}"`,
        '',
        lines.join(CRLF),
        '',
      );
    }
    parts.push(`--${mixedBoundary}--`, '');
    body = parts.join(CRLF);
  }

  return `${headers.join(CRLF)}${CRLF}${CRLF}${body}`;
}

/** 行协议读取器：按 SMTP 的多行应答规则收齐一个应答 */
class SmtpReader {
  constructor(socket) {
    this.socket = null;
    this.buffer = '';
    this.queue = [];
    this.waiters = [];
    this.onData = (chunk) => {
      this.buffer += chunk.toString('utf8');
      this.drain();
    };
    this.onClose = (err) => {
      this.fail(err instanceof Error ? err : new Error('SMTP 连接已关闭'));
    };
    if (socket) this.attach(socket);
  }

  attach(socket) {
    this.detach();
    this.socket = socket;
    this.buffer = '';
    socket.on('data', this.onData);
    socket.once('error', this.onClose);
    socket.once('close', () => this.onClose(new Error('SMTP 连接已关闭')));
  }

  detach() {
    if (!this.socket) return;
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onClose);
    this.socket = null;
  }

  drain() {
    for (;;) {
      const lines = this.buffer.split(/\r?\n/);
      // 最后一段可能不完整，留在缓冲里等下一次 data
      this.buffer = lines.pop() ?? '';
      let complete = null;
      const collected = [];
      for (const line of lines) {
        if (!line) continue;
        collected.push(line);
        const m = /^(\d{3})([ -])/.exec(line);
        if (m && m[2] === ' ') {
          complete = { code: Number(m[1]), lines: collected.slice(), text: collected.join('\n') };
          break;
        }
      }
      if (!complete) return;
      this.queue.push(complete);
      this.flush();
    }
  }

  flush() {
    while (this.waiters.length > 0 && this.queue.length > 0) {
      const waiter = this.waiters.shift();
      clearTimeout(waiter.timer);
      waiter.resolve(this.queue.shift());
    }
  }

  fail(error) {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  read(timeoutMs) {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new Error(`SMTP 应答超时（${timeoutMs}ms）`));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }
}

function connectSocket({ host, port, secure, timeoutMs, rejectUnauthorized }) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const done = (socket) => {
      socket.setNoDelay?.(true);
      resolve(socket);
    };
    const fail = (e) => reject(e instanceof Error ? e : new Error(String(e)));
    let socket;
    try {
      socket = secure
        ? tls.connect({ host, port, servername: host, rejectUnauthorized, timeout: timeoutMs })
        : net.createConnection({ host, port, timeout: timeoutMs });
    } catch (e) {
      fail(e);
      return;
    }
    const timer = setTimeout(() => {
      socket.destroy();
      fail(new Error(`SMTP 连接超时（${timeoutMs}ms，${host}:${port}）`));
    }, timeoutMs);
    socket.once(secure ? 'secureConnect' : 'connect', () => {
      clearTimeout(timer);
      done(socket);
    });
    socket.once('timeout', () => {
      clearTimeout(timer);
      socket.destroy();
      fail(new Error(`SMTP 连接超时（${timeoutMs}ms，${host}:${port}，已等待 ${Date.now() - startedAt}ms）`));
    });
    socket.once('error', (e) => {
      clearTimeout(timer);
      fail(e);
    });
  });
}

function upgradeToTls(socket, { host, timeoutMs, rejectUnauthorized }) {
  return new Promise((resolve, reject) => {
    const secureSocket = tls.connect(
      { socket, servername: host, rejectUnauthorized, timeout: timeoutMs },
      () => resolve(secureSocket),
    );
    secureSocket.once('error', reject);
  });
}

async function smtpCommand(reader, socket, line, expected, timeoutMs) {
  socket.write(`${line}${CRLF}`);
  const response = await reader.read(timeoutMs);
  if (!expected.includes(response.code)) {
    throw new Error(`SMTP ${line.split(' ')[0]} 被拒绝：[${response.code}] ${response.lines.join(' | ')}`);
  }
  return response;
}

/** 把 AUTH 能力从 EHLO 应答里解析出来 */
function parseCapabilities(response) {
  const caps = new Set();
  for (const line of response.lines) {
    const text = line.slice(4).trim().toUpperCase();
    if (!text) continue;
    caps.add(text.split(/\s+/)[0]);
  }
  return caps;
}

/**
 * 发送一封邮件。
 * @returns {Promise<{ok: true, transport: 'smtp', messageId: string, response: string}>}
 */
export async function sendSmtp({
  host,
  port = 465,
  secure = port === 465,
  starttls = port !== 465,
  user,
  pass,
  from,
  to,
  subject,
  text,
  html,
  attachments = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  rejectUnauthorized = true,
  ehloName = 'smart-gate.local',
} = {}) {
  if (!host) throw new Error('未配置 SMTP 服务器');
  const recipients = (Array.isArray(to) ? to : [to]).map(sanitizeAddress).filter(Boolean);
  if (recipients.length === 0) throw new Error('没有合法收件人');
  const sender = sanitizeAddress(from);
  if (!sender) throw new Error('发件人地址不合法');

  const message = buildMimeMessage({ from: sender, to: recipients, subject, text, html, attachments });
  const messageId = (/(?:^|\n)Message-ID:\s*(.+)/.exec(message) || [])[1] || null;

  let socket = await connectSocket({ host, port, secure, timeoutMs, rejectUnauthorized });
  const reader = new SmtpReader(socket);
  try {
    const greeting = await reader.read(timeoutMs);
    if (greeting.code !== 220) throw new Error(`SMTP 服务拒绝连接：[${greeting.code}] ${greeting.text}`);

    let ehlo = await smtpCommand(reader, socket, `EHLO ${ehloName}`, [250], timeoutMs);
    let caps = parseCapabilities(ehlo);

    if (!secure && starttls && caps.has('STARTTLS')) {
      await smtpCommand(reader, socket, 'STARTTLS', [220], timeoutMs);
      reader.detach();
      socket = await upgradeToTls(socket, { host, timeoutMs, rejectUnauthorized });
      reader.attach(socket);
      ehlo = await smtpCommand(reader, socket, `EHLO ${ehloName}`, [250], timeoutMs);
      caps = parseCapabilities(ehlo);
    }

    if (user) {
      const credentials = Buffer.from(`\u0000${user}\u0000${pass || ''}`, 'utf8').toString('base64');
      if (caps.has('AUTH') || caps.has('PLAIN') || caps.has('LOGIN')) {
        if (caps.has('LOGIN') && !caps.has('PLAIN')) {
          await smtpCommand(reader, socket, 'AUTH LOGIN', [334], timeoutMs);
          await smtpCommand(reader, socket, Buffer.from(user, 'utf8').toString('base64'), [334], timeoutMs);
          await smtpCommand(reader, socket, Buffer.from(pass || '', 'utf8').toString('base64'), [235], timeoutMs);
        } else {
          await smtpCommand(reader, socket, `AUTH PLAIN ${credentials}`, [235], timeoutMs);
        }
      } else {
        throw new Error('SMTP 服务器未声明 AUTH 能力，无法登录（可在配置里清空用户名改用内网免认证中继）');
      }
    }

    await smtpCommand(reader, socket, `MAIL FROM:<${sender}>`, [250], timeoutMs);
    for (const recipient of recipients) {
      await smtpCommand(reader, socket, `RCPT TO:<${recipient}>`, [250, 251], timeoutMs);
    }
    await smtpCommand(reader, socket, 'DATA', [354], timeoutMs);

    // 点填充：正文中以 "." 开头的行必须双写，否则会被当作结束标记
    const stuffed = message
      .split(CRLF)
      .map((line) => (line.startsWith('.') ? `.${line}` : line))
      .join(CRLF);
    socket.write(`${stuffed}${CRLF}.${CRLF}`);
    const accepted = await reader.read(timeoutMs);
    if (accepted.code !== 250) {
      throw new Error(`SMTP 投递失败：[${accepted.code}] ${accepted.text}`);
    }

    try {
      await smtpCommand(reader, socket, 'QUIT', [221, 250], 2000);
    } catch {
      /* QUIT 失败不影响投递结果 */
    }
    return { ok: true, transport: 'smtp', messageId, response: accepted.text };
  } finally {
    reader.detach();
    try {
      socket.end();
      socket.destroy();
    } catch {
      /* ignore */
    }
  }
}

/** 给日志用的短哈希（不打印收件人与正文） */
export function digestOf(text) {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 12);
}
