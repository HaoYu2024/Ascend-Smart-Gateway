import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase, closeDatabase } from '../src/db.mjs';
import { Store } from '../src/repo.mjs';
import { loadConfig } from '../src/config.mjs';
import { loadEnvFiles } from '../src/env.mjs';
import { applyBootstrap } from '../src/bootstrap.mjs';

const ROOT = process.cwd();

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'smart-gate-bootstrap-'));
  loadEnvFiles({ rootDir: ROOT, profile: 'local' });
  const config = loadConfig({ rootDir: ROOT, profile: 'local' });
  config.storage.path = path.join(dir, 'gateway.db');
  config.bootstrap.mode = 'merge';
  config.bootstrap.models = [{
    id: 'qwen-general',
    backendModel: 'Qwen-27B',
    protocol: 'openai',
    engine: 'vllm-ascend',
    hardware: 'ascend-910b',
    description: '来自配置文件',
    aliases: ['qwen'],
    enabled: true,
    endpoints: [{
      id: 'ep-qwen', baseUrl: 'http://10.0.0.11:8000/v1', protocol: 'openai',
      apiKey: 'sk-x', weight: 100, enabled: true,
    }],
  }];
  config.bootstrap.services = [{
    id: 'svc', name: '服务', baseUrl: 'http://10.0.0.20:8000',
    allowPaths: ['/health'], enabled: true,
  }];
  const db = openDatabase({ file: config.storage.path });
  const store = new Store(db, config);
  return {
    config, store,
    cleanup() {
      closeDatabase(db);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('merge 引导：首次创建模型、端点与服务', () => {
  const { config, store, cleanup } = setup();
  try {
    const summary = applyBootstrap(config, store);
    assert.equal(summary.modelsCreated, 1);
    assert.equal(summary.modelsSkipped, 0);
    assert.equal(summary.endpointsCreated, 1);
    assert.equal(summary.servicesCreated, 1);
    assert.equal(store.getModel('qwen-general').enabled, true);
    assert.equal(store.getEndpoint('ep-qwen').baseUrl, 'http://10.0.0.11:8000/v1');
  } finally {
    cleanup();
  }
});

test('merge 引导：管理端停用的模型重启后仍保持停用', () => {
  const { config, store, cleanup } = setup();
  try {
    applyBootstrap(config, store);
    // 运维在管理端下线模型、修改别名与描述
    store.upsertModel({
      id: 'qwen-general', backendModel: 'Qwen-27B', protocol: 'openai',
      description: '已下线，等待替换', aliases: ['qwen-old'], enabled: false,
    });
    // 模拟重启再次执行引导
    const summary = applyBootstrap(config, store);
    assert.equal(summary.modelsCreated, 0);
    assert.equal(summary.modelsSkipped, 1);

    const model = store.getModel('qwen-general');
    assert.equal(model.enabled, false, '重启后不能被配置文件重新启用');
    assert.deepEqual(model.aliases, ['qwen-old'], '管理端修改不能被覆盖');
    assert.equal(model.description, '已下线，等待替换');
  } finally {
    cleanup();
  }
});

test('merge 引导：管理端删除的端点不会被重新创建', () => {
  const { config, store, cleanup } = setup();
  try {
    applyBootstrap(config, store);
    store.deleteEndpoint('ep-qwen');
    applyBootstrap(config, store);
    assert.equal(store.getEndpoint('ep-qwen'), null, '删除的端点不应在重启后复活');
  } finally {
    cleanup();
  }
});

test('merge 引导：只补缺失模型，已有模型保持不变', () => {
  const { config, store, cleanup } = setup();
  try {
    applyBootstrap(config, store);
    config.bootstrap.models.push({
      id: 'risk-s1', backendModel: 'Risk-S1', protocol: 'openai', enabled: true,
      endpoints: [{ id: 'ep-risk', baseUrl: 'http://10.0.0.21:8000/v1', protocol: 'openai', weight: 100, enabled: true }],
    });
    const summary = applyBootstrap(config, store);
    assert.equal(summary.modelsCreated, 1);
    assert.equal(summary.modelsSkipped, 1);
    assert.ok(store.getModel('risk-s1'));
    assert.ok(store.getModel('qwen-general'));
  } finally {
    cleanup();
  }
});

test('merge 引导：服务同样只补缺失', () => {
  const { config, store, cleanup } = setup();
  try {
    applyBootstrap(config, store);
    store.upsertService({
      id: 'svc', name: '改过名字', baseUrl: 'http://10.0.0.20:8000',
      allowPaths: ['/health', '/metrics'], enabled: false,
    });
    const summary = applyBootstrap(config, store);
    assert.equal(summary.servicesCreated, 0);
    assert.equal(summary.servicesSkipped, 1);
    const svc = store.getService('svc');
    assert.equal(svc.enabled, false);
    assert.equal(svc.name, '改过名字');
  } finally {
    cleanup();
  }
});

test('replace 模式会按配置重建（显式选择）', () => {
  const { config, store, cleanup } = setup();
  try {
    applyBootstrap(config, store);
    store.upsertModel({ id: 'qwen-general', backendModel: 'x', enabled: false });
    config.bootstrap.mode = 'replace';
    applyBootstrap(config, store);
    assert.equal(store.getModel('qwen-general').enabled, true);
  } finally {
    cleanup();
  }
});
