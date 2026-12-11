/**
 * 外网可达性探测：应急通道"能不能发信"的前置判断。
 *
 * 局点常见两种形态：
 *   1. 单机：整台机器能出公网 → 直接调 HTTP 邮件 API；
 *   2. 集群：只有某一台能出公网（或只有它有代理白名单）→ 由那台机器承担发信，
 *      其它节点把事件写进数据库，交给"能联网的那台"去投递。
 *
 * 因此这里只回答"本机现在能不能到邮件通道"，集群层面的判断在 service 里做。
 * 探测顺序：DNS 解析 → HTTP（邮件 API）/ TCP（SMTP 端口），
 * 任何一个环节拿到响应都说明链路基本可用（401/403 也算通，只是密钥不对）。
 *
 * 依赖：node:dns（A/AAAA/MX）、node:net（TCP 端口探测）、fetch（HTTP）。
 */
import dns from 'node:dns/promises';
import net from 'node:net';

const DEFAULT_TIMEOUT_MS = 4000;

/** 从 URL 中取主机名；非法 URL 返回空串 */
export function hostFromUrl(raw) {
  if (!raw) return '';
  try {
    return new URL(String(raw)).hostname;
  } catch {
    return '';
  }
}

function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message || `探测超时（${ms}ms）`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** DNS 解析：域名能解析出 A/AAAA 记录，说明本机 DNS 与内网出口基本正常 */
export async function resolveHost(host, { timeoutMs = DEFAULT_TIMEOUT_MS, lookup = dns.lookup } = {}) {
  if (!host) return { ok: false, addresses: [], error: '没有主机名' };
  try {
    const result = await withTimeout(lookup(host, { all: true }), timeoutMs, `DNS 解析超时：${host}`);
    const addresses = (Array.isArray(result) ? result : [result])
      .map((item) => (typeof item === 'string' ? item : item?.address))
      .filter(Boolean);
    return { ok: addresses.length > 0, addresses, error: addresses.length ? null : '没有解析结果' };
  } catch (e) {
    return { ok: false, addresses: [], error: e.message };
  }
}

/** MX 记录查询：SMTP 直投（不配置中继）时用来自动找收件域名的邮件服务器 */
export async function resolveMxHost(domain, { timeoutMs = DEFAULT_TIMEOUT_MS, resolveMx = dns.resolveMx, lookup = dns.lookup } = {}) {
  if (!domain) return { ok: false, host: null, provider: null, error: '没有域名' };
  try {
    const records = await withTimeout(resolveMx(domain), timeoutMs, `MX 查询超时：${domain}`);
    const list = (Array.isArray(records) ? records : [])
      .filter((item) => item && item.exchange)
      .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0));
    if (list.length > 0) {
      return { ok: true, host: list[0].exchange.replace(/\.$/, ''), provider: 'mx', records: list, error: null };
    }
    // 没有 MX 记录时按 RFC 5321 退回到 A 记录
    const fallback = await resolveHost(domain, { timeoutMs, lookup });
    return {
      ok: fallback.ok,
      host: fallback.ok ? domain : null,
      provider: fallback.ok ? 'a-record' : null,
      records: [],
      error: fallback.error,
    };
  } catch (e) {
    return { ok: false, host: null, provider: null, error: e.message };
  }
}

/** TCP 端口连通性：SMTP 25/465/587 常被防火墙单独封禁，必须实际连一次 */
export function probeTcp({ host, port, timeoutMs = DEFAULT_TIMEOUT_MS, createConnection = net.createConnection } = {}) {
  return new Promise((resolve) => {
    if (!host || !port) {
      resolve({ ok: false, latencyMs: null, error: '没有主机或端口' });
      return;
    }
    const startedAt = Date.now();
    let settled = false;
    let socket;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.destroy();
      } catch {
        /* ignore */
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, latencyMs: Date.now() - startedAt, error: '连接超时' }), timeoutMs);
    try {
      socket = createConnection({ host, port, timeout: timeoutMs });
    } catch (e) {
      finish({ ok: false, latencyMs: null, error: e.message });
      return;
    }
    socket.once('connect', () => finish({ ok: true, latencyMs: Date.now() - startedAt, error: null }));
    socket.once('timeout', () => finish({ ok: false, latencyMs: Date.now() - startedAt, error: '连接超时' }));
    socket.once('error', (e) => finish({ ok: false, latencyMs: Date.now() - startedAt, error: e.message }));
  });
}

/** HTTP 探测：拿到任何响应（含 4xx）都说明出网链路可用 */
export async function probeHttp(url, { timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = fetch, method = 'HEAD' } = {}) {
  if (!url) return { ok: false, status: null, latencyMs: null, error: '没有邮件 API 地址' };
  const startedAt = Date.now();
  const attempt = async (verb) => {
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    const res = await fetchImpl(url, {
      method: verb,
      signal,
      redirect: 'manual',
      headers: { 'user-agent': 'ascend-smart-gateway/emergency-probe' },
    });
    return res;
  };
  try {
    let res;
    try {
      res = await withTimeout(attempt(method), timeoutMs, 'HTTP 探测超时');
    } catch (e) {
      // 有些邮件服务对 HEAD 直接 405/不可用，用一次 GET 兜底再判定
      if (method !== 'GET') res = await withTimeout(attempt('GET'), timeoutMs, 'HTTP 探测超时');
      else throw e;
    }
    return {
      ok: true,
      status: res.status,
      latencyMs: Date.now() - startedAt,
      error: null,
    };
  } catch (e) {
    return { ok: false, status: null, latencyMs: Date.now() - startedAt, error: e.message };
  }
}

/**
 * 综合探测：给「设置 → 应急密钥」与看门狗共用。
 * @param {object} options
 * @param {string} [options.mailUrl]   HTTP 邮件 API 地址
 * @param {string} [options.smtpHost]  SMTP 中继地址
 * @param {number} [options.smtpPort]
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.fetchImpl]
 * @param {Function} [options.lookup]
 * @param {Function} [options.createConnection]
 */
export async function probeNetwork({
  mailUrl,
  smtpHost,
  smtpPort = 465,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = fetch,
  lookup = dns.lookup,
  createConnection = net.createConnection,
} = {}) {
  const checkedAt = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const httpHost = hostFromUrl(mailUrl);
  const host = httpHost || smtpHost || '';

  const [dnsResult, httpResult] = await Promise.all([
    host ? resolveHost(host, { timeoutMs, lookup }) : Promise.resolve({ ok: false, addresses: [], error: '未配置邮件地址' }),
    mailUrl ? probeHttp(mailUrl, { timeoutMs, fetchImpl }) : Promise.resolve({ ok: false, status: null, latencyMs: null, error: null }),
  ]);

  let tcpResult = { ok: false, latencyMs: null, error: null };
  if (smtpHost && !mailUrl) {
    tcpResult = await probeTcp({ host: smtpHost, port: smtpPort, timeoutMs, createConnection });
  } else if (smtpHost) {
    // 有 HTTP 通道时不阻塞：SMTP 只是备用通道，探测失败不影响"能发信"的结论
    tcpResult = await probeTcp({ host: smtpHost, port: smtpPort, timeoutMs, createConnection });
  }

  const online = Boolean(mailUrl ? httpResult.ok : tcpResult.ok);
  const latencyMs = httpResult.latencyMs ?? tcpResult.latencyMs ?? null;
  const error = online
    ? null
    : (httpResult.error || tcpResult.error || (dnsResult.ok ? '邮件通道不可达' : dnsResult.error) || '未配置邮件通道');

  return {
    online,
    checkedAt,
    target: mailUrl || (smtpHost ? `smtp://${smtpHost}:${smtpPort}` : ''),
    host,
    latencyMs,
    error,
    dns: dnsResult,
    http: httpResult,
    tcp: tcpResult,
    via: httpResult.ok ? 'http' : tcpResult.ok ? 'smtp' : 'none',
  };
}
