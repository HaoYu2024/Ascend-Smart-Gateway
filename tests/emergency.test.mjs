/**
 * 应急密钥（Break-glass）端到端测试：
 *   * 落库加密 / 解密、脱敏
 *   * CSV 模板、解析、合并/覆盖导入、dry-run
 *   * HTTP 邮件 API 投递、冷却期抑制、集群选主、无外网降级
 *   * SMTP 兜底通道（真实 TCP 交互，桩服务器）
 *   * 管理端接口：平台管理员边界、配置热更新、联系人增删改、CSV 上传下载、演练与确认
 *   * 外部看门狗的健康判定（网关 /readyz 不可用）
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadEnvFiles } from '../src/env.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { createGatewayServer } from '../src/server.mjs';
import { EmergencyService } from '../src/emergency/service.mjs';
import { isSealed, maskSecret, open as openSealed, resolveMasterKey, seal } from '../src/emergency/crypto.mjs';
import { contactsTemplateCsv, csvToContacts, importContacts, parseCsv } from '../src/emergency/contacts.mjs';
import { sendSmtp } from '../src/emergency/smtp.mjs';

const ROOT = process.cwd();
const ADMIN_TOKEN = 'emergency-admin-token';
const TENANT_TOKEN = 'emergency-tenant-token';
const MAIL_KEY = 'mail_api_key_test_123456';
const BARE_KEY = 'bm-sk-ascend-9f3a2c7d1e5b';
const RECIPIENT = 'ops@example.com';

let tmpDir;
let db;
let store;
let config;

/** 邮件 API 桩：记录请求体，返回 Resend 风格响应 */
function startMailStub() {
  const messages = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (req.method === 'POST') messages.push({ url: req.url, headers: req.headers, body: raw });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `msg_${messages.length}` }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, messages, url: `http://127.0.0.1:${server.address().port}/mail` });
    });
  });
}

/** 极简 SMTP 桩：够跑通 EHLO / AUTH / MAIL / RCPT / DATA / QUIT */
function startSmtpStub() {
  const sessions = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    let data = '';
    const rcpt = [];
    socket.write('220 smtp-stub ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const idx = buffer.indexOf('\r\n');
        if (idx < 0) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            sessions.push({ data, rcpt: rcpt.slice() });
            socket.write('250 2.0.0 OK\r\n');
          } else {
            data += `${line}\n`;
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) socket.write('250-smtp-stub\r\n250-AUTH PLAIN LOGIN\r\n250 OK\r\n');
        else if (upper.startsWith('AUTH PLAIN')) socket.write('235 2.7.0 OK\r\n');
        else if (upper.startsWith('MAIL FROM')) socket.write('250 2.1.0 OK\r\n');
        else if (upper.startsWith('RCPT TO')) {
          rcpt.push(line);
          socket.write('250 2.1.5 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, sessions, port: server.address().port });
    });
  });
}

before(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'smart-gate-emergency-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'blank' });
  config = loadConfig({ rootDir: ROOT, profile: 'blank' });
  config.storage.path = path.join(tmpDir, 'gateway.db');
  config.security.adminToken = ADMIN_TOKEN;
  config.security.tenantAdmins = [{ tenantId: 't001', token: TENANT_TOKEN, name: '租户管理者' }];
  config.bootstrap.models = [];
  config.bootstrap.services = [];
  config.server.testEndpoints = false;
  config.emergency.env = {};
  config.emergency.secret = 'emergency-test-secret-please-rotate';
  config.emergency.keyFile = path.join(tmpDir, 'emergency.key');
  config.emergency.enabled = true;
  config.emergency.policy.requireNetwork = false;
  config.emergency.policy.cooldownMinutes = 30;
  config.emergency.policy.includeKey = true;
  config.emergency.mail.url = '';
  config.emergency.mail.from = 'gateway@example.com';
  config.emergency.mail.apiKey = MAIL_KEY;
  config.emergency.mail.provider = 'custom';
  config.emergency.mail.timeoutMs = 2000;
  config.emergency.mail.retries = 0;
  config.emergency.baremetal.key = BARE_KEY;
  config.emergency.baremetal.label = '裸金属平台 API Key';

  db = openDatabase({ file: config.storage.path });
  store = new Store(db, config);
});

after(() => {
  try {
    closeDatabase(db);
  } catch {
    /* ignore */
  }
  rmSync(tmpDir, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* 加密                                                                */
/* ------------------------------------------------------------------ */

test('敏感值落库前用 AES-256-GCM 封装，可解回原值且密文不含明文', () => {
  const key = resolveMasterKey({ secret: 'unit-test-secret' }).key;
  const sealed = seal(BARE_KEY, key);
  assert.ok(isSealed(sealed), '应带 enc:v1: 前缀');
  assert.ok(!sealed.includes(BARE_KEY), '密文不应包含明文');
  assert.equal(openSealed(sealed, key), BARE_KEY);
  assert.notEqual(seal(BARE_KEY, key), sealed, '同一明文两次加密应产生不同密文（随机 IV）');
  assert.throws(() => openSealed(sealed, resolveMasterKey({ secret: 'another-secret' }).key));
});

test('主密钥文件首次自动生成且权限可用；脱敏只保留首尾', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'smart-gate-key-'));
  try {
    const first = resolveMasterKey({ dataDir: dir });
    assert.equal(first.source, 'generated');
    assert.equal(first.key.length, 32);
    const second = resolveMasterKey({ dataDir: dir });
    assert.equal(second.source, 'key-file');
    assert.ok(second.key.equals(first.key));
    assert.equal(maskSecret('abcdefghijklmnop'), 'abc…mnop');
    assert.equal(maskSecret('short'), '••••••');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* CSV / 联系人                                                         */
/* ------------------------------------------------------------------ */

test('CSV 解析支持引号、逗号与中文表头', () => {
  const rows = parseCsv('姓名,邮箱,角色,备注\r\n"张三, 运维",zhang@example.com,admin,"含,逗号"\r\n');
  assert.equal(rows.length, 2);
  assert.equal(rows[1][0], '张三, 运维');
  assert.equal(rows[1][3], '含,逗号');

  const parsed = csvToContacts('姓名,邮箱,角色\n张三,zhang@example.com,管理员\n李四,li@example.com,关键用户\n');
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.records.length, 2);
  assert.equal(parsed.records[0].role, 'admin');
  assert.equal(parsed.records[1].role, 'key_user');
});

test('CSV 校验：缺邮箱列、非法邮箱、重复邮箱都能定位到行', () => {
  const noHeader = csvToContacts('张三,zhang@example.com\n');
  assert.equal(noHeader.headerFound, false);
  assert.match(noHeader.errors[0].message, /表头/);

  const parsed = csvToContacts('email,name\nnot-an-email,坏地址\nok@example.com,正常\nok@example.com,重复\n');
  assert.equal(parsed.records.length, 1);
  const messages = parsed.errors.map((item) => `${item.line}:${item.message}`).join('|');
  assert.match(messages, /2:邮箱不合法/);
  assert.match(messages, /4:与第 3 行邮箱重复/);
});

test('模板 CSV 可直接回读；导入 merge/replace/dry-run 行为正确', () => {
  const parsedTemplate = csvToContacts(contactsTemplateCsv());
  assert.equal(parsedTemplate.errors.length, 0);
  assert.equal(parsedTemplate.records.length, 2);

  const csv = 'name,email,role,tenant_id,user_id,enabled,note\n'
    + '管理员,ops@example.com,admin,,,true,主管理员\n'
    + '关键用户,key@example.com,key_user,t001,u001,true,业务负责人\n';

  const preview = importContacts({ store, csv, mode: 'merge', dryRun: true });
  assert.equal(preview.created, 2);
  assert.equal(preview.updated, 0);
  assert.equal(store.listEmergencyContacts().length, 0, 'dry-run 不应落库');

  const applied = importContacts({ store, csv, mode: 'merge', dryRun: false });
  assert.equal(applied.created, 2);
  assert.equal(store.listEmergencyContacts().length, 2);
  assert.equal(store.getEmergencyContactByEmail('ops@example.com').role, 'admin');

  const second = importContacts({ store, csv, mode: 'merge', dryRun: false });
  assert.equal(second.created, 0);
  assert.equal(second.unchanged, 2, '内容相同应识别为未变更');

  const replaced = importContacts({
    store,
    csv: 'name,email,role\n只留一个,only@example.com,oncall\n',
    mode: 'replace',
    dryRun: false,
  });
  assert.equal(replaced.removed, 2);
  const left = store.listEmergencyContacts();
  assert.equal(left.length, 1);
  assert.equal(left[0].email, 'only@example.com');
  assert.equal(left[0].role, 'oncall');
});

test('联系人写入有护栏：邮箱必填、角色白名单、邮箱唯一', () => {
  assert.throws(() => store.upsertEmergencyContact({ name: '无邮箱' }), /邮箱不能为空|缺少/);
  assert.throws(() => store.upsertEmergencyContact({ name: 'x', email: 'bad' }), /邮箱/);
  assert.throws(() => store.upsertEmergencyContact({ name: 'x', email: 'x@example.com', role: 'root' }), /角色/);
  // 同邮箱再次写入是更新而不是新建
  const first = store.upsertEmergencyContact({ name: 'A', email: 'dup@example.com' });
  const second = store.upsertEmergencyContact({ name: 'B', email: 'DUP@example.com' });
  assert.equal(first.id, second.id);
  assert.equal(second.name, 'B');
});

/* ------------------------------------------------------------------ */
/* 服务：HTTP 投递 / 冷却 / 选主 / 离线降级                              */
/* ------------------------------------------------------------------ */

test('HTTP 邮件 API 投递：发给管理员与关键用户，正文带密钥', async () => {
  const stub = await startMailStub();
  const service = new EmergencyService({ store, config, dataDir: tmpDir });
  config.emergency.mail.url = stub.url;
  config.emergency.policy.cooldownMinutes = 0;

  // 清空历史联系人，保证收件人就是本用例设置的两个
  for (const contact of store.listEmergencyContacts({ limit: 5000 })) store.deleteEmergencyContact(contact.id);
  store.upsertEmergencyContact({ name: '平台管理员', email: RECIPIENT, role: 'admin', enabled: true });
  store.upsertEmergencyContact({ name: '关键用户', email: 'keyuser@example.com', role: 'key_user', enabled: true });

  const result = await service.dispatch({
    kind: 'incident',
    summary: 'Python 推理服务崩溃',
    detail: { reason: 'ExitCode 137' },
    triggerSource: 'test',
    force: true,
    includeKey: true,
  });

  assert.equal(result.delivered, 2);
  assert.equal(result.failed, 0);
  assert.equal(result.event.status, 'sent');
  assert.equal(stub.messages.length, 2);

  const payload = JSON.parse(stub.messages[0].body);
  assert.ok(Array.isArray(payload.to) && payload.to.length === 1);
  assert.ok(payload.subject.includes('应急密钥'));
  assert.ok(payload.text.includes(BARE_KEY), '正文应包含裸金属平台 Key');
  assert.ok(payload.text.includes('Python 推理服务崩溃'));
  assert.ok(payload.html.includes('应急告警'));
  assert.equal(stub.messages[0].headers.authorization, `Bearer ${MAIL_KEY}`);

  const deliveries = store.listEmergencyDeliveries(result.event.id);
  assert.equal(deliveries.length, 2);
  assert.ok(deliveries.every((item) => item.status === 'sent' && item.transport === 'http'));

  stub.server.close();
});

test('冷却期：同一 dedupeKey 在冷却期内被抑制，不重复发信', async () => {
  const stub = await startMailStub();
  const service = new EmergencyService({ store, config, dataDir: tmpDir });
  config.emergency.mail.url = stub.url;
  config.emergency.policy.cooldownMinutes = 30;

  const first = await service.dispatch({
    summary: '端点连续失败', dedupeKey: 'health:endpoints', triggerSource: 'test', force: true,
  });
  assert.equal(first.event.status, 'sent');
  const sentCount = stub.messages.length;

  const second = await service.dispatch({
    summary: '端点连续失败', dedupeKey: 'health:endpoints', triggerSource: 'test',
  });
  assert.equal(second.suppressed, true);
  assert.equal(second.event.status, 'suppressed');
  assert.ok(second.cooldownRemainingSeconds > 0);
  assert.equal(stub.messages.length, sentCount, '冷却期内不应再发信');

  stub.server.close();
});

test('集群选主：租约被别人持有时本节点不重复发信', async () => {
  const stub = await startMailStub();
  const service = new EmergencyService({ store, config, dataDir: tmpDir });
  config.emergency.mail.url = stub.url;
  config.emergency.policy.cooldownMinutes = 0;

  const lease = store.acquireEmergencyLease({
    name: 'emergency-dispatch',
    owner: 'peer-node',
    ttlSeconds: 120,
    networkOk: true,
  });
  assert.equal(lease.acquired, true);

  const result = await service.dispatch({
    summary: '另一节点正在发信', triggerSource: 'test', force: true,
  });
  assert.equal(result.suppressed, true);
  assert.equal(result.leader, 'peer-node');
  assert.equal(result.event.status, 'suppressed');
  assert.equal(stub.messages.length, 0);

  store.releaseEmergencyLease({ name: 'emergency-dispatch', owner: 'peer-node' });
  stub.server.close();
});

test('无外网且无联网节点：事件记为 network_unavailable 并抛出明确错误', async () => {
  const service = new EmergencyService({ store, config, dataDir: tmpDir });
  config.emergency.mail.url = 'http://127.0.0.1:1/mail';
  config.emergency.smtp.host = '';
  config.emergency.policy.cooldownMinutes = 0;

  await assert.rejects(
    () => service.dispatch({ summary: '断网演练', triggerSource: 'test', force: true }),
    (err) => {
      assert.equal(err.code, 'emergency_offline');
      assert.equal(err.status, 503);
      return true;
    },
  );
  const events = store.listEmergencyEvents({ limit: 20 });
  const offline = events.find((item) => item.summary === '断网演练');
  assert.ok(offline, '应记录一条断网事件');
  assert.equal(offline.status, 'network_unavailable');
});

test('无外网但有联网节点：事件委派给该节点投递', async () => {
  const service = new EmergencyService({ store, config, dataDir: tmpDir });
  config.emergency.mail.url = 'http://127.0.0.1:1/mail';
  config.emergency.policy.cooldownMinutes = 0;
  store.acquireEmergencyLease({
    name: 'node:peer-b',
    owner: 'peer-b',
    ttlSeconds: 120,
    networkOk: true,
  });

  const result = await service.dispatch({ summary: '委派演练', triggerSource: 'test', force: true });
  assert.equal(result.delegated, true);
  assert.equal(result.event.status, 'delegated');
  assert.equal(result.node, 'peer-b');

  store.releaseEmergencyLease({ name: 'node:peer-b', owner: 'peer-b' });
});

test('配置更新：密钥加密封存、状态脱敏、环境变量优先级', async () => {
  const service = new EmergencyService({ store, config, dataDir: tmpDir });
  const previous = {
    url: store.getSetting('emergency.mail.url', null),
    apiKey: store.getSetting('emergency.mail.api_key', null),
    baremetal: store.getSetting('emergency.baremetal.key', null),
    includeKey: store.getSetting('emergency.policy.include_key', null),
  };
  config.emergency.mail.url = 'http://127.0.0.1:1/mail';
  config.emergency.mail.apiKey = '';

  await service.updateSettings({
    'mail.url': 'https://mail.example.com/api/send',
    'mail.api_key': 'rotated-mail-key-001',
    'baremetal.key': 'rotated-baremetal-key-002',
    'policy.include_key': false,
  }, { actor: { name: 'tester' } });

  assert.ok(isSealed(store.getSetting('emergency.mail.api_key')), '邮件密钥应密文落库');
  assert.ok(isSealed(store.getSetting('emergency.baremetal.key')), '裸金属密钥应密文落库');
  assert.ok(!store.getSetting('emergency.baremetal.key').includes('rotated-baremetal-key-002'));

  const status = await service.status();
  assert.equal(status.mail.url, 'https://mail.example.com/api/send');
  assert.equal(status.mail.apiKeySet, true);
  assert.equal(status.mail.apiKeyMasked.includes('rotated'), false, '状态接口不能返回明文');
  assert.equal(status.baremetal.keySet, true);
  assert.equal(status.baremetal.keyMasked.includes('rotated'), false);
  assert.equal(status.policy.includeKey, false);

  // 环境变量覆盖数据库（运维可用 .env 快速接管）
  config.emergency.env.mailUrl = 'https://env.example.com/send';
  const overridden = service.effective();
  assert.equal(overridden.mail.url, 'https://env.example.com/send');
  assert.equal(overridden.sources['mail.url'], 'env');
  config.emergency.env.mailUrl = undefined;

  // 还原，避免影响后面的管理端用例
  store.setSetting('emergency.mail.url', previous.url);
  store.setSetting('emergency.mail.api_key', previous.apiKey);
  store.setSetting('emergency.baremetal.key', previous.baremetal);
  store.setSetting('emergency.policy.include_key', previous.includeKey);
  config.emergency.mail.url = globalThis.__emergencyMailStub?.url || '';
  config.emergency.mail.apiKey = MAIL_KEY;
});

/* ------------------------------------------------------------------ */
/* SMTP 兜底                                                            */
/* ------------------------------------------------------------------ */

test('SMTP：EHLO/AUTH/MAIL/RCPT/DATA 全流程可投递', async () => {
  const stub = await startSmtpStub();
  const result = await sendSmtp({
    host: '127.0.0.1',
    port: stub.port,
    secure: false,
    starttls: false,
    user: 'gateway',
    pass: 'smtp-pass',
    from: 'gateway@example.com',
    to: ['ops@example.com'],
    subject: '【应急密钥】SMTP 兜底测试',
    text: '这是通过 SMTP 发出的应急告警。',
    timeoutMs: 3000,
  });
  assert.equal(result.ok, true);
  assert.equal(result.transport, 'smtp');
  assert.equal(stub.sessions.length, 1);
  assert.ok(stub.sessions[0].data.includes('Content-Type: multipart/alternative'));
  assert.ok(stub.sessions[0].data.includes('Subject: =?UTF-8?B?'));
  assert.ok(stub.sessions[0].rcpt[0].includes('ops@example.com'));

  stub.server.close();
});

/* ------------------------------------------------------------------ */
/* 健康判定                                                             */
/* ------------------------------------------------------------------ */

test('健康检查：网关 /readyz 返回 503 时判定为不健康', async () => {
  const stub = http.createServer((req, res) => {
    if (req.url === '/readyz') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'not_ready' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${stub.address().port}`;

  const service = new EmergencyService({ store, config, dataDir: tmpDir });
  config.emergency.policy.probeUrl = '';
  const result = await service.healthCheck({ gatewayProbeUrl: `${base}/readyz` });
  assert.equal(result.ok, false);
  assert.ok(result.reasons.includes('gateway'));
  const gatewayCheck = result.checks.find((item) => item.id === 'gateway');
  assert.equal(gatewayCheck.ok, false);

  stub.close();
});

/* ------------------------------------------------------------------ */
/* 管理端接口                                                           */
/* ------------------------------------------------------------------ */

let server;
let port;
let emergency;

function api(pathname, { method = 'GET', body, token = ADMIN_TOKEN, headers = {} } = {}) {
  return fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers: {
      'x-admin-token': token,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

before(async () => {
  const stub = await startMailStub();
  config.emergency.mail.url = stub.url;
  config.emergency.policy.cooldownMinutes = 0;
  config.emergency.policy.requireNetwork = false;
  globalThis.__emergencyMailStub = stub;

  emergency = new EmergencyService({ store, config, dataDir: tmpDir });
  server = createGatewayServer({
    config,
    store,
    emergency,
    metering: null,
    registry: null,
    monitor: null,
    sources: null,
    version: '0.13.3',
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  config.server.publicUrl = `http://127.0.0.1:${port}`;
});

after(() => {
  server?.close();
  globalThis.__emergencyMailStub?.server.close();
});

test('管理端：未授权 401，租户管理者 403', async () => {
  const anonymous = await fetch(`http://127.0.0.1:${port}/admin/api/emergency`);
  assert.equal(anonymous.status, 401);

  const tenant = await api('/admin/api/emergency', { token: TENANT_TOKEN });
  assert.equal(tenant.status, 403);
  const body = await tenant.json();
  assert.match(body.error.message, /平台管理员|应急|仅可管理/);
});

test('管理端：状态接口不泄露明文，标记配置完整性', async () => {
  const res = await api('/admin/api/emergency');
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.enabled, true);
  assert.equal(data.mail.apiKeySet, true);
  assert.equal(data.configured.http, true);
  assert.ok(!JSON.stringify(data).includes(MAIL_KEY), '响应体不能出现邮件 API Key 明文');
  assert.ok(Array.isArray(data.contacts.items));
  assert.ok(data.cluster.nodeId);
  assert.ok(data.secrets.masterKeySource);
});

test('管理端：联系人 CRUD + CSV 下载/上传', async () => {
  const created = await api('/admin/api/emergency/contacts', {
    method: 'POST',
    body: { name: '张运维', email: 'zhang@example.com', role: 'admin', note: '值班 A' },
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  const id = createdBody.contact.id;
  assert.equal(createdBody.contact.role, 'admin');

  const patched = await api(`/admin/api/emergency/contacts/${id}`, {
    method: 'PATCH',
    body: { name: '张运维（备）', enabled: false },
  });
  assert.equal(patched.status, 200);
  const patchedBody = await patched.json();
  assert.equal(patchedBody.contact.enabled, false);
  assert.equal(patchedBody.contact.name, '张运维（备）');

  const listing = await api('/admin/api/emergency/contacts');
  const listBody = await listing.json();
  assert.ok(listBody.contacts.some((item) => item.email === 'zhang@example.com'));
  assert.ok(Array.isArray(listBody.effective));

  const template = await api('/admin/api/emergency/contacts.csv?template=1');
  assert.equal(template.status, 200);
  assert.match(template.headers.get('content-type'), /text\/csv/);
  const templateText = await template.text();
  assert.ok(templateText.includes('email'));
  assert.ok(templateText.includes('管理员') || templateText.includes('admin'));

  const exported = await api('/admin/api/emergency/contacts.csv');
  const exportedText = await exported.text();
  assert.ok(exportedText.includes('zhang@example.com'));

  const csv = 'name,email,role,tenant_id,user_id,enabled,note\n'
    + '李关键,li@example.com,key_user,t001,u001,true,业务负责人\n'
    + '王值班,wang@example.com,oncall,,,true,值班室\n';
  const preview = await api('/admin/api/emergency/contacts/import', {
    method: 'POST',
    body: { csv, mode: 'merge', dryRun: true },
  });
  assert.equal(preview.status, 200);
  const previewBody = await preview.json();
  assert.equal(previewBody.report.created, 2);
  assert.equal(previewBody.report.dryRun, true);

  const applied = await api('/admin/api/emergency/contacts/import', {
    method: 'POST',
    body: { csv, mode: 'merge', dryRun: false },
  });
  const appliedBody = await applied.json();
  assert.equal(appliedBody.report.created, 2);
  assert.ok(appliedBody.status.contacts.items.some((item) => item.email === 'li@example.com'));

  // 重复导入相同内容：应全部识别为 unchanged
  const again = await api('/admin/api/emergency/contacts/import', {
    method: 'POST',
    body: { csv, mode: 'merge', dryRun: false },
  });
  const againBody = await again.json();
  assert.equal(againBody.report.created, 0);
  assert.equal(againBody.report.unchanged, 2);

  const deleted = await api(`/admin/api/emergency/contacts/${id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
});

test('管理端：联网探测、测试邮件、演练、事件确认', async () => {
  const probe = await api('/admin/api/emergency/probe', { method: 'POST' });
  assert.equal(probe.status, 200);
  const probeBody = await probe.json();
  assert.equal(probeBody.network.online, true);
  assert.equal(probeBody.network.via, 'http');
  assert.ok(probeBody.cluster.nodeId);

  const testRes = await api('/admin/api/emergency/test', {
    method: 'POST',
    body: { to: 'sre@example.com', deliverKey: false },
  });
  assert.equal(testRes.status, 200);
  const testBody = await testRes.json();
  assert.equal(testBody.delivered, 1);
  assert.equal(testBody.event.kind, 'test');

  const stub = globalThis.__emergencyMailStub;
  const testMessage = JSON.parse(stub.messages.at(-1).body);
  assert.ok(!testMessage.text.includes(BARE_KEY), '测试邮件默认不带真实密钥');
  assert.ok(testMessage.text.includes('不包含密钥') || testMessage.text.includes('未包含密钥'));

  const drill = await api('/admin/api/emergency/trigger', {
    method: 'POST',
    body: { summary: '演练：验证应急链路', includeKey: true },
  });
  assert.equal(drill.status, 201);
  const drillBody = await drill.json();
  assert.equal(drillBody.event.kind, 'drill');
  assert.ok(drillBody.delivered >= 1);
  const drillMessage = JSON.parse(stub.messages.at(-1).body);
  assert.ok(drillMessage.text.includes(BARE_KEY), '演练邮件应包含真实密钥');

  const ack = await api(`/admin/api/emergency/events/${drillBody.event.id}/ack`, { method: 'POST' });
  assert.equal(ack.status, 200);
  const ackBody = await ack.json();
  assert.equal(ackBody.event.status, 'acked');
  assert.ok(ackBody.event.ackedAt);

  const events = await api('/admin/api/emergency/events?limit=20');
  const eventsBody = await events.json();
  assert.ok(eventsBody.events.length > 0);
  assert.ok(eventsBody.events.some((item) => item.id === drillBody.event.id));

  const detail = await api(`/admin/api/emergency/events/${drillBody.event.id}`);
  const detailBody = await detail.json();
  assert.ok(Array.isArray(detailBody.deliveries));
  assert.ok(detailBody.deliveries.length >= 1);
});

test('管理端：配置热更新会校验并即时生效', async () => {
  const res = await api('/admin/api/emergency', {
    method: 'PATCH',
    body: {
      'policy.cooldown_minutes': 15,
      'policy.include_key': true,
      'mail.subject_prefix': '【应急】',
    },
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.status.policy.cooldownMinutes, 15);

  const bad = await api('/admin/api/emergency', { method: 'PATCH', body: {} });
  assert.equal(bad.status, 400);
});

test('管理端：未知应急接口 404', async () => {
  const res = await api('/admin/api/emergency/unknown');
  assert.equal(res.status, 404);
});
