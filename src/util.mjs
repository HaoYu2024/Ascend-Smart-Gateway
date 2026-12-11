/**
 * 通用工具：ID、哈希、时间、错误、HTTP 辅助。
 * 设计约束：零第三方依赖，仅使用 Node.js 内置模块。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const nowMs = () => performance.now();

/** ISO-8601 UTC 时间戳，精确到秒 */
export function isoNow() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function isoFromDate(d) {
  return new Date(d).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** 把毫秒时间戳转成 ISO 秒级 */
export function isoFromMs(ms) {
  return isoFromDate(ms);
}

/* ----------------------------- 网关日期与有效期 ----------------------------- */

/** 网关日期统一按 Asia/Shanghai 计算，避免服务器时区不同导致"今天"漂移 */
const GATEWAY_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * 当前"网关日期"，YYYY-MM-DD。
 * @param {number} [nowMsArg] 毫秒时间戳，默认当前时间
 * @param {number} [offsetMinutes] 时钟偏差修正（分钟，可为负）
 */
export function gatewayDate(nowMsArg = Date.now(), offsetMinutes = 0) {
  const ms = nowMsArg + (Number(offsetMinutes) || 0) * 60_000;
  return GATEWAY_DATE_FMT.format(new Date(ms));
}

/** 在 YYYY-MM-DD 上加减天数（纯日历运算，不受时区影响） */
export function addDaysToDate(date, days) {
  const [y, m, d] = String(date).split('-').map(Number);
  const base = Date.UTC(y, m - 1, d) + Math.trunc(Number(days) || 0) * 86_400_000;
  return new Date(base).toISOString().slice(0, 10);
}

/** 在 YYYY-MM-DD 上加减自然月，例如 1 月、6 月、1 年 */
export function addMonthsToDate(date, months) {
  const [y, m, d] = String(date).split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + Math.trunc(Number(months) || 0), 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, lastDay));
  return target.toISOString().slice(0, 10);
}

/** 两个 YYYY-MM-DD 之间的天数差（to - from），用于展示"剩余 N 天" */
export function dateDiffDays(from, to) {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86_400_000);
}

/** 校验是否为合法的 YYYY-MM-DD 日期 */
export function isValidDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

export function uuid() {
  return randomUUID();
}

/** 24 字节随机 ID，用于 API Key / 管理令牌等不可猜测凭据 */
export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

/** 短 ID（给数据库内部主键用，可读且不冲突） */
export function shortId(prefix, size = 8) {
  return `${prefix}_${randomBytes(size).toString('hex').slice(0, size * 2)}`;
}

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** 常数时间比较两个等长十六进制字符串 */
export function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return timingSafeEqual(ba, bb);
}

export class GatewayError extends Error {
  /**
   * @param {string} code 机器可读错误码，如 model_not_found
   * @param {string} message 面向调用方的说明
   * @param {number} status HTTP 状态码
   * @param {object} [extra] 附加字段（会合并进错误响应）
   */
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

export function isGatewayError(e) {
  return e instanceof GatewayError;
}

/** 把未知异常归一为 GatewayError，避免把堆栈泄露给调用方 */
export function asGatewayError(e, fallbackCode = 'internal_error', fallbackStatus = 500) {
  if (isGatewayError(e)) return e;
  return new GatewayError(fallbackCode, e?.message || '网关内部错误', fallbackStatus);
}

export function clampNumber(value, min, max, fallback = min) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function round(value, digits = 2) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return null;
  const f = 10 ** digits;
  return Math.round(Number(value) * f) / f;
}

/** 解析 JSON 时容错：解析失败返回 fallback */
export function parseJson(text, fallback = null) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * 截断字符串，避免超长错误信息写入数据库。
 * 默认不记录 Prompt 与回答正文，这里只用于错误信息与 User-Agent。
 */
export function truncate(value, max = 512) {
  if (value === null || value === undefined) return null;
  const s = String(value);
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

/** 从请求头里提取客户端令牌 */
export function extractClientToken(headers) {
  const auth = headers['authorization'];
  if (typeof auth === 'string' && auth.length > 0) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return { token: m[1].trim(), source: 'authorization' };
  }
  const apiKey = headers['x-api-key'];
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    return { token: apiKey.trim(), source: 'x-api-key' };
  }
  const custom = headers['x-smart-gate-key'];
  if (typeof custom === 'string' && custom.trim().length > 0) {
    return { token: custom.trim(), source: 'x-smart-gate-key' };
  }
  return { token: null, source: null };
}

/** 提取客户端 IP（仅在信任反向代理时采用 X-Forwarded-For / X-Real-IP） */
export function clientIp(req, trustProxy = true) {
  if (trustProxy) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.length > 0) {
      return truncate(xff.split(',')[0].trim(), 64);
    }
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real.length > 0) return truncate(real, 64);
  }
  const socketIp = req.socket?.remoteAddress || '';
  return truncate(socketIp.replace(/^::ffff:/, ''), 64);
}

/** SQLite 里启用 integer 布尔的读写辅助 */
export const boolToInt = (v) => (v ? 1 : 0);
export const intToBool = (v) => v === 1 || v === true || v === '1';

/** 生成 CSV 文本 */
export function toCsv(rows, columns) {
  const cols = columns || Object.keys(rows[0] || {});
  const escape = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.join(',')];
  for (const row of rows) lines.push(cols.map((c) => escape(row[c])).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

/** 时间窗口解析：24h / 7d / 60m / 2026-12-01T00:00:00Z */
export function resolveWindow(input, defaultWindow = '24h', now = Date.now()) {
  const raw = (input || defaultWindow).trim();
  const m = /^(\d+)([mhd])$/i.exec(raw);
  if (m) {
    const unit = m[2].toLowerCase();
    const mult = unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    const span = Number(m[1]) * mult;
    // 上界向后取整一秒：时间戳精确到秒，避免把"当前这一秒"产生的流水排除在窗口外
    return { from: isoFromMs(now - span), to: isoFromMs(now + 1000), spanMs: span, label: raw };
  }
  const parsed = Date.parse(raw);
  if (!Number.isNaN(parsed)) {
    return { from: isoFromMs(parsed), to: isoFromMs(now + 1000), spanMs: now - parsed, label: raw };
  }
  return resolveWindow(defaultWindow, '24h', now);
}

/** 把 ISO 时间按小时/天分桶（UTC） */
export function hourBucket(iso) {
  const d = new Date(iso);
  d.setUTCMinutes(0, 0, 0);
  return `${d.toISOString().slice(0, 19)}Z`;
}

export function dayBucket(iso) {
  return new Date(iso).toISOString().slice(0, 10);
}

/** 简易计时器 */
export function startTimer() {
  const t0 = nowMs();
  return {
    elapsed: () => nowMs() - t0,
    reset: () => performance.now(),
  };
}

/** Node.js 22+ 的 fetch 不可用时给出明确错误（不会静默降级） */
export function assertFetchAvailable() {
  if (typeof fetch !== 'function') {
    throw new Error('当前 Node.js 运行时缺少全局 fetch，需要 Node.js 18+（推荐 >= 22.5）');
  }
}
