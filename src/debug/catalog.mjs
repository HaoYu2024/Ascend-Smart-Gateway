/**
 * 调测场景目录（Scenario Catalog）。
 *
 * 设计目标：**加能力不改前端**。
 * 一个场景 = 一份声明（id / 分组 / 标题 / 参数表 / 结果类型）+ 一个 run(ctx) 执行函数。
 * 前端拿这份声明直接渲染表单与结果面板；后续要做「业务分流」「自动 Batch 聚合」
 * 这些新能力时，只要在后端注册一个新场景，页面立刻出现入口，不需要改 app.js。
 *
 * 参数表是唯一的前后端契约，因此这里的校验必须严格：
 * 类型不认识、必填缺失、数值越界、选项不在枚举内 —— 一律 400，不做静默兜底。
 */
import { GatewayError } from '../util.mjs';

/** 参数控件类型：前端按这个渲染，新增类型需要前后端同时支持 */
export const PARAM_TYPES = new Set(['text', 'textarea', 'number', 'boolean', 'select', 'model', 'endpoint', 'service', 'json']);

/** 结果类型：前端按这个选结果面板渲染器，未知类型统一按 JSON/KV 展示 */
export const RESULT_KINDS = new Set(['chat', 'route', 'batch', 'probe', 'convert', 'generic']);

const registry = new Map();
const order = [];

/**
 * 注册一个场景。
 * @param {{
 *   id: string, group: string, title: string, description?: string, icon?: string,
 *   resultKind?: string, supportsStream?: boolean, requiresModel?: boolean,
 *   params?: Array<object>, notes?: string[], run: (ctx) => Promise<object>
 * }} scenario
 */
export function registerScenario(scenario) {
  if (!scenario || typeof scenario !== 'object') throw new Error('场景定义必须是对象');
  const id = String(scenario.id || '').trim();
  if (!/^[a-z][a-z0-9._-]{1,63}$/.test(id)) throw new Error(`非法场景 ID: ${scenario.id}`);
  if (registry.has(id)) throw new Error(`重复注册的场景 ID: ${id}`);
  if (typeof scenario.run !== 'function') throw new Error(`场景 ${id} 缺少 run(ctx)`);
  const params = Array.isArray(scenario.params) ? scenario.params.map((param) => normalizeParam(id, param)) : [];
  const names = new Set();
  for (const param of params) {
    if (names.has(param.name)) throw new Error(`场景 ${id} 参数重复: ${param.name}`);
    names.add(param.name);
  }
  const stored = {
    ...scenario,
    id,
    group: String(scenario.group || '其他'),
    title: String(scenario.title || id),
    description: String(scenario.description || ''),
    icon: String(scenario.icon || 'flask'),
    resultKind: RESULT_KINDS.has(scenario.resultKind) ? scenario.resultKind : 'generic',
    supportsStream: scenario.supportsStream !== false,
    requiresModel: scenario.requiresModel !== false,
    params,
    notes: Array.isArray(scenario.notes) ? scenario.notes.map(String) : [],
  };
  registry.set(id, stored);
  order.push(id);
  return stored;
}

function normalizeParam(scenarioId, raw) {
  const name = String(raw?.name || '').trim();
  if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name)) throw new Error(`场景 ${scenarioId} 参数名非法: ${name}`);
  const type = String(raw.type || 'text');
  if (!PARAM_TYPES.has(type)) throw new Error(`场景 ${scenarioId} 参数 ${name} 类型未知: ${type}`);
  const param = {
    name,
    label: String(raw.label || name),
    type,
    required: raw.required === true,
    description: raw.description ? String(raw.description) : '',
    placeholder: raw.placeholder ? String(raw.placeholder) : '',
    hint: raw.hint ? String(raw.hint) : '',
    rows: Number.isFinite(Number(raw.rows)) ? Math.min(20, Math.max(2, Number(raw.rows))) : 4,
    full: raw.full === true,
    default: raw.default,
  };
  if (type === 'number') {
    if (Number.isFinite(Number(raw.min))) param.min = Number(raw.min);
    if (Number.isFinite(Number(raw.max))) param.max = Number(raw.max);
    param.step = Number.isFinite(Number(raw.step)) ? Number(raw.step) : 1;
  }
  if (type === 'select') {
    const options = Array.isArray(raw.options) ? raw.options : [];
    if (options.length === 0) throw new Error(`场景 ${scenarioId} 参数 ${name} 是 select 但没给选项`);
    param.options = options.map((option) => (
      typeof option === 'string'
        ? { value: option, label: option }
        : { value: String(option.value), label: String(option.label ?? option.value) }
    ));
    if (param.default === undefined) param.default = param.options[0].value;
  }
  return param;
}

/** 供前端使用的场景描述（不含执行函数与选项来源之外的实现细节） */
export function publicScenario(scenario) {
  return {
    id: scenario.id,
    group: scenario.group,
    title: scenario.title,
    description: scenario.description,
    icon: scenario.icon,
    resultKind: scenario.resultKind,
    supportsStream: scenario.supportsStream,
    requiresModel: scenario.requiresModel,
    params: scenario.params,
    notes: scenario.notes,
  };
}

export function listScenarios() {
  return order.map((id) => publicScenario(registry.get(id)));
}

export function getScenario(id) {
  return registry.get(String(id || '')) || null;
}

/**
 * 参数校验与归一化。
 * @param {object} scenario 已注册场景
 * @param {object} input     请求里的 params 对象
 * @returns {object} 归一化后的参数（含默认值）
 */
export function coerceParams(scenario, input = {}) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const known = new Set(scenario.params.map((param) => param.name));
  for (const key of Object.keys(source)) {
    if (!known.has(key)) {
      throw new GatewayError('invalid_param', `场景 ${scenario.id} 不支持参数: ${key}`, 400, { param: key });
    }
  }
  const out = {};
  for (const param of scenario.params) {
    const present = Object.prototype.hasOwnProperty.call(source, param.name);
    const raw = present ? source[param.name] : param.default;
    const value = coerceParamValue(scenario, param, raw, present);
    if (value !== undefined) out[param.name] = value;
  }
  return out;
}

function coerceParamValue(scenario, param, raw, present) {
  const fail = (message) => {
    throw new GatewayError('invalid_param', `参数「${param.label}」${message}`, 400, { param: param.name });
  };
  if (raw === undefined || raw === null || raw === '') {
    if (param.required) fail('不能为空');
    if (param.type === 'boolean') return Boolean(param.default);
    return param.default === undefined ? undefined : param.default;
  }
  switch (param.type) {
    case 'text':
    case 'textarea':
    case 'model':
    case 'endpoint':
    case 'service': {
      const text = String(raw);
      if (text.length > 200_000) fail('过长（上限 200000 字符）');
      return text;
    }
    case 'number': {
      const n = Number(raw);
      if (!Number.isFinite(n)) fail('必须是数字');
      if (param.min !== undefined && n < param.min) fail(`不能小于 ${param.min}`);
      if (param.max !== undefined && n > param.max) fail(`不能大于 ${param.max}`);
      return n;
    }
    case 'boolean':
      return raw === true || raw === 'true' || raw === 1 || raw === '1' || raw === 'on';
    case 'select': {
      const value = String(raw);
      if (!param.options.some((option) => option.value === value)) {
        fail(`只能是 ${param.options.map((option) => option.value).join(' / ')}`);
      }
      return value;
    }
    case 'json': {
      if (typeof raw === 'object') return raw;
      const text = String(raw);
      if (text.length > 200_000) fail('过长（上限 200000 字符）');
      try {
        return JSON.parse(text);
      } catch (e) {
        return fail(`不是合法 JSON：${e.message}`);
      }
    }
    default:
      return present ? raw : undefined;
  }
}

/** 测试用：清空注册表 */
export function resetCatalog() {
  registry.clear();
  order.length = 0;
}
