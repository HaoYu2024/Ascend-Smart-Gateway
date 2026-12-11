/**
 * 应急联系人：JSON / CSV 两条录入路径。
 *
 * 之所以把 CSV 做成"下载模板 → 线下填 → 上传"而不是只做逐条弹窗：
 * 应急场景里联系人往往是"一整个值班表"，让运维在页面上一条条点不现实，
 * 而且局点通常要求把名单留档。CSV 同时是导入格式和导出格式，可往返编辑。
 *
 * CSV 解析遵循 RFC 4180 的常见子集：双引号包裹、"" 转义、字段内逗号/换行、CRLF、BOM。
 * 表头支持中英文别名，缺列时给出明确错误，而不是静默丢行。
 */
import { toCsv } from '../util.mjs';

export const CONTACT_ROLES = ['admin', 'key_user', 'oncall'];

export const ROLE_LABEL = {
  admin: '平台管理员',
  key_user: '关键用户',
  oncall: '值班',
};

const ROLE_ALIASES = {
  admin: 'admin', administrator: 'admin', 管理员: 'admin', 平台管理员: 'admin', 超级管理员: 'admin',
  key_user: 'key_user', keyuser: 'key_user', user: 'key_user', 关键用户: 'key_user', 业务关键用户: 'key_user', 用户: 'key_user',
  oncall: 'oncall', 'on-call': 'oncall', 值班: 'oncall', 值班人员: 'oncall',
};

/** CSV 列定义：key 是内部字段，aliases 是表头可接受的写法（大小写不敏感） */
export const CSV_COLUMNS = [
  { key: 'name', label: '姓名', aliases: ['name', '姓名', '名称', '联系人'] },
  { key: 'email', label: '邮箱', aliases: ['email', 'mail', '邮箱', '邮件', '电子邮件'] },
  { key: 'role', label: '角色', aliases: ['role', '角色', '身份'] },
  { key: 'tenantId', label: '租户ID', aliases: ['tenant_id', 'tenantid', 'tenant', '租户', '租户id'] },
  { key: 'userId', label: '用户ID', aliases: ['user_id', 'userid', 'user', '用户', '用户id'] },
  { key: 'businessId', label: '业务ID', aliases: ['business_id', 'businessid', 'business', '业务', '业务id'] },
  { key: 'enabled', label: '启用', aliases: ['enabled', '启用', '是否启用', '状态'] },
  { key: 'note', label: '备注', aliases: ['note', '备注', '说明'] },
];

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** RFC 4180 子集解析：返回字符串二维数组 */
export function parseCsv(text, { strict = false } = {}) {
  const source = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        if (strict && i + 1 < source.length && ![',', '\n'].includes(source[i + 1])) throw new Error('CSV 闭引号后有多余字符');
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      if (strict && field.length) throw new Error('CSV 引号必须位于字段开头');
      quoted = true;
      i += 1;
      continue;
    }
    if (ch === ',') {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }
    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }
  if (quoted) throw new Error('CSV 引号未闭合');
  row.push(field);
  rows.push(row);
  // 末尾空行不当作数据
  return rows.filter((item) => item.some((value) => String(value).trim() !== ''));
}

function normalizeHeader(value) {
  return String(value || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function mapHeaderRow(row) {
  const mapping = new Map();
  row.forEach((cell, index) => {
    const normalized = normalizeHeader(cell);
    const column = CSV_COLUMNS.find((item) => item.aliases.some((alias) => normalizeHeader(alias) === normalized));
    if (column && !mapping.has(column.key)) mapping.set(column.key, index);
  });
  return mapping;
}

function toBool(value, fallback = true) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  if (['1', 'true', 'yes', 'y', 'on', '启用', '是', '开'].includes(text)) return true;
  if (['0', 'false', 'no', 'n', 'off', '停用', '否', '关'].includes(text)) return false;
  return fallback;
}

/** 角色归一：接受 admin / key_user / 管理员 / 关键用户 / 值班 */
export function normalizeRole(value, fallback = 'key_user') {
  const text = String(value ?? '').trim();
  if (!text) return fallback;
  const normalized = ROLE_ALIASES[text.toLowerCase()] || ROLE_ALIASES[text];
  if (normalized) return normalized;
  return fallback;
}

/** 校验并归一单条联系人；非法时抛出带上下文的中文错误 */
export function normalizeContactInput(input = {}) {
  const email = String(input.email || '').trim();
  if (!email) throw new Error('缺少邮箱');
  if (!EMAIL_RE.test(email)) throw new Error(`邮箱不合法：${email}`);
  const name = String(input.name || '').trim() || email.split('@')[0];
  if (name.length > 80) throw new Error('姓名过长（最多 80 字符）');
  const role = normalizeRole(input.role, 'key_user');
  const tenantId = input.tenantId ?? input.tenant_id;
  const userId = input.userId ?? input.user_id;
  const businessId = input.businessId ?? input.business_id;
  return {
    name,
    email: email.toLowerCase(),
    role,
    tenantId: tenantId ? String(tenantId).trim().slice(0, 64) : null,
    userId: userId ? String(userId).trim().slice(0, 64) : null,
    businessId: businessId ? String(businessId).trim().slice(0, 64) : null,
    enabled: toBool(input.enabled, true),
    note: input.note ? String(input.note).trim().slice(0, 500) : null,
  };
}

/**
 * CSV → 记录。返回 { records, errors, headerFound, unknownHeaders }
 * 每一行都带 line（1 基，含表头），方便前端指出"第几行有问题"。
 */
export function csvToContacts(text) {
  const rows = parseCsv(text);
  if (rows.length === 0) return { records: [], errors: [{ line: 0, message: 'CSV 为空' }], headerFound: false };

  const mapping = mapHeaderRow(rows[0]);
  const hasEmail = mapping.has('email');
  const headerFound = hasEmail;
  const bodyRows = headerFound ? rows.slice(1) : rows;
  const errors = [];
  const records = [];

  if (!headerFound) {
    errors.push({
      line: 1,
      message: '第一行必须是表头，且至少包含「邮箱 / email」列；可直接下载模板后填写',
    });
    return { records, errors, headerFound };
  }

  const seen = new Map();
  bodyRows.forEach((cells, index) => {
    const line = headerFound ? index + 2 : index + 1;
    const get = (key) => {
      const at = mapping.get(key);
      return at === undefined ? '' : String(cells[at] ?? '').trim();
    };
    const email = get('email');
    if (!email) {
      // 只有整行都空时才跳过（例如多打的空行），否则报错
      if (cells.every((cell) => String(cell).trim() === '')) return;
      errors.push({ line, email: '', message: '该行没有邮箱，已跳过' });
      return;
    }
    try {
      const record = normalizeContactInput({
        name: get('name'),
        email,
        role: get('role'),
        tenantId: get('tenantId'),
        userId: get('userId'),
        businessId: get('businessId'),
        enabled: get('enabled'),
        note: get('note'),
      });
      if (seen.has(record.email)) {
        errors.push({ line, email: record.email, message: `与第 ${seen.get(record.email)} 行邮箱重复` });
        return;
      }
      seen.set(record.email, line);
      records.push({ ...record, line });
    } catch (e) {
      errors.push({ line, email, message: e.message });
    }
  });

  return { records, errors, headerFound };
}

/** 单条联系人 → CSV 行对象（模板与导出共用同一套列） */
export function contactToCsvRow(contact = {}) {
  return {
    name: contact.name || '',
    email: contact.email || '',
    role: contact.role || 'key_user',
    tenant_id: contact.tenantId || '',
    user_id: contact.userId || '',
    business_id: contact.businessId || '',
    enabled: contact.enabled === false ? 'false' : 'true',
    note: contact.note || '',
  };
}

/** 导出为 CSV 文本（带 UTF-8 BOM，Excel 直接打开不乱码） */
export function contactsToCsv(contacts = []) {
  const rows = contacts.map((contact) => contactToCsvRow(contact));
  const header = ['name', 'email', 'role', 'tenant_id', 'user_id', 'business_id', 'enabled', 'note'];
  return `\uFEFF${toCsv(rows, header)}`;
}

/** 下载用模板：表头 + 一行管理员示例 + 一行关键用户示例 */
export function contactsTemplateCsv() {
  return contactsToCsv([
    {
      name: '平台管理员',
      email: 'admin@example.com',
      role: 'admin',
      tenantId: '',
      userId: '',
      businessId: '',
      enabled: true,
      note: '示例行：请替换为真实邮箱后删除本备注',
    },
    {
      name: '业务关键用户',
      email: 'owner@example.com',
      role: 'key_user',
      tenantId: 't001',
      userId: 'u001',
      businessId: 'b001',
      enabled: true,
      note: '示例行：策略指定的关键用户',
    },
  ]);
}

/**
 * 导入联系人。
 *
 *   merge   —— 按邮箱 upsert，未出现在文件里的联系人保留
 *   replace —— 用文件内容整体替换（先清空再写入），适合"名单以线下表格为准"
 *
 * dryRun 时只算差异不落库，前端可以先预览再确认。
 */
export function importContacts({ store, csv, mode = 'merge', dryRun = false, source = 'csv', maxRows = 2000 } = {}) {
  const parsed = csvToContacts(csv);
  const errors = [...parsed.errors];
  if (parsed.records.length > maxRows) {
    throw new Error(`单次最多导入 ${maxRows} 行，当前 ${parsed.records.length} 行；请拆分后分批导入`);
  }

  const existing = store.listEmergencyContacts({ limit: 5000 });
  const byEmail = new Map(existing.map((contact) => [String(contact.email).toLowerCase(), contact]));
  const report = {
    mode: mode === 'replace' ? 'replace' : 'merge',
    dryRun: Boolean(dryRun),
    parsed: parsed.records.length,
    created: 0,
    updated: 0,
    unchanged: 0,
    removed: 0,
    errors,
    contacts: [],
  };

  const planned = [];
  for (const record of parsed.records) {
    const current = byEmail.get(record.email);
    if (!current) {
      report.created += 1;
      planned.push({ action: 'create', record });
      continue;
    }
    const same = current.name === record.name
      && current.role === record.role
      && (current.tenantId || null) === (record.tenantId || null)
      && (current.userId || null) === (record.userId || null)
      && (current.businessId || null) === (record.businessId || null)
      && current.enabled === record.enabled
      && (current.note || null) === (record.note || null);
    if (same) {
      report.unchanged += 1;
      planned.push({ action: 'unchanged', record, id: current.id });
    } else {
      report.updated += 1;
      planned.push({ action: 'update', record, id: current.id });
    }
  }

  if (report.mode === 'replace') {
    const keep = new Set(parsed.records.map((record) => record.email));
    report.removed = existing.filter((contact) => !keep.has(String(contact.email).toLowerCase())).length;
  }

  if (!dryRun) {
    const apply = () => {
      if (report.mode === 'replace') {
        for (const contact of existing) store.deleteEmergencyContact(contact.id);
      }
      for (const item of planned) {
        if (item.action === 'unchanged') continue;
        const saved = store.upsertEmergencyContact({ ...item.record, id: item.id, source });
        report.contacts.push(saved);
      }
    };
    if (typeof store.transaction === 'function') store.transaction(apply);
    else apply();
  } else {
    report.contacts = planned
      .filter((item) => item.action !== 'unchanged')
      .map((item) => ({
        id: item.id || null,
        ...item.record,
        action: item.action,
      }));
  }

  return report;
}
