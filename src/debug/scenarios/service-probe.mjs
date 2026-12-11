/**
 * 场景：受控服务连通性。
 *
 * 网关除了模型，还托管"受控 HTTP 转发"（/proxy/{service}/{path}）。
 * 这类服务出问题时，先要区分三件事：服务注册对不对、路径在不在白名单、对端回什么。
 * 本场景把三段拆开验证：白名单判定 → 真实 GET → 状态码 / 延迟 / 响应体摘要。
 */
import { performance } from 'node:perf_hooks';

function matchPath(pattern, targetPath) {
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) return targetPath.startsWith(pattern.slice(0, -1));
  return pattern === targetPath;
}

export default {
  id: 'service-probe',
  group: '连通性',
  title: '服务转发探测',
  description: '验证受控 HTTP 服务的注册地址、路径白名单与真实响应，定位 /proxy 转发问题。',
  icon: 'link',
  resultKind: 'probe',
  supportsStream: false,
  requiresModel: false,
  params: [
    { name: 'serviceId', label: '指定服务（留空=全部）', type: 'service', default: '' },
    {
      name: 'path', label: '探测路径', type: 'text', full: true, default: '',
      placeholder: '留空则用该服务白名单里的第一条；例如 /models',
    },
    { name: 'timeoutMs', label: '超时（毫秒）', type: 'number', default: 10000, min: 500, max: 120000, step: 500 },
  ],
  notes: [
    '请求头与 /proxy 转发一致（Bearer 上游密钥），因此探测成功等价于转发链路可用。',
    '路径不在白名单时只做判定、不发起请求——这是 /proxy 真实会返回 403 的情况。',
  ],
  async run(ctx) {
    const p = ctx.params;
    const services = ctx.store.listServices()
      .filter((service) => !p.serviceId || service.id === p.serviceId);
    if (services.length === 0) {
      throw new Error(`没有可探测的服务${p.serviceId ? `：${p.serviceId}` : ''}`);
    }
    const probes = [];
    for (const service of services) {
      const probedPath = p.path || service.allowPaths[0] || '';
      const normalized = probedPath.startsWith('/') || probedPath === '' ? probedPath : `/${probedPath}`;
      const allowed = service.allowPaths.some((pattern) => matchPath(pattern, normalized));
      ctx.stage('service.check', { serviceId: service.id, path: normalized || '/', allowed });
      if (!service.enabled) {
        probes.push({
          serviceId: service.id, name: service.name, baseUrl: service.baseUrl, path: normalized,
          allowed, enabled: false, ok: false, status: 0, latencyMs: null, error: '服务已停用',
        });
        continue;
      }
      try {
        ctx.store.assertServiceAccess(ctx.identity.auth, service);
      } catch (e) {
        probes.push({
          serviceId: service.id, name: service.name, baseUrl: service.baseUrl, path: normalized,
          allowed, enabled: true, ok: false, status: 0, latencyMs: null, error: e.message,
        });
        continue;
      }
      if (!allowed && normalized !== '') {
        probes.push({
          serviceId: service.id, name: service.name, baseUrl: service.baseUrl, path: normalized,
          allowed: false, enabled: true, ok: false, status: 403, latencyMs: null,
          error: '路径不在白名单内：真实 /proxy 请求会返回 403',
        });
        continue;
      }
      const apiKey = ctx.store.serviceApiKey(service.id);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Number(p.timeoutMs) || 10000);
      const startedAt = performance.now();
      try {
        const response = await fetch(`${service.baseUrl}${normalized}`, {
          method: 'GET',
          headers: {
            'user-agent': ctx.config.upstream?.userAgent || 'ascend-smart-gateway/debug',
            accept: 'application/json',
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
          },
          signal: controller.signal,
        });
        const text = await response.text();
        probes.push({
          serviceId: service.id,
          name: service.name,
          baseUrl: service.baseUrl,
          path: normalized,
          allowed,
          enabled: true,
          ok: response.ok,
          status: response.status,
          latencyMs: Math.round((performance.now() - startedAt) * 10) / 10,
          bytes: Buffer.byteLength(text),
          preview: text.slice(0, 400),
          error: response.ok ? null : `HTTP ${response.status}`,
        });
      } catch (e) {
        probes.push({
          serviceId: service.id,
          name: service.name,
          baseUrl: service.baseUrl,
          path: normalized,
          allowed,
          enabled: true,
          ok: false,
          status: 0,
          latencyMs: Math.round((performance.now() - startedAt) * 10) / 10,
          error: e?.name === 'AbortError' ? `探测超时（${p.timeoutMs}ms）` : (e.message || '连接失败'),
        });
      } finally {
        clearTimeout(timer);
      }
    }
    const reachable = probes.filter((probe) => probe.ok).length;
    return {
      output: {
        content: null,
        probes,
        aggregate: {
          services: probes.length,
          reachable,
          unreachable: probes.length - reachable,
          avgLatencyMs: probes.filter((probe) => probe.ok).length
            ? Math.round((probes.filter((probe) => probe.ok).reduce((sum, probe) => sum + probe.latencyMs, 0)
              / probes.filter((probe) => probe.ok).length) * 10) / 10
            : null,
        },
      },
      perf: {
        ttfbMs: null,
        ttftMs: null,
        latencyMs: ctx.elapsedMs(),
        generationMs: null,
        inputTokens: null,
        outputTokens: null,
        tokensPerSecond: null,
        usageSource: 'not_applicable',
        stream: false,
      },
      summary: { services: probes.length, reachable },
    };
  },
};
