/**
 * 配置加载：YAML 子集解析 + 环境变量展开 + 默认值归一 + 校验。
 *
 * 之所以自带一个 YAML 子集解析器，是为了保持"零第三方依赖、离线可交付"：
 * 昇腾局点通常无法直接访问公网 npm registry，部署包必须自包含。
 * 支持的语法覆盖本项目的配置文件，不做通用 YAML 承诺。
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expandEnv } from './env.mjs';
import { GatewayError } from './util.mjs';
import {
  hasSourceAdapter,
  isDeclaredSourceType,
  listSourceAdapterTypes,
} from './data/adapters/index.mjs';

export class ConfigError extends Error {
  constructor(message, { file, line } = {}) {
    const where = file ? `${file}${line ? `:${line}` : ''}` : '';
    super(where ? `${where}: ${message}` : message);
    this.name = 'ConfigError';
  }
}

/* ------------------------------------------------------------------ *
 * YAML 子集解析
 * ------------------------------------------------------------------ */

function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i);
    }
  }
  return line;
}

function unquote(text) {
  const s = text.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function splitInlineList(body) {
  const items = [];
  let buf = '';
  let quote = null;
  for (const ch of body) {
    if (quote) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === ',') {
      if (buf.trim()) items.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) items.push(buf.trim());
  return items;
}

function parseScalar(text, ctx) {
  const s = text.trim();
  if (s === '') return null;
  if (s.startsWith('[') && s.endsWith(']')) {
    return splitInlineList(s.slice(1, -1)).map((item) => parseScalar(item, ctx));
  }
  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {};
    for (const pair of splitInlineList(s.slice(1, -1))) {
      const idx = pair.indexOf(':');
      if (idx < 0) throw new ConfigError(`非法内联映射: ${pair}`, ctx);
      obj[unquote(pair.slice(0, idx))] = parseScalar(pair.slice(idx + 1), ctx);
    }
    return obj;
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return unquote(s);
  }
  if (/^(true|yes|on)$/i.test(s)) return true;
  if (/^(false|no|off)$/i.test(s)) return false;
  if (/^(null|~)$/i.test(s)) return null;
  if (/^-?\d+$/.test(s)) return Number.parseInt(s, 10);
  if (/^-?\d*\.\d+$/.test(s)) return Number.parseFloat(s);
  return s;
}

function tokenize(text, file) {
  const lines = [];
  const raw = text.replace(/\r\n?/g, '\n').split('\n');
  raw.forEach((line, idx) => {
    if (/^\s*$/.test(line)) return;
    if (/^\s*#/.test(line)) return;
    if (/^\t/.test(line)) throw new ConfigError('缩进不允许使用制表符', { file, line: idx + 1 });
    if (/^---\s*$/.test(line)) return;
    const stripped = stripComment(line);
    if (!stripped.trim()) return;
    const indent = stripped.match(/^ */)[0].length;
    lines.push({ indent, text: stripped.trim(), line: idx + 1 });
  });
  return lines;
}

function parseBlock(lines, start, indent, ctx) {
  const first = lines[start];
  if (first.text === '-' || first.text.startsWith('- ')) {
    return parseList(lines, start, indent, ctx);
  }
  return parseMap(lines, start, indent, ctx);
}

function parseMap(lines, start, indent, ctx) {
  const obj = {};
  let i = start;
  while (i < lines.length) {
    const L = lines[i];
    if (L.indent < indent) break;
    if (L.indent > indent) {
      throw new ConfigError(`意外缩进（期望 ${indent} 个空格，实际 ${L.indent}）`, { ...ctx, line: L.line });
    }
    if (L.text === '-' || L.text.startsWith('- ')) break;
    const colon = findKeyColon(L.text);
    if (colon < 0) throw new ConfigError(`缺少冒号: ${L.text}`, { ...ctx, line: L.line });
    const key = unquote(L.text.slice(0, colon));
    const rest = L.text.slice(colon + 1).trim();
    i += 1;
    if (rest === '') {
      if (i < lines.length && lines[i].indent > indent) {
        const [value, next] = parseBlock(lines, i, lines[i].indent, ctx);
        obj[key] = value;
        i = next;
      } else {
        obj[key] = null;
      }
    } else {
      obj[key] = parseScalar(rest, { ...ctx, line: L.line });
    }
  }
  return [obj, i];
}

function findKeyColon(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ':' && (i === text.length - 1 || text[i + 1] === ' ')) return i;
  }
  return -1;
}

function parseList(lines, start, indent, ctx) {
  const arr = [];
  let i = start;
  while (i < lines.length) {
    const L = lines[i];
    if (L.indent < indent) break;
    if (L.indent > indent) {
      throw new ConfigError(`列表项缩进不一致（期望 ${indent}）`, { ...ctx, line: L.line });
    }
    if (!(L.text === '-' || L.text.startsWith('- '))) break;
    const rest = L.text === '-' ? '' : L.text.slice(2).trim();
    i += 1;

    if (rest === '') {
      if (i < lines.length && lines[i].indent > indent) {
        const [value, next] = parseBlock(lines, i, lines[i].indent, ctx);
        arr.push(value);
        i = next;
      } else {
        arr.push(null);
      }
      continue;
    }

    const colon = findKeyColon(rest);
    if (colon > 0 && !rest.startsWith('[') && !rest.startsWith('{')) {
      // "- key: value" 形式的内联映射起始
      const itemIndent = indent + 2;
      const key = unquote(rest.slice(0, colon));
      const tail = rest.slice(colon + 1).trim();
      const item = {};
      if (tail === '') {
        if (i < lines.length && lines[i].indent > itemIndent) {
          const [value, next] = parseBlock(lines, i, lines[i].indent, ctx);
          item[key] = value;
          i = next;
        } else {
          item[key] = null;
        }
      } else {
        item[key] = parseScalar(tail, { ...ctx, line: L.line });
      }
      while (i < lines.length && lines[i].indent >= itemIndent && !(lines[i].text === '-' || lines[i].text.startsWith('- '))) {
        const [more, next] = parseMap(lines, i, lines[i].indent === itemIndent ? itemIndent : itemIndent, ctx);
        Object.assign(item, more);
        i = next;
        break;
      }
      arr.push(item);
      continue;
    }
    arr.push(parseScalar(rest, { ...ctx, line: L.line }));
  }
  return [arr, i];
}

/** 解析 YAML 子集。空文档返回 {} */
export function parseYaml(text, file = '<yaml>') {
  const lines = tokenize(text, file);
  if (lines.length === 0) return {};
  const [doc, end] = parseBlock(lines, 0, lines[0].indent, { file });
  if (end < lines.length) {
    throw new ConfigError(`无法解析的内容: ${lines[end].text}`, { file, line: lines[end].line });
  }
  return doc;
}

/* ------------------------------------------------------------------ *
 * 归一化与校验
 * ------------------------------------------------------------------ */

const DEFAULT_TIMEOUT_MS = 600_000;

function pick(obj, keys, fallback) {
  for (const key of keys) {
    if (obj && obj[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return fallback;
}

function toInt(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function toBool(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (/^(true|yes|on|1)$/i.test(value)) return true;
    if (/^(false|no|off|0)$/i.test(value)) return false;
  }
  if (typeof value === 'number') return value !== 0;
  return fallback;
}

function toEnum(value, allowed, fallback, warnings, field) {
  if (value === null || value === undefined || value === '') return fallback;
  const text = String(value).trim().toLowerCase();
  if (allowed.includes(text)) return text;
  warnings.push(`${field}=${value} 不在 ${allowed.join(' / ')} 之内，已回退为 ${fallback}`);
  return fallback;
}

function toArray(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  return [value];
}

function expandDeep(value, env) {
  if (typeof value === 'string') return expandEnv(value, env);
  if (Array.isArray(value)) return value.map((v) => expandDeep(v, env));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = expandDeep(v, env);
    return out;
  }
  return value;
}

function normalizeEndpoint(raw, modelId, index, warnings) {
  if (!raw || typeof raw !== 'object') {
    throw new ConfigError(`model ${modelId} 的 endpoints[${index}] 必须是映射`);
  }
  const baseUrl = String(raw.base_url ?? raw.endpoint ?? raw.url ?? '').trim();
  if (!baseUrl) throw new ConfigError(`model ${modelId} 的 endpoints[${index}] 缺少 base_url`);
  const protocol = String(raw.protocol || 'openai').toLowerCase();
  if (!['openai', 'anthropic'].includes(protocol)) {
    throw new ConfigError(`model ${modelId} 的 endpoints[${index}].protocol 只支持 openai / anthropic`);
  }
  const apiKey = raw.api_key ? String(raw.api_key) : '';
  if (!apiKey) warnings.push(`model ${modelId} endpoint ${raw.id || index} 未配置 api_key（上游可能拒绝请求）`);
  return {
    id: String(raw.id || `ep_${modelId}_${index + 1}`),
    baseUrl: baseUrl.replace(/\/+$/, ''),
    protocol,
    apiKey,
    apiKeyEnv: raw.api_key_env ? String(raw.api_key_env) : null,
    weight: toInt(raw.weight, 100, { min: 0, max: 10000 }),
    metricsEndpoint: raw.metrics_endpoint ? String(raw.metrics_endpoint) : null,
    engine: raw.engine ? String(raw.engine) : null,
    hardware: raw.hardware ? String(raw.hardware) : null,
    enabled: toBool(raw.enabled, true),
  };
}

function normalizeModel(raw, warnings) {
  if (!raw || typeof raw !== 'object' || !raw.id) {
    throw new ConfigError('bootstrap.models 每一项都必须包含 id');
  }
  const id = String(raw.id).trim();
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(id)) {
    throw new ConfigError(`模型 ID 不合法: ${id}（允许字母、数字、. _ : -，最长 64）`);
  }
  const protocol = String(raw.protocol || 'openai').toLowerCase();
  if (!['openai', 'anthropic'].includes(protocol)) {
    throw new ConfigError(`model ${id} 的 protocol 只支持 openai / anthropic`);
  }
  const endpointsRaw = toArray(raw.endpoints ?? (raw.endpoint || raw.base_url ? [raw] : []));
  if (endpointsRaw.length === 0) {
    warnings.push(`model ${id} 未配置 endpoints，注册后无法路由`);
  }
  return {
    id,
    backendModel: String(raw.backend_model || raw.backendModel || id),
    protocol,
    engine: raw.engine ? String(raw.engine) : null,
    hardware: raw.hardware ? String(raw.hardware) : null,
    description: raw.description ? String(raw.description) : null,
    aliases: toArray(raw.aliases).map((a) => String(a).trim()).filter(Boolean),
    enabled: toBool(raw.enabled, true),
    endpoints: endpointsRaw.map((ep, idx) => normalizeEndpoint(ep, id, idx, warnings)),
  };
}

function normalizeService(raw, warnings) {
  if (!raw || typeof raw !== 'object' || !raw.id) {
    throw new ConfigError('bootstrap.services 每一项都必须包含 id');
  }
  const baseUrl = String(raw.base_url || '').trim();
  if (!baseUrl) throw new ConfigError(`service ${raw.id} 缺少 base_url`);
  const allowPaths = toArray(raw.allow_paths).map((p) => String(p));
  if (allowPaths.length === 0) warnings.push(`service ${raw.id} 未配置 allow_paths，默认只允许 GET /health`);
  return {
    id: String(raw.id),
    name: String(raw.name || raw.id),
    baseUrl: baseUrl.replace(/\/+$/, ''),
    protocol: String(raw.protocol || 'http'),
    apiKey: raw.api_key ? String(raw.api_key) : '',
    allowPaths: allowPaths.length > 0 ? allowPaths : ['/health'],
    enabled: toBool(raw.enabled, true),
  };
}

/**
 * 数据源（V0.13.1）：看板既能读本机 SQLite，也能通过端口读远端数据库。
 *
 *   data_sources:
 *     - id: local
 *       type: sqlite                    # 本机 SQLite（默认主库）
 *       label: 本机 SQLite
 *     - id: archive
 *       type: sqlite
 *       path: ./data/archive/gateway.db # 只读打开另一个 SQLite 文件
 *     - id: core
 *       type: remote                    # 通过 HTTP 端口读远端网关的分析接口
 *       base_url: http://10.0.0.20:3334
 *       token: ${SMART_GATE_REMOTE_TOKEN}
 *       timeout_ms: 3000
 *   default_data_source: local
 *
 * 也支持 map 形式：data_sources: { local: { type: sqlite } }。
 * 未配置时自动注入一个 local(sqlite) 数据源，保证老配置零改动可用。
 */
const DATA_SOURCE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

function normalizeDataSource(id, raw, warnings) {
  const sourceId = String(id || '').trim();
  if (!DATA_SOURCE_ID_RE.test(sourceId)) {
    warnings.push(`data_sources 中的 ID 不合法：${sourceId || '(空)'}（小写字母/数字开头，可含 . _ -，最长 32）`);
    return null;
  }
  const type = String(raw.type || raw.driver || 'sqlite').toLowerCase();
  /**
   * 类型白名单来自适配器注册表，而不是写死在这里：
   * 将来加 PostgreSQL/MySQL 适配器只要注册，配置就能用。
   * `postgres` / `mysql` 属于"已预留、未实现"的类型：允许写在配置里，
   * 但会提示缺适配器，看板上显示为"数据源不可用（缺适配器）"而不是 500。
   */
  const adapterReady = hasSourceAdapter(type);
  if (!adapterReady && !isDeclaredSourceType(type)) {
    const registered = listSourceAdapterTypes().join(' / ') || '无';
    warnings.push(`data_sources.${sourceId}.type=${type} 不支持（已注册：${registered}），已忽略`);
    return null;
  }
  if (!adapterReady) {
    warnings.push(
      `data_sources.${sourceId}.type=${type} 已预留但尚未实现：需要注册适配器（见 src/data/adapters/index.mjs），看板会显示"缺适配器"`,
    );
  }
  const entry = {
    id: sourceId,
    type,
    label: String(raw.label || raw.name || (type === 'sqlite' ? '本机 SQLite' : `远端数据源 ${sourceId}`)),
    enabled: toBool(raw.enabled, true),
    note: raw.note ? String(raw.note) : null,
  };
  if (type === 'sqlite') {
    entry.path = raw.path ? String(raw.path) : null;
    entry.readOnly = true;
  } else if (type === 'remote') {
    const baseUrl = String(raw.base_url || raw.baseUrl || raw.url || '').trim();
    if (!baseUrl) {
      warnings.push(`data_sources.${sourceId} 是 remote 但缺少 base_url，已忽略`);
      return null;
    }
    if (!/^https?:\/\//i.test(baseUrl)) {
      warnings.push(`data_sources.${sourceId}.base_url 必须是 http(s) 地址，已忽略`);
      return null;
    }
    entry.baseUrl = baseUrl.replace(/\/+$/, '');
    entry.token = String(raw.token || raw.admin_token || '').trim();
    entry.adminPath = '/' + String(raw.admin_path || '/admin').replace(/^\/+/, '');
    entry.timeoutMs = toInt(raw.timeout_ms, 3000, { min: 200, max: 60_000 });
    if (!entry.token) {
      warnings.push(`data_sources.${sourceId} 未配置 token，远端会返回 401（看板会降级显示）`);
    }
  } else {
    // 未来数据库适配器：原样保留连接参数，由适配器自己解释
    entry.options = { ...raw };
  }
  return entry;
}

function normalizeDataSources(raw, warnings) {
  const entries = [];
  if (Array.isArray(raw)) {
    raw.forEach((item, index) => {
      if (!item || typeof item !== 'object') {
        warnings.push(`data_sources[${index}] 不是映射，已忽略`);
        return;
      }
      entries.push([item.id || item.name || `source${index + 1}`, item]);
    });
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (!value || typeof value !== 'object') {
        warnings.push(`data_sources.${key} 不是映射，已忽略`);
        continue;
      }
      entries.push([value.id || key, value]);
    }
  } else if (raw !== undefined && raw !== null && raw !== '') {
    warnings.push('data_sources 必须是列表或映射，已忽略');
  }

  const list = [];
  const seen = new Set();
  for (const [id, item] of entries) {
    const entry = normalizeDataSource(id, item, warnings);
    if (!entry) continue;
    if (seen.has(entry.id)) {
      warnings.push(`data_sources 中 ${entry.id} 重复，已忽略后一项`);
      continue;
    }
    seen.add(entry.id);
    list.push(entry);
  }
  if (list.length === 0) {
    list.push({ id: 'local', type: 'sqlite', label: '本机 SQLite', enabled: true, path: null, readOnly: true, note: null });
  }
  return list;
}

/**
 * 应急密钥（Break-glass）配置。
 *
 * 这一块的特殊之处是"配置分两层"：
 *   * 配置文件 / .env：给出通道地址、主密钥、裸金属 Key 等**启动期**参数；
 *   * 数据库 settings：管理员在「设置 → 应急密钥」里改的值（可热更新）。
 * 归一化阶段只负责把两层都读出来并保留 env 原文，真正的优先级
 * （env > db > 文件默认值）由 src/emergency/service.mjs 统一裁决，
 * 这样看板能明确告诉运维"这个值来自 .env，页面上改不动"。
 */
function splitEmailList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value || '')
    .split(/[,;\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeEmergency(raw = {}, { rootDir, dataDir, warnings }) {
  const env = process.env;
  const mailRaw = raw.mail || {};
  const smtpRaw = raw.smtp || {};
  const baremetalRaw = raw.baremetal || {};
  const policyRaw = raw.policy || {};
  const clusterRaw = raw.cluster || {};

  const envProvider = env.SMART_GATE_MAIL_PROVIDER;
  const provider = toEnum(
    envProvider || mailRaw.provider,
    ['custom', 'resend', 'sendgrid'],
    'custom',
    warnings,
    'emergency.mail.provider',
  );

  const smtpPort = toInt(env.SMART_GATE_SMTP_PORT ?? smtpRaw.port, 465, { min: 1, max: 65535 });
  const smtpSecure = toBool(
    env.SMART_GATE_SMTP_SECURE ?? smtpRaw.secure,
    smtpPort === 465,
  );

  const adminEmails = splitEmailList(
    env.SMART_GATE_EMERGENCY_ADMIN_EMAILS ?? policyRaw.admin_emails ?? raw.admin_emails,
  );

  return {
    enabled: toBool(env.SMART_GATE_EMERGENCY_ENABLED ?? raw.enabled, false),
    secret: String(env.SMART_GATE_EMERGENCY_SECRET || raw.secret || ''),
    keyFile: path.resolve(rootDir, String(raw.key_file || path.join(dataDir, 'emergency.key'))),
    env: {
      enabled: env.SMART_GATE_EMERGENCY_ENABLED,
      mailUrl: env.SMART_GATE_MAIL_API_URL,
      mailApiKey: env.SMART_GATE_MAIL_API_KEY,
      mailFrom: env.SMART_GATE_MAIL_FROM,
      mailAuthHeader: env.SMART_GATE_MAIL_AUTH_HEADER,
      mailProvider: env.SMART_GATE_MAIL_PROVIDER,
      smtpHost: env.SMART_GATE_SMTP_HOST,
      smtpPort: env.SMART_GATE_SMTP_PORT,
      smtpUser: env.SMART_GATE_SMTP_USER,
      smtpPass: env.SMART_GATE_SMTP_PASS,
      smtpFrom: env.SMART_GATE_SMTP_FROM,
      baremetalKey: env.SMART_GATE_BAREMETAL_API_KEY,
      adminEmails: env.SMART_GATE_EMERGENCY_ADMIN_EMAILS,
      nodeId: env.SMART_GATE_NODE_ID,
      clusterId: env.SMART_GATE_CLUSTER_ID,
    },
    adminEmails,
    mail: {
      url: String(env.SMART_GATE_MAIL_API_URL || mailRaw.url || ''),
      provider,
      from: String(env.SMART_GATE_MAIL_FROM || mailRaw.from || ''),
      fromName: String(mailRaw.from_name || '昇腾智能网关应急通道'),
      authHeader: String(env.SMART_GATE_MAIL_AUTH_HEADER || mailRaw.auth_header || 'Authorization'),
      authScheme: String(mailRaw.auth_scheme ?? 'Bearer'),
      apiKey: String(env.SMART_GATE_MAIL_API_KEY || mailRaw.api_key || ''),
      timeoutMs: toInt(mailRaw.timeout_ms, 10_000, { min: 500, max: 120_000 }),
      retries: toInt(mailRaw.retries, 2, { min: 0, max: 4 }),
      retryBaseMs: toInt(mailRaw.retry_base_ms, 800, { min: 100, max: 30_000 }),
      template: mailRaw.template ? String(mailRaw.template) : '',
      headers: mailRaw.headers && typeof mailRaw.headers === 'object'
        ? Object.fromEntries(Object.entries(mailRaw.headers).map(([k, v]) => [String(k), String(v)]))
        : {},
    },
    smtp: {
      host: String(env.SMART_GATE_SMTP_HOST || smtpRaw.host || ''),
      port: smtpPort,
      secure: smtpSecure,
      starttls: toBool(smtpRaw.starttls, !smtpSecure),
      user: String(env.SMART_GATE_SMTP_USER || smtpRaw.user || ''),
      pass: String(env.SMART_GATE_SMTP_PASS || smtpRaw.pass || ''),
      from: String(env.SMART_GATE_SMTP_FROM || smtpRaw.from || ''),
      timeoutMs: toInt(smtpRaw.timeout_ms, 12_000, { min: 1000, max: 120_000 }),
      rejectUnauthorized: toBool(smtpRaw.reject_unauthorized, true),
      ehloName: String(smtpRaw.ehlo_name || 'smart-gate.local'),
    },
    baremetal: {
      label: String(baremetalRaw.label || '裸金属平台 API Key'),
      key: String(env.SMART_GATE_BAREMETAL_API_KEY || baremetalRaw.key || ''),
      keyEnv: String(baremetalRaw.key_env || 'SMART_GATE_BAREMETAL_API_KEY'),
    },
    policy: {
      cooldownMinutes: toInt(policyRaw.cooldown_minutes, 30, { min: 0, max: 10_080 }),
      requireNetwork: toBool(policyRaw.require_network, true),
      includeKey: toBool(policyRaw.include_key, true),
      keyRoles: splitEmailList(policyRaw.key_roles).length
        ? splitEmailList(policyRaw.key_roles).map((role) => role.toLowerCase())
        : ['admin', 'key_user'],
      heartbeatMs: toInt(policyRaw.heartbeat_seconds, 30, { min: 5, max: 3600 }) * 1000,
      unhealthyFailures: toInt(policyRaw.unhealthy_failures, 3, { min: 1, max: 50 }),
      errorRateThreshold: Math.min(1, Math.max(0, Number(policyRaw.error_rate_threshold ?? 0.5))),
      minSamples: toInt(policyRaw.min_samples, 20, { min: 1, max: 1_000_000 }),
      notifyRecovery: toBool(policyRaw.notify_recovery, true),
      probeUrl: String(policyRaw.probe_url || ''),
      gatewayProbeUrl: String(policyRaw.gateway_probe_url || ''),
      probeTimeoutMs: toInt(policyRaw.probe_timeout_ms, 3000, { min: 300, max: 60_000 }),
      maxRecipients: toInt(policyRaw.max_recipients, 200, { min: 1, max: 1000 }),
    },
    cluster: {
      id: String(env.SMART_GATE_CLUSTER_ID || clusterRaw.id || 'default'),
      nodeId: String(env.SMART_GATE_NODE_ID || clusterRaw.node_id || ''),
      leaseSeconds: toInt(clusterRaw.lease_seconds, 120, { min: 15, max: 3600 }),
      peerFreshSeconds: toInt(clusterRaw.peer_fresh_seconds, 90, { min: 15, max: 3600 }),
    },
  };
}

/**
 * 租户管理者令牌：只允许管理本租户的 API Key，不能跨租户。
 * 支持三种写法：
 *   security.tenant_admin_tokens:
 *     - tenant_id: t001
 *       token: ${TENANT_T001_TOKEN}
 *       name: 租户一运维
 *   security.tenant_admin_tokens: ["t001:<token>"]
 *   环境变量 SMART_GATE_TENANT_ADMIN_TOKENS="t001:<token>,t002:<token>"
 */
function normalizeTenantAdmins(raw, warnings) {
  const fromYaml = toArray(raw).map((item) => {
    if (typeof item === 'string') return parseTenantAdminSpec(item);
    if (item && typeof item === 'object') return item;
    return null;
  });
  const fromEnv = String(process.env.SMART_GATE_TENANT_ADMIN_TOKENS || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => parseTenantAdminSpec(item));

  const out = [];
  const seen = new Set();
  for (const entry of [...fromYaml, ...fromEnv]) {
    if (!entry) {
      warnings.push('security.tenant_admin_tokens 中存在无法解析的条目，已忽略');
      continue;
    }
    const tenantId = String(entry.tenant_id || entry.tenantId || '').trim();
    const token = String(entry.token || '').trim();
    if (!tenantId || !token) {
      warnings.push('security.tenant_admin_tokens 条目缺少 tenant_id 或 token，已忽略');
      continue;
    }
    if (seen.has(token)) {
      warnings.push(`security.tenant_admin_tokens 中令牌重复（${tenantId}），已忽略后一项`);
      continue;
    }
    seen.add(token);
    out.push({ tenantId, token, name: String(entry.name || `租户 ${tenantId} 管理者`) });
  }
  return out;
}

function parseTenantAdminSpec(spec) {
  const text = String(spec || '');
  const index = text.indexOf(':');
  if (index <= 0) return null;
  return { tenant_id: text.slice(0, index).trim(), token: text.slice(index + 1).trim() };
}

/**
 * 把原始 YAML 对象归一为应用配置。
 * @param {object} raw
 * @param {{rootDir: string, profile: string, file: string}} ctx
 */
export function normalizeConfig(raw, ctx) {
  const warnings = [];
  const server = raw.server || {};
  const storage = raw.storage || {};
  const security = raw.security || {};
  const metering = raw.metering || {};
  const aggregation = raw.aggregation || {};
  const backfill = raw.backfill || {};
  const observability = raw.observability || {};
  const upstream = raw.upstream || {};
  const bootstrap = raw.bootstrap || {};
  const seed = raw.seed || {};
  const debug = raw.debug || {};

  const profile = String(raw.profile || ctx.profile || 'blank');
  if (!['local', 'blank', 'perf'].includes(profile)) {
    warnings.push(`profile=${profile} 不属于内置的 local / blank / perf，按自定义配置处理`);
  }

  const dataDirRaw = pick(raw, ['data_dir', 'dataDir'], storage.dir || './data/' + profile);
  const dataDir = path.resolve(ctx.rootDir, String(dataDirRaw));

  const storagePath = path.resolve(ctx.rootDir, String(storage.path || path.join(dataDir, 'gateway.db')));

  const adminTokenFileRaw = security.admin_token_file || path.join(dataDir, 'admin-token.txt');

  const models = toArray(bootstrap.models).map((m) => normalizeModel(m, warnings));
  const services = toArray(bootstrap.services).map((s) => normalizeService(s, warnings));

  const dataSourceList = normalizeDataSources(
    raw.data_sources ?? storage.data_sources ?? raw.dataSources,
    warnings,
  );
  const requestedDefault = String(raw.default_data_source ?? storage.default_data_source ?? 'local').trim() || 'local';
  const resolvedDefault = dataSourceList.find((s) => s.id === requestedDefault && s.enabled);
  if (!resolvedDefault && dataSourceList.length > 0) {
    const fallback = dataSourceList.find((s) => s.enabled) || dataSourceList[0];
    if (requestedDefault !== 'local' || dataSourceList.some((s) => s.id === 'local')) {
      warnings.push(`default_data_source=${requestedDefault} 不在启用列表中，已回退到 ${fallback.id}`);
    }
  }

  const seen = new Set();
  for (const m of models) {
    if (seen.has(m.id)) throw new ConfigError(`重复的模型 ID: ${m.id}`);
    seen.add(m.id);
  }
  const seenSvc = new Set();
  for (const s of services) {
    if (seenSvc.has(s.id)) throw new ConfigError(`重复的服务 ID: ${s.id}`);
    seenSvc.add(s.id);
  }

  const adminToken = String(security.admin_token || process.env.SMART_GATE_ADMIN_TOKEN || '').trim();

  const emergency = normalizeEmergency(raw.emergency, { rootDir: ctx.rootDir, dataDir, warnings });

  const config = {
    profile,
    configFile: ctx.file,
    rootDir: ctx.rootDir,
    dataDir,
    warnings,
    server: {
      host: String(process.env.SMART_GATE_HOST || server.host || '127.0.0.1'),
      port: toInt(process.env.SMART_GATE_PORT ?? server.port, 8080, { min: 1, max: 65535 }),
      publicUrl: String(server.public_url || `http://127.0.0.1:${toInt(server.port, 8080, { min: 1, max: 65535 })}`).replace(/\/+$/, ''),
      adminPath: '/' + String(server.admin_path || '/admin').replace(/^\/+/, ''),
      bodyLimitBytes: toInt(server.body_limit_bytes, 8 * 1024 * 1024, { min: 1024, max: 128 * 1024 * 1024 }),
      corsOrigins: toArray(server.cors_origins).map(String),
      trustProxy: toBool(server.trust_proxy, true),
      testEndpoints: toBool(server.test_endpoints, false),
      shutdownGraceMs: toInt(server.shutdown_grace_ms, 15_000, { min: 1000, max: 600000 }),
    },
    storage: {
      driver: String(storage.driver || 'sqlite').toLowerCase(),
      path: storagePath,
      journalMode: String(storage.journal_mode || 'WAL').toUpperCase(),
      busyTimeoutMs: toInt(storage.busy_timeout_ms, 5000, { min: 0, max: 120000 }),
      storeContent: toBool(storage.store_content, false),
      retentionDays: toInt(storage.log_retention_days ?? storage.retention_days, 90, { min: 1, max: 3650 }),
      flushIntervalMs: toInt(storage.flush_interval_ms, 200, { min: 0, max: 5000 }),
    },
    security: {
      adminToken,
      adminTokenFile: path.resolve(ctx.rootDir, String(adminTokenFileRaw)),
      sessionTtlHours: toInt(security.session_ttl_hours, 12, { min: 1, max: 720 }),
      rateLimitPerMinute: toInt(security.rate_limit_per_minute, 0, { min: 0, max: 1_000_000 }),
      maxInflightPerKey: toInt(security.max_inflight_per_key, 0, { min: 0, max: 100_000 }),
      strictKeyFormat: toBool(security.strict_key_format, true),
      tenantAdmins: normalizeTenantAdmins(security.tenant_admin_tokens, warnings),
    },
    dataSources: {
      list: dataSourceList.map((entry) => (entry.type === 'sqlite' && entry.path
        ? { ...entry, path: path.resolve(ctx.rootDir, entry.path) }
        : entry)),
      defaultId: (resolvedDefault || dataSourceList[0]).id,
      cacheTtlMs: toInt(raw.data_source_cache_ttl_seconds, 600, { min: 0, max: 86_400 }) * 1000,
    },
    auth: {
      allowAdminOnV1: toBool(security.allow_admin_on_v1, false),
    },
    metering: {
      injectStreamUsage: toBool(metering.inject_stream_usage, true),
      estimateTokens: toBool(metering.estimate_tokens, true),
      slowRequestMs: toInt(metering.slow_request_ms, 30_000, { min: 0 }),
      recordUserAgent: toBool(metering.record_user_agent, true),
    },
    aggregation: {
      incremental: toBool(aggregation.incremental, true),
      retentionDays: toInt(aggregation.retention_days, 400, { min: 1, max: 3650 }),
    },
    /**
     * 出站补投（store-and-forward）。
     *
     * 框架只提供"机制"：积压、批量、超时、重试、游标、背压隔离；
     * "推到哪、多快、失败怎么办"全部由客户配置，默认关闭（仅本地）。
     */
    backfill: {
      enabled: toBool(backfill.enabled, false),
      // none = 仅本地；也可以是相对 rootDir 的模块路径（见 docs/porting.md）
      sink: String(backfill.sink || 'none'),
      batchSize: toInt(backfill.batch_size, 500, { min: 1, max: 5000 }),
      intervalMs: toInt(backfill.interval_ms, 1000, { min: 50, max: 600_000 }),
      timeoutMs: toInt(backfill.timeout_ms, 5000, { min: 100, max: 300_000 }),
      maxBacklog: toInt(backfill.max_backlog, 200_000, { min: 1000, max: 10_000_000 }),
      onOverflow: toEnum(backfill.on_overflow, ['drop_oldest', 'drop_newest', 'stop_accepting'], 'drop_oldest', warnings, 'backfill.on_overflow'),
      onFailure: toEnum(backfill.on_failure, ['retry', 'drop', 'dead_letter', 'stop'], 'retry', warnings, 'backfill.on_failure'),
      retryBaseMs: toInt(backfill.retry_base_ms, 500, { min: 50, max: 60_000 }),
      retryMaxMs: toInt(backfill.retry_max_ms, 30_000, { min: 1000, max: 600_000 }),
      // 重启后是否把本地库里"游标之后"的流水补投出去（本地库即缓冲）
      catchUp: toBool(backfill.catch_up, true),
      deadLetterPath: path.resolve(
        ctx.rootDir,
        String(backfill.dead_letter_path || path.join(dataDir, 'dead-letter.ndjson')),
      ),
    },
    observability: {
      engineMetrics: {
        enabled: toBool(observability.engine_metrics?.enabled, false),
        intervalMs: toInt(observability.engine_metrics?.interval_seconds, 30, { min: 5 }) * 1000,
      },
      npuExporter: {
        enabled: toBool(observability.npu_exporter?.enabled, false),
        endpoint: observability.npu_exporter?.endpoint ? String(observability.npu_exporter.endpoint) : '',
        intervalMs: toInt(observability.npu_exporter?.interval_seconds, 30, { min: 5 }) * 1000,
      },
    },
    upstream: {
      timeoutMs: toInt(upstream.timeout_ms, DEFAULT_TIMEOUT_MS, { min: 1000, max: 3_600_000 }),
      userAgent: String(upstream.user_agent || 'ascend-smart-gateway/0.1.0'),
      defaultHeaders: upstream.default_headers && typeof upstream.default_headers === 'object'
        ? Object.fromEntries(Object.entries(upstream.default_headers).map(([k, v]) => [k, String(v)]))
        : {},
      sessionHeader: String(upstream.session_header || 'x-opencode-session'),
      maxRetries: toInt(upstream.max_retries, 1, { min: 0, max: 5 }),
    },
    bootstrap: {
      mode: ['merge', 'replace', 'skip'].includes(String(bootstrap.mode)) ? String(bootstrap.mode) : 'merge',
      models,
      services,
    },
    seed: {
      enabled: toBool(seed.enabled, false),
      demoDays: toInt(seed.demo_days, 14, { min: 0, max: 120 }),
      demoVolume: toInt(seed.demo_volume, 1200, { min: 0, max: 200_000 }),
      resetOnStart: toBool(seed.reset_on_start, false),
    },
    emergency,
    /**
     * 调测沙盒。
     *
     * 它不是"测试端口"：没有绕过鉴权，只是把"以谁的身份跑"变成可选参数。
     * 仍然默认开启，因为排障是运维刚需；关闭后 /admin/api/debug/* 全部返回 503。
     */
    debug: {
      enabled: toBool(debug.enabled, true),
      allowTenantAdmin: toBool(debug.allow_tenant_admin, true),
      allowAuthorizedKeys: toBool(debug.allow_authorized_keys, true),
      timeoutMs: toInt(debug.timeout_ms, 120_000, { min: 1000, max: 3_600_000 }),
      maxBatchSize: toInt(debug.max_batch_size, 8, { min: 1, max: 64 }),
      maxConcurrency: toInt(debug.max_concurrency, 4, { min: 1, max: 64 }),
      historyLimit: toInt(debug.history_limit, 500, { min: 50, max: 10_000 }),
      retentionDays: toInt(debug.retention_days, 30, { min: 1, max: 365 }),
      storeContent: toBool(debug.store_content, true),
      affectEndpointHealth: toBool(debug.affect_endpoint_health, true),
      recordMetering: toBool(debug.record_metering, false),
    },
  };

  if (!Number.isFinite(config.server.port) || config.server.port <= 0) {
    throw new ConfigError('server.port 不合法');
  }

  if (config.emergency.enabled && !config.emergency.mail.url && !config.emergency.smtp.host) {
    config.warnings.push('emergency.enabled=true 但既没有 HTTP 邮件 API 地址也没有 SMTP 中继：应急告警发不出去');
  }
  if (config.emergency.enabled && config.emergency.adminEmails.length === 0) {
    config.warnings.push('应急通道未配置管理员邮箱：请在「设置 → 应急密钥」中添加联系人，或设置 SMART_GATE_EMERGENCY_ADMIN_EMAILS');
  }
  if (config.emergency.enabled && !config.emergency.secret) {
    config.warnings.push(`未设置 SMART_GATE_EMERGENCY_SECRET：将使用 ${config.emergency.keyFile} 作为主密钥，请随数据库一起备份`);
  }

  if (config.debug.recordMetering) {
    config.warnings.push('debug.record_metering=true：调测流量会写入业务流水，可能影响成功率与分位时延统计');
  }
  if (config.debug.maxConcurrency > config.debug.maxBatchSize) {
    config.warnings.push(`debug.max_concurrency(${config.debug.maxConcurrency}) 大于 max_batch_size(${config.debug.maxBatchSize})：批场景的并发会被总数限制`);
  }

  // 存储驱动由 createStore() 在启动时解析：内置 sqlite，其它由客户二次开发注册
  if (config.backfill.enabled && config.backfill.sink === 'none') {
    config.warnings.push('backfill.enabled=true 但 backfill.sink=none：不会真正推送任何数据');
  }
  if (config.backfill.retryBaseMs > config.backfill.retryMaxMs) {
    config.warnings.push('backfill.retry_base_ms 大于 retry_max_ms，退避将按 max_ms 封顶');
  }
  if (config.backfill.enabled && config.backfill.catchUp && config.storage.retentionDays < 1) {
    config.warnings.push('backfill.catch_up 需要本地保留期支撑，storage.log_retention_days 建议不小于 3');
  }
  return config;
}

/** 解析配置文件内容（不做文件 IO，便于测试） */
export function parseConfigText(text, ctx) {
  const parsed = parseYaml(text, ctx.file);
  const expanded = expandDeep(parsed, process.env);
  return normalizeConfig(expanded, ctx);
}

/** 加载配置文件 */
export function loadConfig({ rootDir, profile, configFile, env = process.env }) {
  const profileName = profile || env.SMART_GATE_PROFILE || 'blank';
  const file = configFile
    ? path.resolve(rootDir, configFile)
    : path.join(rootDir, 'config', `gateway.${profileName}.yaml`);
  if (!existsSync(file)) {
    throw new ConfigError(`找不到配置文件: ${file}`);
  }
  const text = readFileSync(file, 'utf8');
  const parsed = parseYaml(text, file);
  const expanded = expandDeep(parsed, env);
  const config = normalizeConfig(expanded, { rootDir, profile: profileName, file });
  config.envFile = env.__SMART_GATE_ENV_FILE__ || null;
  return config;
}

/** 配置自检：返回问题列表（空数组表示可用） */
export function validateConfig(config) {
  const problems = [];
  if (!config.server.host) problems.push('server.host 为空');
  const emergencyMailUrl = config.emergency?.mail?.url;
  if (emergencyMailUrl && !/^https?:\/\//i.test(emergencyMailUrl)) {
    problems.push(`emergency.mail.url 必须是 http(s) 地址: ${emergencyMailUrl}`);
  }
  if (config.emergency?.smtp?.host && !(config.emergency.smtp.port > 0 && config.emergency.smtp.port < 65536)) {
    problems.push('emergency.smtp.port 不合法');
  }
  if (config.bootstrap.models.length === 0 && config.profile === 'local') {
    problems.push('local profile 应至少注册一个模型');
  }
  for (const m of config.bootstrap.models) {
    if (m.endpoints.length === 0) problems.push(`模型 ${m.id} 没有可用 endpoint`);
    for (const ep of m.endpoints) {
      try {
        const u = new URL(ep.baseUrl);
        if (!['http:', 'https:'].includes(u.protocol)) problems.push(`模型 ${m.id} endpoint 协议不支持: ${ep.baseUrl}`);
      } catch {
        problems.push(`模型 ${m.id} endpoint 不是合法 URL: ${ep.baseUrl}`);
      }
    }
  }
  return problems;
}

export { GatewayError };
