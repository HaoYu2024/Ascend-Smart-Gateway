/**
 * 写入护栏：输入规范化 + SQL 安全辅助（V0.14）。
 *
 * 这一层解决的问题，按风险排序：
 *
 *  1. **ID 是主键/外键，却从来没有服务端校验**。前端表单校验可以被任意 HTTP 客户端绕过，
 *     于是 "t001"、"t001 "、"t001\n" 会变成三个不同的租户；引号、分号、换行、超长串
 *     也会顺着 ID 一路流进数据库、拼进 API Key 明文、写进审计日志与响应。
 *     ID 是最容易被忽略的注入入口，因为大家默认"ID 是我自己生成的"。
 *  2. **自由文本（名称/备注/描述）没有去控制字符、没有限长**。CRLF 会污染审计日志与
 *     导出文件；超长字段会把 SQLite 页撑大，前端也无法展示。
 *  3. **LIKE 查询没有转义通配符**。搜索框输入一个 "%" 就让查询退化成全表扫描
 *     （可用性攻击），"_" 则会静默改变匹配语义。
 *  4. **分页参数没有做整数校验**。Number('abc') 是 NaN，绑进 SQLite 会变成 NULL，
 *     而 `limit NULL` 等价于"不限制"——一次手误就能把整张表拉出来。
 *
 * 设计原则：宁可 400 报错，也不静默截断、静默改写。静默截断会造出第二个同名实体，
 * 正是本项目要消除的"重复写入"问题。
 *
 * 注意：所有取值仍然走 sqlite 的绑定参数。本模块的作用是"在绑定之前把非法输入挡掉"，
 * 与参数化查询互为纵深防御，不是替代关系。
 */
import { GatewayError } from './util.mjs';

/* ----------------------------- 控制字符 ----------------------------- */

/** 单行字段：所有控制字符（含 CR/LF、NUL、LS/PS）替换为空格 */
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** 多行字段：保留 \n 与 \t，其余控制字符删除 */
const MULTI_LINE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * 把值转成可安全放进错误消息的形式：控制字符转义成 \uXXXX，
 * 避免攻击者用换行把假日志行写进错误响应。
 */
function describe(value) {
  const text = String(value ?? '').replace(
    SINGLE_LINE_CONTROL,
    (ch) => `\\u${ch.codePointAt(0).toString(16).padStart(4, '0')}`,
  );
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}

/* ----------------------------- ID ----------------------------- */

/**
 * 三段式 API Key 的租户/用户/业务 ID 都不能包含 '-'：
 * 明文形如 `t001-u001-b001-<secret>`，ID 里一旦有 '-'，密钥将无法被稳定解析，
 * 也无法生成合法的邀请码。这里从源头禁止，而不是等签发密钥时才报错。
 */
const SLUG_ID = {
  max: 32,
  pattern: /^[A-Za-z0-9][A-Za-z0-9._]{0,31}$/,
  hint: '必须以字母或数字开头，只能包含字母、数字、点、下划线，最长 32 位，且不能包含 -（会破坏 API Key 的三段式结构）',
};

/** 模型/端点/服务/服务器等"资源 ID"：允许 ':' 与 '-'，用于版本号与实例编号 */
const RESOURCE_ID = {
  max: 64,
  pattern: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/,
  hint: '必须以字母或数字开头，只能包含字母、数字、点、下划线、冒号、连字符，最长 64 位',
};

export const ID_RULES = Object.freeze({
  tenant: { ...SLUG_ID, label: '租户' },
  user: { ...SLUG_ID, label: '用户' },
  business: { ...SLUG_ID, label: '业务' },
  model: { ...RESOURCE_ID, label: '模型' },
  endpoint: { ...RESOURCE_ID, label: '端点' },
  service: { ...RESOURCE_ID, label: '服务' },
  server: { ...RESOURCE_ID, label: '服务器' },
  sla: { ...RESOURCE_ID, label: 'SLA 策略' },
  key: { ...RESOURCE_ID, label: 'API Key' },
});

/**
 * 校验并归一一个实体 ID。
 * @param {unknown} value 原始输入
 * @param {keyof typeof ID_RULES} kind ID 类型
 * @param {{required?: boolean}} [options] required=false 时空值返回 null，由调用方生成 ID
 * @returns {string|null}
 */
export function normalizeId(value, kind, { required = true } = {}) {
  const rule = ID_RULES[kind];
  if (!rule) throw new GatewayError('internal_error', `未定义的 ID 类型: ${kind}`, 500);
  const raw = value === null || value === undefined ? '' : String(value).trim();
  if (!raw) {
    if (!required) return null;
    throw new GatewayError('invalid_id', `${rule.label} ID 不能为空`, 400, { param: 'id' });
  }
  if (raw.length > rule.max || !rule.pattern.test(raw)) {
    throw new GatewayError(
      'invalid_id',
      `${rule.label} ID 不合法（${describe(raw)}）：${rule.hint}`,
      400,
      { param: 'id' },
    );
  }
  return raw;
}

/** ID 是否合法（不抛异常，用于过滤而不是拒绝的场景） */
export function isValidId(value, kind) {
  try {
    normalizeId(value, kind);
    return true;
  } catch {
    return false;
  }
}

/* ----------------------------- 自由文本 ----------------------------- */

/**
 * 单行文本：去控制字符、折叠空白、限长。
 * 空串与纯空白视为"未填写"，返回 null。
 */
export function normalizeLine(value, { field = '文本', max = 120, required = false } = {}) {
  if (value === null || value === undefined) {
    if (required) throw new GatewayError('invalid_request', `${field}不能为空`, 400, { param: 'name' });
    return null;
  }
  const text = String(value).replace(SINGLE_LINE_CONTROL, ' ').replace(/\s+/g, ' ').trim();
  if (!text) {
    if (required) throw new GatewayError('invalid_request', `${field}不能为空`, 400, { param: 'name' });
    return null;
  }
  if (text.length > max) {
    throw new GatewayError('invalid_request', `${field}超过 ${max} 个字符（当前 ${text.length}）`, 400, { param: 'name' });
  }
  return text;
}

/** 多行文本：保留换行（描述/备注），其余控制字符清除 */
export function normalizeBlock(value, { field = '文本', max = 2000 } = {}) {
  if (value === null || value === undefined) return null;
  const text = String(value)
    .replace(/\r\n?/g, '\n')
    .replace(MULTI_LINE_CONTROL, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!text) return null;
  if (text.length > max) {
    throw new GatewayError('invalid_request', `${field}超过 ${max} 个字符（当前 ${text.length}）`, 400, { param: 'note' });
  }
  return text;
}

/** 邮箱：只校验形状，不做 DNS/可达性校验 */
export function normalizeEmail(value, { field = '邮箱', max = 254 } = {}) {
  const text = normalizeLine(value, { field, max });
  if (!text) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) {
    throw new GatewayError('invalid_request', `${field}格式不合法：${describe(text)}`, 400, { param: 'email' });
  }
  return text;
}

/** 上游地址：必须是 http/https 绝对 URL，并去掉尾部斜杠便于拼接路径 */
export function normalizeUrl(value, { field = 'URL', max = 2048, required = true } = {}) {
  const text = normalizeLine(value, { field, max, required });
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new GatewayError('invalid_request', `${field}不是合法 URL：${describe(text)}`, 400, { param: 'baseUrl' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new GatewayError('invalid_request', `${field}只支持 http/https：${describe(text)}`, 400, { param: 'baseUrl' });
  }
  return text.replace(/\/+$/, '');
}

/** 环境变量名：只允许 POSIX 变量名，避免用奇怪的名字去读 process.env */
export function normalizeEnvName(value, { field = '环境变量名', max = 128 } = {}) {
  const text = normalizeLine(value, { field, max });
  if (!text) return null;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(text)) {
    throw new GatewayError('invalid_request', `${field}不合法：${describe(text)}`, 400, { param: 'apiKeyEnv' });
  }
  return text;
}

/* ----------------------------- 数值 / 枚举 ----------------------------- */

/** 必填整数：拒绝 NaN / Infinity / 小数，避免 NaN 绑成 NULL */
export function normalizeInt(value, { field = '数值', fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new GatewayError('invalid_request', `${field}必须是整数：${describe(value)}`, 400, { param: field });
  }
  return Math.min(max, Math.max(min, n));
}

/** 可选整数：未填写返回 null，而不是 0（0 与"未知"在容量口径上含义不同） */
export function normalizeOptionalInt(value, { field = '数值', min = 0, max = 1_000_000 } = {}) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new GatewayError('invalid_request', `${field}必须是整数：${describe(value)}`, 400, { param: field });
  }
  return Math.min(max, Math.max(min, n));
}

/**
 * 分页 limit：非法值回退默认值而不是报错（查询参数天然容易写错，报错反而更难用）。
 * 关键点是**绝不把 NaN 传进 SQL**。
 *
 * 注意 null / '' 也走默认值：URLSearchParams.get() 对"参数不存在"返回 null，
 * 而 Number(null) === 0 —— 如果不先挡掉，缺省 limit 会变成 1，页面只出一行。
 */
export function normalizeLimit(value, { fallback = 50, max = 500 } = {}) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return fallback;
  return Math.min(max, Math.max(1, n));
}

/** 分页 offset：非法值归零 */
export function normalizeOffset(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return 0;
  return n;
}

/** 枚举字段：大小写不敏感，非法值 400，空值取默认 */
export function normalizeEnum(value, { field = '枚举', allowed = [], fallback = null } = {}) {
  if (value === null || value === undefined || value === '') {
    if (fallback !== null) return fallback;
    throw new GatewayError('invalid_request', `${field}不能为空`, 400);
  }
  const text = String(value).trim().toLowerCase();
  if (!allowed.includes(text)) {
    throw new GatewayError(
      'invalid_request',
      `${field}只能是 ${allowed.join(' / ')}，收到：${describe(value)}`,
      400,
    );
  }
  return text;
}

/* ----------------------------- SQL 辅助 ----------------------------- */

/**
 * 转义 LIKE 通配符。必须与 `like ? escape '!'` 一起使用，
 * 否则用户输入的 % 与 _ 会被当成通配符。
 */
export function escapeLike(value) {
  return String(value ?? '').replace(/[!%_]/g, (ch) => `!${ch}`);
}

/** LIKE 语句统一后缀：ESCAPE 字符固定 '!'，避免反斜杠在不同 SQL 方言里语义漂移 */
export const LIKE_ESCAPE = " escape '!'";

const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 标识符断言：表名/列名只能来自代码常量。
 * 用户输入永远只能作为绑定参数进入 SQL；这里对"拼进 SQL 文本"的少数位置做最后一道断言，
 * 防止后续维护时不小心把变量插进 SQL 字符串。
 */
export function sqlIdent(name) {
  if (typeof name !== 'string' || !SQL_IDENTIFIER.test(name)) {
    throw new GatewayError('internal_error', `拒绝把非法标识符拼进 SQL: ${describe(name)}`, 500);
  }
  return name;
}

/** SQLite 唯一约束冲突：主键 1555 / 唯一索引 2067 */
export function isUniqueConstraintError(e) {
  if (!e) return false;
  if (e.errcode === 1555 || e.errcode === 2067) return true;
  return typeof e.message === 'string' && e.message.includes('UNIQUE constraint failed');
}

/**
 * 统一的"已存在"错误（HTTP 409）。
 * 调用方据此区分"重复提交"与"参数错误"，前端也能给出明确提示。
 */
export function duplicateError(label, id) {
  return new GatewayError(
    'already_exists',
    `${label} ID 已存在：${describe(id)}。写入被拒绝，未覆盖已有记录；如需修改请使用更新接口`,
    409,
    { param: 'id' },
  );
}
