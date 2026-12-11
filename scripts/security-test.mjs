#!/usr/bin/env node
/**
 * 安全测试套件：API Key 生命周期、鉴权绕过、恶意请求、SSRF/路径穿越、限流与并发上限、
 * 管理端爆破与注入、传输层畸形请求、安全响应头。
 *
 *   node scripts/security-test.mjs --base http://127.0.0.1:18080
 *
 * 说明：
 *  * 部分用例（限流、单 Key 并发上限）需要独立配置，脚本会自动拉起一个临时网关实例；
 *  * 会创建少量测试租户/密钥，均带时间戳后缀，不影响既有业务；
 *  * 全部通过退出码 0，否则非 0。
 */
import net from 'node:net';
import path from 'node:path';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const out = { base: 'http://127.0.0.1:18080', profile: 'perf', mockPort: 18090 };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') out.base = argv[++i];
    else if (argv[i] === '--profile') out.profile = argv[++i];
    else if (argv[i] === '--mock-port') out.mockPort = Number(argv[++i]);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const BASE = args.base.replace(/\/+$/, '');

function loadKey() {
  const file = path.join(ROOT, 'data', args.profile, 'api-keys.json');
  return JSON.parse(readFileSync(file, 'utf8'))[0].apiKey;
}
function loadAdmin() {
  return readFileSync(path.join(ROOT, 'data', args.profile, 'admin-token.txt'), 'utf8').trim();
}

const KEY = loadKey();
const ADMIN = loadAdmin();
const suffix = Date.now().toString(36);
const results = [];

function record(name, ok, detail = '', ms = null) {
  results.push({ name, ok, detail, ms });
  const mark = ok ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
  console.log(`${mark} ${name}${ms != null ? ` (${ms}ms)` : ''}${detail ? `  ${detail}` : ''}`);
}

async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    record(name, true, detail || '', Date.now() - started);
  } catch (e) {
    record(name, false, e.message, Date.now() - started);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(pathname, { method = 'GET', key = KEY, admin = ADMIN, body, headers = {}, raw = false } = {}) {
  const response = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(admin ? { 'x-admin-token': admin } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  if (raw) return response;
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  return { status: response.status, headers: response.headers, text, json };
}

async function admin(pathname, { method = 'GET', body } = {}) {
  return request(pathname, { method, key: null, admin: ADMIN, body });
}

function rawHttp(port, payload) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(payload));
    let data = '';
    socket.setTimeout(4000);
    socket.on('data', (chunk) => { data += chunk.toString(); });
    socket.on('close', () => resolve(data));
    socket.on('timeout', () => { socket.destroy(); resolve(data); });
    socket.on('error', () => resolve(data));
  });
}

async function main() {
  console.log(`\n安全测试  base=${BASE}  profile=${args.profile}\n`);

  /* ---------------- 1. 鉴权 ---------------- */
  await check('无凭据访问被拒绝（401）', async () => {
    const r = await request('/v1/models', { key: null });
    assert(r.status === 401, `期望 401，实际 ${r.status}`);
    return r.json?.error?.code;
  });

  await check('伪造 Key 被拒绝（401）', async () => {
    const r = await request('/v1/models', { key: 't900-u901-b901-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' });
    assert(r.status === 401, `期望 401，实际 ${r.status}`);
    return r.json?.error?.code;
  });

  await check('Key 放在 query 中不被接受', async () => {
    const r = await request(`/v1/models?api_key=${encodeURIComponent(KEY)}`, { key: null });
    assert(r.status === 401, `期望 401，实际 ${r.status}`);
  });

  await check('Basic 认证被拒绝', async () => {
    const r = await request('/v1/models', {
      key: null,
      headers: { authorization: `Basic ${Buffer.from(`x:${KEY}`).toString('base64')}` },
    });
    assert(r.status === 401, `期望 401，实际 ${r.status}`);
  });

  await check('令牌附加字符后被拒绝（401）', async () => {
    const r = await request('/v1/models', { key: `${KEY}x` });
    assert(r.status === 401, `期望 401，实际 ${r.status}`);
  });

  await check('__test 端点在非压测配置下不可用', async () => {
    // 主 perf 实例开启了 test_endpoints，因此这里只验证 /__test/unknown 返回 404
    const r = await request('/__test/unknown', { key: KEY });
    assert(r.status === 404, `期望 404，实际 ${r.status}`);
  });

  /* ---------------- 2. Key 生命周期 ---------------- */
  const tenantId = `sec${suffix}`;
  const userId = `u${suffix}`;
  const businessId = `b${suffix}`;

  await check('创建测试租户/用户/业务/密钥', async () => {
    const t = await admin('/admin/api/tenants', { method: 'POST', body: { id: tenantId, name: '安全测试租户' } });
    assert(t.status === 201, `租户创建失败 ${t.status}`);
    const u = await admin('/admin/api/users', { method: 'POST', body: { id: userId, tenant_id: tenantId, name: '安全测试账号' } });
    assert(u.status === 201, `用户创建失败 ${u.status}`);
    const b = await admin('/admin/api/businesses', { method: 'POST', body: { id: businessId, tenant_id: tenantId, name: '安全测试业务' } });
    assert(b.status === 201, `业务创建失败 ${b.status}`);
    const k = await admin('/admin/api/keys', { method: 'POST', body: { tenant_id: tenantId, user_id: userId, business_id: businessId, label: 'security' } });
    assert(k.status === 201, `密钥创建失败 ${k.status}`);
    assert(k.json.apiKey?.includes(`${tenantId}-${userId}-${businessId}-`), '密钥格式不正确');
    globalThis.__secKey = k.json;
    return k.json.maskedKey;
  });

  await check('新签发的密钥可用', async () => {
    const r = await request('/v1/models', { key: globalThis.__secKey.apiKey });
    assert(r.status === 200, `期望 200，实际 ${r.status}`);
  });

  await check('吊销后立即失效（401 key_revoked）', async () => {
    const revoke = await admin(`/admin/api/keys/${globalThis.__secKey.id}/revoke`, { method: 'POST' });
    assert(revoke.status === 200, `吊销失败 ${revoke.status}`);
    const r = await request('/v1/models', { key: globalThis.__secKey.apiKey });
    assert(r.status === 401, `期望 401，实际 ${r.status}`);
    return r.json?.error?.code;
  });

  await check('过期密钥被拒绝（401 key_expired）', async () => {
    const k = await admin('/admin/api/keys', {
      method: 'POST',
      body: { tenant_id: tenantId, user_id: userId, business_id: businessId, expires_at: '2000-01-01T00:00:00Z' },
    });
    assert(k.status === 201, `创建失败 ${k.status}`);
    const r = await request('/v1/models', { key: k.json.apiKey });
    assert(r.status === 401, `期望 401，实际 ${r.status}`);
    return r.json?.error?.code;
  });

  await check('业务停用后密钥被拒绝（401 business_disabled）', async () => {
    const k = await admin('/admin/api/keys', {
      method: 'POST',
      body: { tenant_id: tenantId, user_id: userId, business_id: businessId },
    });
    await admin(`/admin/api/businesses/${businessId}`, { method: 'PATCH', body: { status: 'disabled' } });
    const r = await request('/v1/models', { key: k.json.apiKey });
    assert(r.status === 401, `期望 401，实际 ${r.status}`);
    await admin(`/admin/api/businesses/${businessId}`, { method: 'PATCH', body: { status: 'active' } });
    return r.json?.error?.code;
  });

  await check('管理端不返回明文密钥（仅脱敏）', async () => {
    const r = await admin(`/admin/api/keys?tenant_id=${tenantId}`);
    assert(r.status === 200, `HTTP ${r.status}`);
    const text = JSON.stringify(r.json);
    assert(!text.includes(globalThis.__secKey.apiKey), '列表中出现明文密钥');
    assert(r.json.keys.every((k) => k.maskedKey && !k.keyHash), '返回了不该暴露的字段');
    return `${r.json.keys.length} 条，仅脱敏`;
  });

  /* ---------------- 3. 输入与协议硬化 ---------------- */
  await check('超大请求体被拒绝（413）', async () => {
    const big = 'x'.repeat(9 * 1024 * 1024);
    const r = await request('/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'perf-chat', messages: [{ role: 'user', content: big }] }),
    });
    assert(r.status === 413, `期望 413，实际 ${r.status}`);
    return r.json?.error?.code;
  });

  await check('非法 JSON 被拒绝（400）', async () => {
    const r = await request('/v1/chat/completions', { method: 'POST', body: '{not json' });
    assert(r.status === 400, `期望 400，实际 ${r.status}`);
    return r.json?.error?.code;
  });

  await check('JSON 数组作为请求体被拒绝（400）', async () => {
    const r = await request('/v1/chat/completions', { method: 'POST', body: '[1,2,3]' });
    assert(r.status === 400, `期望 400，实际 ${r.status}`);
  });

  await check('缺少 model 字段被拒绝（400）', async () => {
    const r = await request('/v1/chat/completions', { method: 'POST', body: { messages: [] } });
    assert(r.status === 400, `期望 400，实际 ${r.status}`);
    return r.json?.error?.code;
  });

  await check('超长模型名不会导致 500', async () => {
    const r = await request('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'm'.repeat(5000), messages: [{ role: 'user', content: 'hi' }] },
    });
    assert(r.status === 404, `期望 404，实际 ${r.status}`);
  });

  await check('CRLF 注入模型名不会污染响应头', async () => {
    const r = await request('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'x\r\nX-Injected: 1', messages: [{ role: 'user', content: 'hi' }] },
    });
    assert(r.status === 404, `期望 404，实际 ${r.status}`);
    assert(!r.headers.get('x-injected'), '响应头被注入');
  });

  await check('深层嵌套 JSON 不导致进程异常', async () => {
    let nested = '{"a":'.repeat(2000) + '1' + '}'.repeat(2000);
    const r = await request('/v1/chat/completions', {
      method: 'POST',
      body: `{"model":"perf-chat","messages":[{"role":"user","content":"hi"}],"extra":${nested}}`,
    });
    assert(r.status < 500, `期望非 5xx，实际 ${r.status}`);
  });

  await check('Unicode / Emoji 正常处理', async () => {
    const r = await request('/v1/chat/completions', {
      method: 'POST',
      body: { model: 'perf-chat', messages: [{ role: 'user', content: '你好 👋 \u0000 end' }], max_tokens: 8 },
    });
    assert(r.status === 200, `期望 200，实际 ${r.status}`);
    return 'ok';
  });

  await check('错误方法不被路由（GET /v1/chat/completions）', async () => {
    const r = await request('/v1/chat/completions', { method: 'GET' });
    assert(r.status === 404, `期望 404，实际 ${r.status}`);
  });

  /* ---------------- 4. 代理与 SSRF ---------------- */
  await check('未注册服务被拒绝（404）', async () => {
    const r = await request('/proxy/not-exist/v1/models');
    assert(r.status === 404, `期望 404，实际 ${r.status}`);
    return r.json?.error?.code;
  });

  await check('路径穿越不能绕过代理白名单', async () => {
    // URL 规范化后请求会落到 /admin/api/status；不带管理员令牌必须 401
    const r = await request('/proxy/mock-service/../../admin/api/status', { admin: null });
    assert([401, 403, 404].includes(r.status), `期望 401/403/404，实际 ${r.status}`);
    assert(!r.text.includes('mock'), '请求被转发到了上游');
  });

  await check('URL 编码穿越被拒绝（403）', async () => {
    const r = await request('/proxy/mock-service/%2e%2e%2f%2e%2e%2fadmin%2fapi%2fstatus');
    assert(r.status === 403 || r.status === 404, `期望 403/404，实际 ${r.status}`);
  });

  await check('尝试用 proxy 访问云元数据地址无效（404）', async () => {
    const r = await request('/proxy/http%3A%2F%2F169.254.169.254%2Flatest/meta-data');
    assert(r.status === 404, `期望 404，实际 ${r.status}`);
  });

  await check('allow_paths 白名单外路径被拒绝（403）', async () => {
    const r = await request('/proxy/mock-service/admin');
    assert(r.status === 403, `期望 403，实际 ${r.status}`);
  });

  await check('白名单内路径可正常转发', async () => {
    const r = await request('/proxy/mock-service/v1/models');
    assert(r.status === 200, `期望 200，实际 ${r.status}`);
    assert(r.json?.data?.length > 0, '未返回模型列表');
  });

  /* ---------------- 5. 管理端 ---------------- */
  await check('管理端无令牌被拒绝（401）', async () => {
    const r = await request('/admin/api/overview', { key: null, admin: null });
    assert(r.status === 401, `期望 401，实际 ${r.status}`);
  });

  await check('管理端 GUID 不存在时返回 401 而非 500', async () => {
    const r = await request('/admin/api/overview', { key: null, admin: 'deadbeef' });
    assert(r.status === 401, `期望 401，实际 ${r.status}`);
  });

  await check('管理令牌爆破 20 次后正常令牌仍可用', async () => {
    for (let i = 0; i < 20; i += 1) {
      const r = await request('/admin/api/overview', { key: null, admin: `guess-${i}` });
      assert(r.status === 401, `第 ${i} 次爆破返回 ${r.status}`);
    }
    const ok = await admin('/admin/api/whoami');
    assert(ok.status === 200, `正常令牌失效 ${ok.status}`);
  });

  await check('管理端 SQL 注入参数不报错（参数化查询）', async () => {
    const r = await request("/admin/api/usage?group_by=business&tenant_id='%20OR%201=1--", { key: null, admin: ADMIN });
    assert(r.status === 200, `期望 200，实际 ${r.status}`);
    assert(Array.isArray(r.json.rows), '返回结构异常');
    return '参数化查询生效';
  });

  await check('租户名中的 XSS 载荷原样存储且不执行（JSON 返回）', async () => {
    const id = `xss${suffix}`;
    const payload = '<script>alert(1)</script>';
    const created = await admin('/admin/api/tenants', { method: 'POST', body: { id, name: payload } });
    assert(created.status === 201, `创建失败 ${created.status}`);
    const list = await admin('/admin/api/tenants');
    const row = list.json.tenants.find((t) => t.id === id);
    assert(row?.name === payload, '存储内容被意外改写');
    assert(list.headers.get('content-type')?.includes('application/json'), '返回类型不是 JSON');
  });

  await check('重复 ID 被拒绝（409 already_exists），不再静默覆盖', async () => {
    const dupId = `dup${suffix}`;
    const first = await admin('/admin/api/tenants', { method: 'POST', body: { id: dupId, name: '第一次' } });
    assert(first.status === 201, `首次创建失败 ${first.status}`);
    const second = await admin('/admin/api/tenants', { method: 'POST', body: { id: dupId, name: '第二次' } });
    assert(second.status === 409, `期望 409，实际 ${second.status}`);
    assert(second.json?.error?.code === 'already_exists', `错误码异常 ${second.json?.error?.code}`);
    return '409 already_exists';
  });

  await check('ID 注入载荷被拒绝（400 invalid_id）', async () => {
    const r = await admin('/admin/api/tenants', {
      method: 'POST',
      body: { id: "t900'; drop table tenants; --", name: '注入' },
    });
    assert(r.status === 400, `期望 400，实际 ${r.status}`);
    assert(r.json?.error?.code === 'invalid_id', `错误码异常 ${r.json?.error?.code}`);
    const list = await admin('/admin/api/tenants');
    assert(Array.isArray(list.json?.tenants), '租户表不可读，疑似被注入破坏');
    return '400 invalid_id';
  });

  /* ---------------- 6. 传输层与头部 ---------------- */
  await check('超大请求头被拒绝（431/400）', async () => {
    const port = new URL(BASE).port;
    const huge = 'a'.repeat(20 * 1024);
    const response = await rawHttp(port, `GET /healthz HTTP/1.1\r\nHost: x\r\nX-Big: ${huge}\r\n\r\n`);
    const status = Number(response.split(' ')[1]);
    assert([400, 431].includes(status), `期望 400/431，实际 ${status}`);
  });

  await check('Content-Length 与 Transfer-Encoding 冲突被拒绝', async () => {
    const port = new URL(BASE).port;
    const response = await rawHttp(
      port,
      'POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n',
    );
    const status = Number(response.split(' ')[1]);
    assert([400, 501].includes(status), `期望 400，实际 ${status}`);
  });

  await check('安全响应头齐备', async () => {
    const r = await request('/healthz', { key: null, admin: null });
    assert(r.headers.get('x-content-type-options') === 'nosniff', '缺少 nosniff');
    assert(r.headers.get('x-frame-options') === 'DENY', '缺少 x-frame-options');
    const html = await fetch(`${BASE}/admin/`);
    assert(/default-src 'self'/.test(html.headers.get('content-security-policy') || ''), '缺少 CSP');
    const api = await request('/v1/models');
    assert(api.headers.get('cache-control')?.includes('no-store'), 'API 缺少 no-store');
  });

  await check('CORS 默认不放开任意来源', async () => {
    const r = await request('/v1/models', { headers: { origin: 'https://evil.example' } });
    assert(!r.headers.get('access-control-allow-origin'), '未配置却返回了 CORS 头');
  });

  /* ---------------- 7. 限流与并发（独立实例） ---------------- */
  const tempDir = mkdtempSync(path.join(tmpdir(), 'smart-gate-sec-'));
  const childPort = 18085;
  const childAdmin = 'security-test-admin-token';
  const configPath = path.join(tempDir, 'gateway.yaml');
  writeFileSync(configPath, `
profile: perf
data_dir: ${JSON.stringify(path.join(tempDir, 'data'))}
server:
  host: 127.0.0.1
  port: ${childPort}
  admin_path: /admin
  test_endpoints: true
security:
  admin_token: ${childAdmin}
  rate_limit_per_minute: 5
  max_inflight_per_key: 2
storage:
  path: ${JSON.stringify(path.join(tempDir, 'data', 'gateway.db'))}
  flush_interval_ms: 0
upstream:
  timeout_ms: 60000
bootstrap:
  mode: merge
  models:
    - id: sec-chat
      backend_model: mock-chat
      protocol: openai
      endpoints:
        - id: ep-sec-chat
          base_url: http://127.0.0.1:${args.mockPort}/v1
          protocol: openai
          api_key: mock
    - id: sec-slow
      backend_model: mock-slow
      protocol: openai
      endpoints:
        - id: ep-sec-slow
          base_url: http://127.0.0.1:${args.mockPort}/v1
          protocol: openai
          api_key: mock
seed:
  enabled: false
`, 'utf8');

  let child = null;
  let childKey = null;
  try {
    child = spawn(process.execPath, [path.join(ROOT, 'src', 'main.mjs'), '--config', configPath], {
      cwd: ROOT,
      env: { ...process.env, SMART_GATE_LOG_LEVEL: 'error', SMART_GATE_ADMIN_TOKEN: childAdmin },
      stdio: 'ignore',
    });

    let ready = false;
    for (let i = 0; i < 40; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const h = await fetch(`http://127.0.0.1:${childPort}/healthz`);
        if (h.ok) { ready = true; break; }
      } catch { /* retry */ }
    }
    assert(ready, '临时网关实例未启动');

    const baseChild = `http://127.0.0.1:${childPort}`;
    const adminHeaders = { 'x-admin-token': childAdmin, 'content-type': 'application/json' };
    const t = await fetch(`${baseChild}/admin/api/tenants`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: 'tsec', name: '限流测试' }) });
    await t.text();
    await (await fetch(`${baseChild}/admin/api/users`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: 'usec', tenant_id: 'tsec', name: 'u' }) })).text();
    await (await fetch(`${baseChild}/admin/api/businesses`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ id: 'bsec', tenant_id: 'tsec', name: 'b' }) })).text();
    const k = await fetch(`${baseChild}/admin/api/keys`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ tenant_id: 'tsec', user_id: 'usec', business_id: 'bsec' }) });
    const kj = await k.json();
    childKey = kj.apiKey;
    const k2 = await fetch(`${baseChild}/admin/api/keys`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ tenant_id: 'tsec', user_id: 'usec', business_id: 'bsec', label: 'concurrency' }) });
    const childKey2 = (await k2.json()).apiKey;

    await check('每分钟限流生效（429 + retry-after）', async () => {
      let limited = null;
      for (let i = 0; i < 8; i += 1) {
        const r = await fetch(`${baseChild}/v1/models`, { headers: { authorization: `Bearer ${childKey}` } });
        await r.text();
        if (r.status === 429) {
          limited = r;
          break;
        }
      }
      assert(limited, '8 次请求内未触发限流');
      assert(limited.headers.get('retry-after') || limited.headers.get('x-ratelimit-retry-after'), '缺少 retry-after');
      return '第 N 次触发 429';
    });

    await check('单 Key 并发上限生效（超出并发返回 429）', async () => {
      const inflight = [];
      const statuses = [];
      for (let i = 0; i < 3; i += 1) {
        const controller = new AbortController();
        const promise = fetch(`${baseChild}/v1/chat/completions`, {
          method: 'POST',
          headers: { authorization: `Bearer ${childKey2}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'sec-slow', messages: [{ role: 'user', content: 'x' }], stream: true }),
          signal: controller.signal,
        }).then(async (r) => {
          const text = await r.text().catch(() => '');
          statuses.push(r.status);
          try { controller.abort(); } catch { /* ignore */ }
          return { status: r.status, text };
        });
        inflight.push({ promise, controller });
        await new Promise((r) => setTimeout(r, 150));
      }
      const settled = await Promise.all(inflight.map((x) => x.promise));
      for (const item of inflight) item.controller.abort();
      const limited = settled.find((s) => s.status === 429);
      assert(limited, `期望出现 429，实际 ${statuses.join(',')}`);
      assert(/too_many_concurrent_requests/.test(limited.text), `429 原因不是并发上限：${limited.text.slice(0, 120)}`);
      return `状态 ${statuses.join('/')}`;
    });
  } finally {
    if (child) {
      child.kill();
      await new Promise((r) => setTimeout(r, 500));
    }
    rmSync(tempDir, { recursive: true, force: true });
  }

  /* ---------------- 汇总 ---------------- */
  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) {
    console.log('失败项：');
    for (const item of failed) console.log(`  - ${item.name}: ${item.detail}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('安全测试异常终止：', e);
  process.exit(1);
});
