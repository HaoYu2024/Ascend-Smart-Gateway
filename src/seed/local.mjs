/**
 * 本地环境版（local）演示数据。
 *
 * 目标：让看板、计量、SLA 在没有任何真实业务流量时也具备可观察性。
 * 约束：
 *  * 所有演示流水带 data_source='seed'，与真实流量可区分
 *  * 不生成任何 Prompt / 回答正文
 *  * 幂等：已有业务数据时默认跳过，--force 才重建
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isoFromMs, isoNow, uuid } from '../util.mjs';
import { log } from '../log.mjs';

const TENANTS = [
  { id: 't001', name: '智慧园区运营中心', contact: 'ops@park.local' },
  { id: 't002', name: '城市商业银行·数字风控部', contact: 'risk@bank.local' },
  { id: 't003', name: '市民服务热线中心', contact: 'hotline@city.local' },
];

const USERS = [
  { id: 'u001', tenantId: 't001', name: '平台管理员', role: 'admin' },
  { id: 'u003', tenantId: 't001', name: '智能体平台服务账号', role: 'service' },
  { id: 'u005', tenantId: 't001', name: '知识库运维', role: 'member' },
  { id: 'u101', tenantId: 't002', name: '风控推理服务账号', role: 'service' },
  { id: 'u102', tenantId: 't002', name: '风控策略分析师', role: 'member' },
  { id: 'u201', tenantId: 't003', name: '热线质检服务账号', role: 'service' },
  { id: 'u202', tenantId: 't003', name: '数据标注员', role: 'member' },
];

const BUSINESSES = [
  { id: 'b007', tenantId: 't001', name: '园区智能体助手', ownerUserId: 'u003', description: '面向园区企业与访客的多轮智能体，工具调用占比较高' },
  { id: 'b003', tenantId: 't001', name: '政策知识库问答', ownerUserId: 'u005', description: 'RAG 检索增强问答，输入长、输出短' },
  { id: 'b001', tenantId: 't002', name: '交易风险判断', ownerUserId: 'u101', description: '实时交易风险等级判定，低时延、短输出' },
  { id: 'b004', tenantId: 't002', name: '反欺诈分析', ownerUserId: 'u102', description: '批量账户行为分析，允许较高时延' },
  { id: 'b009', tenantId: 't003', name: '热线智能摘要', ownerUserId: 'u201', description: '通话记录摘要与工单生成' },
  { id: 'b012', tenantId: 't003', name: '短信分类', ownerUserId: 'u202', description: '市民短信风险分类，可离线聚合处理' },
];

/** 业务画像：决定模型选择、流式比例、Token 与时延分布 */
const PROFILES = [
  {
    businessId: 'b007', weight: 0.33,
    models: [{ id: 'qwen-agent', weight: 0.8 }, { id: 'qwen-general', weight: 0.2 }],
    streamRatio: 0.92,
    input: [700, 2200], output: [120, 520], ttft: [700, 2600], tpot: [14, 42],
    cacheRatio: 0.22, failRate: 0.005,
  },
  {
    businessId: 'b001', weight: 0.24,
    models: [{ id: 'risk-s1', weight: 0.7 }, { id: 'risk-s2', weight: 0.3 }],
    streamRatio: 0.12,
    input: [220, 780], output: [3, 18], ttft: [55, 260], tpot: [8, 20],
    cacheRatio: 0.48, failRate: 0.002,
  },
  {
    businessId: 'b003', weight: 0.16,
    models: [{ id: 'qwen-general', weight: 0.62 }, { id: 'embedding', weight: 0.38 }],
    streamRatio: 0.78,
    input: [900, 3200], output: [80, 420], ttft: [600, 2100], tpot: [12, 34],
    cacheRatio: 0.36, failRate: 0.004,
  },
  {
    businessId: 'b009', weight: 0.12,
    models: [{ id: 'qwen-general', weight: 1 }],
    streamRatio: 0.55,
    input: [1200, 4200], output: [150, 600], ttft: [900, 2800], tpot: [16, 46],
    cacheRatio: 0.18, failRate: 0.006,
  },
  {
    businessId: 'b012', weight: 0.10,
    models: [{ id: 'risk-s2', weight: 1 }],
    streamRatio: 0.08,
    input: [160, 620], output: [2, 12], ttft: [35, 200], tpot: [6, 18],
    cacheRatio: 0.52, failRate: 0.003,
  },
  {
    businessId: 'b004', weight: 0.05,
    models: [{ id: 'risk-s1', weight: 1 }],
    streamRatio: 0.2,
    input: [800, 2600], output: [20, 90], ttft: [120, 480], tpot: [10, 26],
    cacheRatio: 0.41, failRate: 0.004,
  },
];

/** V0.13：演示用的服务器清单与模型→服务器归属（裸金属 / 负载均衡 / 云） */
const SERVERS = [
  { id: 'srv-910b-01', name: '裸金属 910B-01', kind: 'baremetal', host: '10.0.0.11', region: '华东-1', npuModel: 'Ascend 910B', npuCount: 8 },
  { id: 'srv-310p-01', name: '裸金属 310P-01', kind: 'baremetal', host: '10.0.0.21', region: '华东-1', npuModel: 'Ascend 310P', npuCount: 4 },
  { id: 'lb-01', name: '推理负载均衡 VIP', kind: 'vm', host: '10.0.0.100', region: '华东-1', note: '后端池 3 台 910B' },
  { id: 'cloud-gw', name: '云侧模型网关', kind: 'cloud', host: 'cloud', region: 'public', note: 'OpenCode Zen 上游' },
];

const SERVER_MAP = {
  'qwen-general': { serverId: 'srv-910b-01', mode: 'baremetal' },
  'qwen-agent': { serverId: 'srv-910b-01', mode: 'baremetal' },
  'risk-s1': { serverId: 'srv-310p-01', mode: 'baremetal' },
  'risk-s2': { serverId: 'lb-01', mode: 'loadbalancer' },
  embedding: { serverId: 'srv-310p-01', mode: 'baremetal' },
  'claude-haiku': { serverId: 'cloud-gw', mode: 'cloud' },
};
const MODEL_META = {
  'qwen-general': { actual: 'qwen3.8-max', priceIn: 0.4, priceOut: 1.2 },
  'qwen-agent': { actual: 'kimi-k3', priceIn: 0.3, priceOut: 1.0 },
  'risk-s1': { actual: 'deepseek-v4.1-flash', priceIn: 0.15, priceOut: 0.6 },
  'risk-s2': { actual: 'glm-5.3-flash', priceIn: 0.1, priceOut: 0.4 },
  embedding: { actual: 'qwen3-embedding-8b', priceIn: 0.01, priceOut: 0 },
};

/** 可复现的伪随机数（mulberry32） */
function makeRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a += 0x6d2b79f5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOUR_WEIGHTS = [
  0.15, 0.08, 0.05, 0.04, 0.04, 0.06, 0.15, 0.35,
  0.7, 1.0, 1.15, 1.1, 0.85, 0.9, 1.1, 1.15,
  1.05, 0.95, 0.8, 0.6, 0.45, 0.35, 0.28, 0.2,
];

function pickWeighted(items, rand, weightOf = (item) => item.weight) {
  const total = items.reduce((sum, item) => sum + weightOf(item), 0);
  let r = rand() * total;
  for (const item of items) {
    r -= weightOf(item);
    if (r <= 0) return item;
  }
  return items[items.length - 1];
}

function randRange([min, max], rand) {
  return min + rand() * (max - min);
}

function gauss(rand, mean, std) {
  const u = Math.max(1e-6, rand());
  const v = Math.max(1e-6, rand());
  return mean + std * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function seedLocal({ store, config, force = false }) {
  const counts = store.entityCounts();
  if (counts.tenants > 0 && !force) {
    log.info('已存在业务数据，跳过演示数据初始化', counts);
    return { skipped: true, ...counts };
  }
  if (force) {
    log.warn('强制重建演示数据：清空既有业务表');
    store.transaction(() => {
      store.db.exec('delete from request_logs');
      store.db.exec('delete from usage_hourly');
      store.db.exec('delete from usage_daily');
      store.db.exec('delete from api_keys');
      store.db.exec('delete from businesses');
      store.db.exec('delete from users');
      store.db.exec('delete from tenants');
      store.db.exec('delete from sla_policies');
    });
  }

  const createdKeys = [];

  store.transaction(() => {
    for (const server of SERVERS) store.upsertServer(server);
    // 端点归属：让模型服务明确是裸金属、负载均衡还是云，体验统计才能落到服务器维度
    for (const [modelId, attr] of Object.entries(SERVER_MAP)) {
      const model = store.getModel(modelId);
      if (!model) continue;
      for (const endpoint of model.endpoints) {
        store.upsertEndpoint({
          id: endpoint.id,
          modelId: model.id,
          baseUrl: endpoint.baseUrl,
          protocol: endpoint.protocol,
          apiKey: null,
          weight: endpoint.weight,
          metricsEndpoint: endpoint.metricsEndpoint,
          serverId: attr.serverId,
          deploymentMode: attr.mode,
          engine: endpoint.engine,
          hardware: endpoint.hardware,
          enabled: endpoint.enabled,
        });
      }
    }
    for (const tenant of TENANTS) store.upsertTenant(tenant);
    for (const user of USERS) store.upsertUser(user);
    for (const business of BUSINESSES) store.upsertBusiness(business);

    for (const business of BUSINESSES) {
      const key = store.createApiKey({
        tenantId: business.tenantId,
        userId: business.ownerUserId,
        businessId: business.id,
        label: `${business.name} · 生产密钥`,
      });
      createdKeys.push({
        tenantId: business.tenantId,
        tenantName: TENANTS.find((t) => t.id === business.tenantId)?.name,
        userId: business.ownerUserId,
        businessId: business.id,
        businessName: business.name,
        keyId: key.id,
        apiKey: key.plaintext,
      });
    }

    store.upsertSlaPolicy({
      scopeType: 'global', scopeId: '*', name: '全局默认 SLA',
      targetSuccessRate: 0.99, targetTtftP95Ms: 2500,
    });
    store.upsertSlaPolicy({
      scopeType: 'business', scopeId: 'b001', name: '交易风险判断 · 低时延',
      targetSuccessRate: 0.995, targetTtftP95Ms: 600,
    });
    store.upsertSlaPolicy({
      scopeType: 'business', scopeId: 'b012', name: '短信分类 · 批量',
      targetSuccessRate: 0.98, targetTtftP95Ms: 900,
    });
  });

  const backfill = generateHistory({ store, config });
  store.setSetting('seed.completed_at', isoNow());
  store.appendAudit({
    actor: 'system', action: 'seed.demo', targetType: 'profile', targetId: config.profile,
    detail: { keys: createdKeys.length, backfill },
  });

  writeKeyFiles({ config, keys: createdKeys });
  log.info('演示数据初始化完成', { ...backfill, keys: createdKeys.length });
  return { skipped: false, keys: createdKeys, backfill };
}

function generateHistory({ store, config }) {
  const days = config.seed.demoDays;
  const perDay = config.seed.demoVolume;
  if (days <= 0 || perDay <= 0) return { days: 0, requests: 0 };

  const rand = makeRandom(20261210);
  const now = Date.now();
  const models = new Map(store.listModels().map((m) => [m.id, m]));
  const endpoints = new Map();
  for (const model of models.values()) {
    const endpoint = model.endpoints.find((ep) => ep.enabled) || model.endpoints[0];
    if (endpoint) endpoints.set(model.id, endpoint);
  }

  const businessKeys = new Map();
  for (const key of store.listApiKeys()) {
    if (!businessKeys.has(key.businessId)) businessKeys.set(key.businessId, key);
  }

  let total = 0;
  store.transaction(() => {
    for (let d = days - 1; d >= 0; d -= 1) {
      const dayStart = new Date(now - d * 86_400_000);
      dayStart.setUTCHours(16, 0, 0, 0); // 北京时间 00:00 附近
      const volume = Math.round(perDay * (0.82 + rand() * 0.36));
      for (let i = 0; i < volume; i += 1) {
        const profile = pickWeighted(PROFILES, rand);
        const business = BUSINESSES.find((b) => b.id === profile.businessId);
        const modelChoice = pickWeighted(profile.models, rand);
        const model = models.get(modelChoice.id);
        if (!model) continue;
        const endpoint = endpoints.get(model.id);
        const key = businessKeys.get(business.id);
        if (!key) continue;

        const hour = pickHour(rand);
        const minute = Math.floor(rand() * 60);
        const second = Math.floor(rand() * 60);
        const createdAtMs = dayStart.getTime() + hour * 3_600_000 + minute * 60_000 + second * 1000;
        if (createdAtMs > now - 60_000) continue;
        const createdAt = isoFromMs(createdAtMs);

        const isEmbedding = model.id === 'embedding';
        const isStream = !isEmbedding && rand() < profile.streamRatio;
        const statusRoll = rand();
        let status = 'success';
        if (statusRoll < profile.failRate * 0.5) status = 'error';
        else if (statusRoll < profile.failRate) status = 'timeout';
        else if (statusRoll < profile.failRate + 0.006) status = 'cancelled';

        const inputTokens = Math.max(1, Math.round(gauss(rand, (profile.input[0] + profile.input[1]) / 2, (profile.input[1] - profile.input[0]) / 4)));
        const outputTokens = isEmbedding
          ? 0
          : Math.max(1, Math.round(gauss(rand, (profile.output[0] + profile.output[1]) / 2, (profile.output[1] - profile.output[0]) / 4)));
        const cachedTokens = rand() < 0.55 ? Math.round(inputTokens * profile.cacheRatio * rand()) : 0;

        const ttftBase = Math.max(8, gauss(rand, (profile.ttft[0] + profile.ttft[1]) / 2, (profile.ttft[1] - profile.ttft[0]) / 4));
        const ttftMs = status === 'timeout' ? null : Math.round(ttftBase);
        const tpot = Math.max(2, gauss(rand, (profile.tpot[0] + profile.tpot[1]) / 2, (profile.tpot[1] - profile.tpot[0]) / 4));
        const latencyMs = status === 'timeout'
          ? Math.round(30_000 + rand() * 5000)
          : Math.round((ttftMs || 0) + Math.max(1, outputTokens) * tpot + rand() * 60);

        const meta = MODEL_META[model.id] || { priceIn: 0.2, priceOut: 0.8 };
        const costUsd = status === 'success'
          ? Math.round(((inputTokens * meta.priceIn + outputTokens * meta.priceOut) / 1_000_000) * 1e6) / 1e6
          : 0;

        // V0.13：服务器归属、字间延迟、客户端上报（模拟 curl -w 的粒度）
        const attr = SERVER_MAP[model.id] || { serverId: null, mode: 'unknown' };
        const streamed = isStream && status === 'success';
        const ttfbMs = ttftMs == null ? null : Math.max(1, Math.round(ttftMs * (0.88 + rand() * 0.08)));
        const itlMean = streamed ? Math.max(1, Math.round(tpot * (0.8 + rand() * 0.5) * 100) / 100) : null;
        const itlP50 = itlMean == null ? null : Math.max(1, Math.round(itlMean * (0.7 + rand() * 0.3) * 100) / 100);
        const itlP95 = itlMean == null ? null : Math.round(itlMean * (2.5 + rand() * 2) * 100) / 100;
        const itlMax = itlMean == null ? null : Math.round(itlMean * (5 + rand() * 8) * 100) / 100;
        const chunkCount = streamed ? Math.max(2, Math.min(600, Math.round(outputTokens * (0.6 + rand() * 0.8)))) : null;
        const hasClient = rand() < 0.35;
        const clientDns = hasClient ? Math.round((1 + rand() * 6) * 100) / 100 : null;
        const clientConnect = hasClient ? Math.round((5 + rand() * 40) * 100) / 100 : null;
        const clientTtfb = hasClient ? Math.round((ttftBase * 1.05 + rand() * 80) * 100) / 100 : null;
        const clientTotal = hasClient ? Math.round((latencyMs * 1.03 + rand() * 120) * 100) / 100 : null;
        const clientSpeed = hasClient ? Math.round(20_000 + rand() * 120_000) : null;
        const attrFields = {
          serverId: attr.serverId,
          deploymentMode: attr.mode,
          ttfbMs,
          itlMeanMs: itlMean,
          itlP50Ms: itlP50,
          itlP95Ms: itlP95,
          itlMaxMs: itlMax,
          chunkCount,
          clientDnsMs: clientDns,
          clientConnectMs: clientConnect,
          clientTtfbMs: clientTtfb,
          clientTotalMs: clientTotal,
          clientSpeedBps: clientSpeed,
          timingSource: hasClient ? 'header' : null,
        };
        const usageSource = isEmbedding || status === 'success'
          ? (rand() < 0.95 ? 'observed' : 'estimated')
          : (status === 'cancelled' ? 'partial' : 'unknown');

        store.insertRequestLog({
          requestId: `seed_${uuid()}`,
          tenantId: business.tenantId,
          userId: key.userId,
          businessId: business.id,
          apiKeyId: key.id,
          modelId: model.id,
          actualModelId: model.backendModel,
          endpointId: endpoint?.id ?? null,
          serviceId: null,
          protocol: 'openai',
          upstreamProtocol: endpoint?.protocol ?? 'openai',
          stream: isStream,
          inputTokens,
          outputTokens: status === 'success' ? outputTokens : Math.round(outputTokens * 0.3),
          cachedTokens,
          reasoningTokens: model.id === 'qwen-agent' ? Math.round(outputTokens * 0.15) : null,
          usageSource,
          ttftMs,
          tpotMs: ttftMs == null ? null : Math.round(tpot * 100) / 100,
          latencyMs,
          status,
          errorCode: status === 'error' ? pickWeighted([{ v: 'upstream_error', weight: 6 }, { v: 'invalid_request', weight: 2 }, { v: 'model_overloaded', weight: 2 }], rand, (x) => x.weight).v : status === 'timeout' ? 'upstream_timeout' : status === 'cancelled' ? 'client_cancelled' : null,
          httpStatus: status === 'success' ? 200 : status === 'timeout' ? 504 : status === 'cancelled' ? 499 : 502,
          clientIp: `10.20.${Math.floor(rand() * 6)}.${10 + Math.floor(rand() * 200)}`,
          userAgent: isEmbedding ? 'rag-worker/1.2' : profile.streamRatio > 0.5 ? 'agent-runtime/2.4' : 'risk-engine/3.1',
          createdAt,
          completedAt: isoFromMs(createdAtMs + latencyMs),
          costUsd,
          dataSource: 'seed',
          ...attrFields,
        });
        store.accumulateUsage({
          requestId: `seed_${i}`,
          tenantId: business.tenantId,
          userId: key.userId,
          businessId: business.id,
          modelId: model.id,
          status,
          inputTokens,
          outputTokens: status === 'success' ? outputTokens : Math.round(outputTokens * 0.3),
          cachedTokens,
          ttftMs,
          latencyMs,
          createdAt,
          ...attrFields,
        });
        total += 1;
      }
    }
  });

  return { days, requests: total };
}

function pickHour(rand) {
  const total = HOUR_WEIGHTS.reduce((a, b) => a + b, 0);
  let r = rand() * total;
  for (let h = 0; h < HOUR_WEIGHTS.length; h += 1) {
    r -= HOUR_WEIGHTS[h];
    if (r <= 0) return h;
  }
  return 12;
}

function writeKeyFiles({ config, keys }) {
  try {
    mkdirSync(config.dataDir, { recursive: true });
    const jsonPath = path.join(config.dataDir, 'api-keys.json');
    writeFileSync(jsonPath, `${JSON.stringify(keys, null, 2)}\n`, 'utf8');
    const csv = [
      'tenant_id,tenant_name,user_id,business_id,business_name,key_id,api_key',
      ...keys.map((k) => [k.tenantId, k.tenantName, k.userId, k.businessId, k.businessName, k.keyId, k.apiKey]
        .map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')),
    ].join('\r\n');
    writeFileSync(path.join(config.dataDir, 'api-keys.csv'), `${csv}\r\n`, 'utf8');
    log.info('演示密钥已写出', { json: jsonPath, count: keys.length });
  } catch (e) {
    log.warn('写出演示密钥文件失败', { error: e.message });
  }
}

/** 空白版：不生成任何业务数据，只记录初始化状态 */
export function seedBlank({ store, config }) {
  store.setSetting('seed.completed_at', '');
  store.setSetting('onboarding.completed', 'false');
  store.appendAudit({
    actor: 'system', action: 'profile.blank', targetType: 'profile', targetId: config.profile,
    detail: '空白版初始化：未预置租户、密钥与模型',
  });
  return { skipped: false };
}
