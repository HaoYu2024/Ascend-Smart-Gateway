/**
 * 应急密钥（Break-glass）管理端接口。
 *
 * 全部接口仅平台管理员可用：应急通道能直接外发裸金属平台 Key，
 * 一旦下放给租户管理者，等于把"最高权限的凭据"交给租户。
 *
 * 路由（挂在 /admin/api 下）：
 *   GET    /emergency                       状态、配置、联系人、最近事件
 *   PATCH  /emergency                       更新通道/策略/密钥
 *   POST   /emergency/probe                 联网探测（含集群可达节点）
 *   POST   /emergency/test                  发测试告警（可不带真实密钥）
 *   POST   /emergency/trigger               演练：真实发一次告警
 *   GET    /emergency/events                事件列表
 *   GET    /emergency/events/:id            事件详情 + 投递明细
 *   POST   /emergency/events/:id/ack        确认事件
 *   GET    /emergency/contacts              联系人列表
 *   POST   /emergency/contacts              新增联系人
 *   PATCH  /emergency/contacts/:id          修改联系人
 *   DELETE /emergency/contacts/:id          删除联系人
 *   GET    /emergency/contacts.csv          下载 CSV（?template=1 下载模板）
 *   POST   /emergency/contacts/import       上传 CSV（支持 dryRun 预览）
 */
import { GatewayError } from '../util.mjs';
import { readBody, readJson, readOptionalJson, sendJson, sendText } from './common.mjs';
import { contactToCsvRow, contactsTemplateCsv, contactsToCsv, importContacts } from '../emergency/contacts.mjs';

function requirePlatform(actor) {
  if (!actor || actor.scope !== 'platform') {
    throw new GatewayError('admin_scope_denied', '应急密钥涉及平台级凭据，仅平台管理员可操作', 403);
  }
}

function csvHeaders() {
  return 'text/csv; charset=utf-8';
}

export async function handleEmergencyRoutes(ctx, req, res, url, sub, actor, audit) {
  const emergency = ctx.emergency;
  if (!emergency) {
    throw new GatewayError('emergency_unavailable', '应急密钥服务未初始化', 503);
  }
  requirePlatform(actor);

  const method = req.method || 'GET';
  const q = url.searchParams;
  const bodyLimit = ctx.config.server.bodyLimitBytes;

  /* ------------------------------ 状态 ------------------------------ */
  if (sub === '/emergency' && method === 'GET') {
    const status = await emergency.status({ probe: q.get('probe') === '1' });
    sendJson(res, 200, status);
    return;
  }

  if (sub === '/emergency' && method === 'PATCH') {
    const body = await readJson(req, bodyLimit);
    const result = await emergency.updateSettings(body, { actor });
    audit('emergency.settings.update', 'emergency', 'global', {
      keys: Object.keys(result.applied || {}),
    });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  /* ------------------------------ 探测 / 测试 / 演练 ------------------------------ */
  if (sub === '/emergency/probe' && (method === 'POST' || method === 'GET')) {
    const network = await emergency.probe();
    emergency.publishHeartbeat(network);
    const cluster = emergency.clusterState();
    audit('emergency.probe', 'emergency', 'network', { online: network.online, via: network.via });
    sendJson(res, 200, { network, cluster });
    return;
  }

  if (sub === '/emergency/test' && method === 'POST') {
    const body = await readOptionalJson(req, bodyLimit);
    const toList = Array.isArray(body.to)
      ? body.to
      : String(body.to || '').split(/[,;\s]+/).map((item) => item.trim()).filter(Boolean);
    const recipients = toList.map((email) => ({ email, role: 'admin', name: '测试收件人', contactId: null }));
    const result = await emergency.dispatch({
      kind: 'test',
      severity: 'info',
      summary: '应急通道连通性测试',
      detail: {
        说明: '这是一封测试邮件，用于验证应急通道配置是否正确。',
        收件人: recipients.length ? recipients.map((item) => item.email) : '默认应急联系人',
        是否包含真实密钥: body.deliverKey === true,
      },
      triggerSource: 'manual',
      force: true,
      includeKey: body.deliverKey === true,
      ...(recipients.length > 0 ? { recipients } : {}),
    });
    audit('emergency.test', 'emergency', result.event?.id || null, {
      delivered: result.delivered,
      failed: result.failed,
      deliverKey: body.deliverKey === true,
    });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (sub === '/emergency/trigger' && method === 'POST') {
    const body = await readOptionalJson(req, bodyLimit);
    const result = await emergency.dispatch({
      kind: 'drill',
      severity: String(body.severity || 'critical'),
      summary: String(body.summary || '手动演练：网关应急告警'),
      detail: body.detail ?? {
        说明: '由管理员在看板手动触发的演练，用于验证应急链路（会真实发送邮件）。',
      },
      triggerSource: 'manual',
      includeKey: body.includeKey === undefined ? undefined : Boolean(body.includeKey),
      force: body.force === true,
    });
    audit('emergency.trigger', 'emergency', result.event?.id || null, {
      delivered: result.delivered,
      failed: result.failed,
      suppressed: result.suppressed,
      delegated: result.delegated,
    });
    sendJson(res, 201, { ok: true, ...result });
    return;
  }

  /* ------------------------------ 事件 ------------------------------ */
  if (sub === '/emergency/events' && method === 'GET') {
    const events = emergency.listEvents({
      limit: q.get('limit') ? Number(q.get('limit')) : 50,
      offset: q.get('offset') ? Number(q.get('offset')) : 0,
      status: q.get('status') || undefined,
    });
    sendJson(res, 200, { events });
    return;
  }

  const eventRoute = /^\/emergency\/events\/([^/]+)$/.exec(sub);
  if (eventRoute && method === 'GET') {
    const id = decodeURIComponent(eventRoute[1]);
    const event = emergency.store.getEmergencyEvent(id);
    if (!event) throw new GatewayError('event_not_found', `应急事件不存在: ${id}`, 404);
    sendJson(res, 200, { event, deliveries: emergency.listDeliveries(id) });
    return;
  }

  const ackRoute = /^\/emergency\/events\/([^/]+)\/ack$/.exec(sub);
  if (ackRoute && method === 'POST') {
    const id = decodeURIComponent(ackRoute[1]);
    const event = emergency.ack(id, { actor });
    audit('emergency.ack', 'emergency_event', id, { status: event.status });
    sendJson(res, 200, { ok: true, event });
    return;
  }

  /* ------------------------------ 联系人 ------------------------------ */
  if (sub === '/emergency/contacts' && method === 'GET') {
    const contacts = emergency.store.listEmergencyContacts({ limit: 2000 });
    sendJson(res, 200, {
      contacts,
      effective: emergency.recipientPreview({ key: emergency.effective().baremetal.key }),
    });
    return;
  }

  if (sub === '/emergency/contacts' && method === 'POST') {
    const body = await readJson(req, bodyLimit);
    const contact = emergency.store.upsertEmergencyContact(body);
    audit('emergency.contact.create', 'emergency_contact', contact.id, {
      email: contact.email, role: contact.role,
    });
    sendJson(res, 201, { contact, status: await emergency.status() });
    return;
  }

  const contactRoute = /^\/emergency\/contacts\/([^/]+)$/.exec(sub);
  if (contactRoute && method === 'PATCH') {
    const id = decodeURIComponent(contactRoute[1]);
    const existing = emergency.store.getEmergencyContact(id);
    if (!existing) throw new GatewayError('contact_not_found', `联系人不存在: ${id}`, 404);
    const body = await readJson(req, bodyLimit);
    // PATCH 语义：只改传了的字段；邮箱没传时沿用原值，避免"改个备注要重填邮箱"
    const contact = emergency.store.upsertEmergencyContact({ ...existing, ...body, id });
    audit('emergency.contact.update', 'emergency_contact', id, {
      email: contact.email, role: contact.role, enabled: contact.enabled,
    });
    sendJson(res, 200, { contact, status: await emergency.status() });
    return;
  }
  if (contactRoute && method === 'DELETE') {
    const id = decodeURIComponent(contactRoute[1]);
    const existing = emergency.store.getEmergencyContact(id);
    if (!existing) throw new GatewayError('contact_not_found', `联系人不存在: ${id}`, 404);
    emergency.store.deleteEmergencyContact(id);
    audit('emergency.contact.delete', 'emergency_contact', id, { email: existing.email });
    sendJson(res, 200, { ok: true, status: await emergency.status() });
    return;
  }

  /* ------------------------------ CSV 导入导出 ------------------------------ */
  if (sub === '/emergency/contacts.csv' && method === 'GET') {
    const template = q.get('template') === '1';
    const contacts = template ? [] : emergency.store.listEmergencyContacts({ limit: 5000 });
    const csv = template ? contactsTemplateCsv() : contactsToCsv(contacts);
    const filename = template
      ? 'emergency-contacts-template.csv'
      : `emergency-contacts-${new Date().toISOString().slice(0, 10)}.csv`;
    audit('emergency.contacts.export', 'emergency_contact', template ? 'template' : 'all', {
      rows: contacts.length, template,
    });
    sendText(res, 200, csv, {
      'content-type': csvHeaders(),
      'content-disposition': `attachment; filename="${filename}"`,
    });
    return;
  }

  if (sub === '/emergency/contacts/import' && method === 'POST') {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    let csv = '';
    let mode = q.get('mode') || 'merge';
    let dryRun = q.get('dry_run') === '1' || q.get('dryRun') === '1';
    if (contentType.startsWith('text/csv') || contentType.startsWith('text/plain')) {
      const buf = await readBody(req, bodyLimit);
      csv = buf.toString('utf8');
    } else {
      const body = await readJson(req, bodyLimit);
      csv = String(body.csv || '');
      if (body.mode) mode = String(body.mode);
      if (body.dryRun !== undefined) dryRun = body.dryRun === true;
    }
    if (!csv.trim()) throw new GatewayError('invalid_request', 'CSV 内容为空', 400);
    const report = importContacts({
      store: emergency.store,
      csv,
      mode: mode === 'replace' ? 'replace' : 'merge',
      dryRun,
      source: 'csv',
    });
    if (!dryRun) {
      audit('emergency.contacts.import', 'emergency_contact', mode, {
        created: report.created,
        updated: report.updated,
        removed: report.removed,
        errors: report.errors.length,
      });
    }
    sendJson(res, 200, { ok: true, report, status: await emergency.status() });
    return;
  }

  /* ------------------------------ 投递明细 ------------------------------ */
  if (sub === '/emergency/deliveries' && method === 'GET') {
    const eventId = q.get('event') || '';
    if (!eventId) throw new GatewayError('invalid_request', '缺少 event 参数', 400);
    sendJson(res, 200, { deliveries: emergency.listDeliveries(eventId) });
    return;
  }

  /* ------------------------------ 联系人 CSV 行（预览用，保留扩展） ------------------------------ */
  if (sub === '/emergency/contacts/preview' && method === 'POST') {
    const body = await readJson(req, bodyLimit);
    const contact = body && body.contact ? contactToCsvRow(body.contact) : null;
    sendJson(res, 200, { row: contact });
    return;
  }

  throw new GatewayError('not_found', `未知的应急接口: ${sub}`, 404);
}
