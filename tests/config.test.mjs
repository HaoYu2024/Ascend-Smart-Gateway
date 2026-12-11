import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml, parseConfigText, normalizeConfig } from '../src/config.mjs';
import { expandEnv } from '../src/env.mjs';
import { createStore } from '../src/store/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('YAML 子集：嵌套映射与列表', () => {
  const doc = parseYaml(`
server:
  host: 127.0.0.1
  port: 8080
models:
  - id: qwen-general
    backend_model: Qwen-27B
    aliases: [qwen, general]
    endpoints:
      - base_url: http://10.0.0.11:8000/v1
        protocol: openai
      - base_url: http://10.0.0.12:8000/v1
        protocol: openai
  - id: risk-s1
    weight: 100
enabled: true
note: "含 # 号的字符串"
`);
  assert.equal(doc.server.host, '127.0.0.1');
  assert.equal(doc.server.port, 8080);
  assert.equal(doc.models.length, 2);
  assert.deepEqual(doc.models[0].aliases, ['qwen', 'general']);
  assert.equal(doc.models[0].endpoints.length, 2);
  assert.equal(doc.models[0].endpoints[1].base_url, 'http://10.0.0.12:8000/v1');
  assert.equal(doc.models[1].weight, 100);
  assert.equal(doc.enabled, true);
  assert.equal(doc.note, '含 # 号的字符串');
});

test('YAML 子集：注释、空值、布尔与数字', () => {
  const doc = parseYaml(`
# 顶部注释
a: 1          # 行尾注释
b: null
c: false
d:
e: "quoted: value"
`);
  assert.equal(doc.a, 1);
  assert.equal(doc.b, null);
  assert.equal(doc.c, false);
  assert.equal(doc.d, null);
  assert.equal(doc.e, 'quoted: value');
});

test('YAML 子集：制表符缩进必须报错', () => {
  assert.throws(() => parseYaml('\ta: 1\n'), /制表符/);
});

test('环境变量展开支持默认值', () => {
  const env = { FOO: 'bar' };
  assert.equal(expandEnv('${FOO}', env), 'bar');
  assert.equal(expandEnv('${MISSING:-fallback}', env), 'fallback');
  assert.equal(expandEnv('${MISSING}', env), '');
  assert.equal(expandEnv('prefix-${FOO}-suffix', env), 'prefix-bar-suffix');
});

test('配置归一：模型与端点默认值', () => {
  const config = parseConfigText(`
profile: blank
server:
  host: 0.0.0.0
  port: 9090
storage:
  path: ./tmp/test.db
bootstrap:
  models:
    - id: qwen-general
      backend_model: Qwen-27B
      protocol: openai
      endpoint: http://10.0.0.11:8000/v1
      api_key: sk-test
`, { rootDir: ROOT, profile: 'blank', file: 'inline' });

  assert.equal(config.server.port, 9090);
  assert.equal(config.profile, 'blank');
  assert.equal(config.bootstrap.models.length, 1);
  const model = config.bootstrap.models[0];
  assert.equal(model.backendModel, 'Qwen-27B');
  assert.equal(model.endpoints.length, 1);
  assert.equal(model.endpoints[0].baseUrl, 'http://10.0.0.11:8000/v1');
  assert.equal(model.endpoints[0].protocol, 'openai');
  assert.equal(model.endpoints[0].weight, 100);
  assert.equal(config.storage.storeContent, false);
  assert.equal(config.seed.enabled, false);
});

test('配置校验：缺少 base_url 时报错', () => {
  assert.throws(
    () => parseConfigText(`
profile: blank
bootstrap:
  models:
    - id: broken
      endpoints:
        - protocol: openai
`, { rootDir: ROOT, profile: 'blank', file: 'inline' }),
    /缺少 base_url/,
  );
});

test('配置校验：非法协议被拒绝', () => {
  assert.throws(
    () => parseConfigText(`
profile: blank
bootstrap:
  models:
    - id: m1
      protocol: grpc
      endpoint: http://127.0.0.1:8000
`, { rootDir: ROOT, profile: 'blank', file: 'inline' }),
    /只支持 openai/,
  );
});

test('storage.driver 由 createStore 解析：未注册的驱动在启动期报错', () => {
  // 配置层不再硬校验驱动名（客户可以先用自定义驱动名跑起来），
  // 真正的校验发生在 createStore：错误信息要能让运维知道该去看哪份文档。
  const config = parseConfigText(
    'profile: blank\nstorage:\n  driver: mysql\n',
    { rootDir: ROOT, profile: 'blank', file: 'inline' },
  );
  assert.equal(config.storage.driver, 'mysql');
  assert.throws(
    () => createStore({ driver: 'mysql', db: null, config }),
    /未注册[\s\S]*docs\/porting\.md/,
  );
});

test('内置 sqlite 驱动可通过端口构造', async () => {
  const { openDatabase, closeDatabase } = await import('../src/db.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(path.join(tmpdir(), 'sg-cfg-driver-'));
  const config = parseConfigText('profile: blank\nstorage:\n  driver: sqlite\n', {
    rootDir: ROOT, profile: 'blank', file: 'inline',
  });
  config.storage.path = path.join(dir, 'gateway.db');
  const db = openDatabase({ file: config.storage.path });
  try {
    const store = createStore({ driver: 'sqlite', db, config });
    assert.equal(typeof store.getTenant, 'function');
    assert.equal(typeof store.insertRequestLog, 'function');
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('local 配置可加载且含 6 个模型', async () => {
  const { loadEnvFiles } = await import('../src/env.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  const config = loadConfig({ rootDir: ROOT, profile: 'local' });
  assert.equal(config.profile, 'local');
  assert.equal(config.bootstrap.models.length, 6);
  assert.ok(config.bootstrap.models.every((m) => m.endpoints.length >= 1));
  assert.equal(config.server.port, 3333);
  assert.equal(config.seed.enabled, true);
});

test('normalizeConfig 保留 profile 与告警', () => {
  const config = normalizeConfig({ profile: 'local', bootstrap: { models: [] } }, { rootDir: ROOT, profile: 'local', file: 'x' });
  assert.equal(config.profile, 'local');
  assert.ok(Array.isArray(config.warnings));
});
