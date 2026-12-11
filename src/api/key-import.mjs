import { parseCsv } from '../emergency/contacts.mjs';
import { GatewayError } from '../util.mjs';
import { normalizeId } from '../guard.mjs';

const required = ['tenant_id', 'user_id', 'business_id', 'scope'];
const allowed = new Set([...required, 'label', 'expires_on']);

export function importKeyConfigs(store, csv, actor, clientIp) {
  if (typeof csv !== 'string' || Buffer.byteLength(csv) > 65536) {
    throw new GatewayError('invalid_csv', '请上传 64 KiB 以内的 UTF-8 CSV 文件');
  }
  let rows;
  try {
    rows = parseCsv(csv, { strict: true });
  } catch {
    throw new GatewayError('invalid_csv', 'CSV 引号格式错误');
  }
  const headers = (rows.shift() || []).map(value => value.trim());
  if (required.some(field => !headers.includes(field)) || headers.some(field => !allowed.has(field))
      || new Set(headers).size !== headers.length) {
    throw new GatewayError('invalid_csv', '表头缺失、重复或含未知列，请使用配置模板');
  }
  if (!rows.length || rows.length > 100) throw new GatewayError('invalid_csv', '每批需包含 1 至 100 条配置');
  return store.transaction(() => rows.map((cells, index) => {
    try {
      if (cells.length !== headers.length) throw new GatewayError('invalid_csv', '列数与表头不符');
      const fields = Object.fromEntries(headers.map((field, i) => [field, cells[i].trim()]));
      const tenantId = normalizeId(fields.tenant_id, 'tenant');
      if (actor.scope === 'tenant' && (tenantId !== actor.tenantId || fields.scope !== 'project')) {
        throw new GatewayError('admin_scope_denied', '租户管理员仅可导入本租户的用户专用密钥', 403);
      }
      if (!['project', 'tenant'].includes(fields.scope)) throw new GatewayError('invalid_scope', 'scope 仅允许 project 或 tenant');
      if ((fields.label || '').length > 128) throw new GatewayError('invalid_csv', '标签不能超过 128 个字符');
      const key = store.createApiKey({
        tenantId, userId: normalizeId(fields.user_id, 'user'), businessId: normalizeId(fields.business_id, 'business'),
        scope: fields.scope, label: fields.label || null, expiresOn: fields.expires_on || null,
      });
      store.appendAudit({ actor: actor.name, action: 'key.create', targetType: 'api_key', targetId: key.id,
        detail: { source: 'csv', scope: key.scope, businessId: key.businessId }, clientIp });
      return { record: index + 1, id: key.id, tenantId, userId: key.userId, businessId: key.businessId,
        scope: key.scope, label: key.label, expiresOn: key.expiresOn, apiKey: key.plaintext };
    } catch (error) {
      if (!(error instanceof GatewayError)) throw error;
      throw new GatewayError(error.code, `第 ${index + 1} 条配置：${error.message}。整批未签发。`, error.status);
    }
  }));
}
