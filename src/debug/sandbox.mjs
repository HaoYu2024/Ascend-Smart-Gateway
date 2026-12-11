/**
 * 调测沙盒（Sandbox）。
 *
 * 一句话：**用真实链路、以任意身份、跑一次可观测的请求**。
 *
 * 它刻意复用业务路径的全部底层能力（模型解析 → 端点选择 → 协议转换 → 上游调用 →
 * 流式观测），但把三件事显式化：
 *   1. 身份是可选参数（租户 / 用户 / 业务），而不是只能来自 API Key；
 *   2. 结果里同时返回内容、用量、性能与"在哪一步花了多久"；
 *   3. 运行记录独立落库（debug_runs），不污染业务流水与聚合。
 *
 * 这一层与 HTTP 无关，`scripts/debug.mjs`、未来的自动化回归都可以直接 `new Sandbox(...)`。
 */
import { randomBytes } from 'node:crypto';
import { GatewayError, asGatewayError, isoNow, truncate } from '../util.mjs';
import { buildLogEntry } from '../metering.mjs';
import { coerceParams, getScenario, listScenarios, publicScenario } from './catalog.mjs';
import { DebugRun } from './run.mjs';

const MAX_STORED_CHARS = 40_000;

function capText(value, max = MAX_STORED_CHARS) {
  if (typeof value !== 'string') return value;
  return value.length <= max ? value : `${value.slice(0, max)}…（已截断，共 ${value.length} 字符）`;
}

/** 递归隐藏用户内容（Prompt / 回答 / System），保留结构字段 */
function redactContent(value, depth) {
  if (depth > 6 || value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => redactContent(item, depth + 1));
  if (typeof value !== 'object') return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if ((key === 'content' || key === 'prompt' || key === 'system') && typeof item === 'string') {
      out[`${key}Length`] = item.length;
      out[key] = null;
      continue;
    }
    out[key] = redactContent(item, depth + 1);
  }
  return out;
}

export class Sandbox {
  constructor({ store, config, registry, metering = null, version = null }) {
    this.store = store;
    this.config = config;
    this.registry = registry;
    this.metering = metering;
    this.version = version;
  }

  get enabled() {
    return Boolean(this.config.debug?.enabled);
  }

  /* ----------------------------- 目录与选项 ----------------------------- */

  /**
   * 前端一次拿全：场景声明、可模拟的身份、可见的模型/端点/服务、授权密钥、限额。
   * 平台管理员的选项是全量的；租户管理者与授权用户只看得到自己租户。
   */
  catalog(actor) {
    const scopeTenant = actor.scope === 'tenant' ? actor.tenantId : null;
    const tenants = this.store.listTenants()
      .filter((tenant) => !scopeTenant || tenant.id === scopeTenant)
      .map((tenant) => ({ id: tenant.id, name: tenant.name, status: tenant.status }));
    const users = this.store.listUsers({ tenantId: scopeTenant || undefined })
      .map((user) => ({
        id: user.id, tenantId: user.tenantId, name: user.name, role: user.role, status: user.status,
      }));
    const businesses = this.store.listBusinesses({ tenantId: scopeTenant || undefined })
      .map((business) => ({
        id: business.id, tenantId: business.tenantId, name: business.name, status: business.status,
      }));
    const services = this.store.listServices()
      .filter((service) => !service.tenantId || !scopeTenant || service.tenantId === scopeTenant)
      .map((service) => ({
        id: service.id, name: service.name, tenantId: service.tenantId, enabled: service.enabled,
        allowPaths: service.allowPaths, protocol: service.protocol,
      }));
    const modelAuth = { scope: scopeTenant ? 'project' : 'global', tenantId: scopeTenant };
    const models = this.store.listModels()
      .filter((model) => this.store.canAccessModel(modelAuth, model))
      .map((model) => ({
        id: model.id,
        backendModel: model.backendModel,
        protocol: model.protocol,
        engine: model.engine,
        hardware: model.hardware,
        tenantId: model.tenantId,
        enabled: model.enabled,
        description: model.description,
        endpoints: model.endpoints.map((endpoint) => ({
          id: endpoint.id,
          protocol: endpoint.protocol,
          baseUrl: endpoint.baseUrl,
          weight: endpoint.weight,
          health: endpoint.health,
          enabled: endpoint.enabled,
          hasApiKey: endpoint.hasApiKey,
          serverId: endpoint.serverId,
          deploymentMode: endpoint.deploymentMode,
          lastError: endpoint.lastError,
        })),
      }));
    const keys = this.store.listApiKeys({ tenantId: scopeTenant || undefined, limit: 200 })
      .map((key) => ({
        id: key.id, maskedKey: key.maskedKey, label: key.label, scope: key.scope,
        tenantId: key.tenantId, userId: key.userId, businessId: key.businessId,
        status: key.status, debugEnabled: key.debugEnabled, expiresOn: key.expiresOn,
      }));
    const scenarios = listScenarios();
    const groups = [];
    for (const scenario of scenarios) {
      if (!groups.includes(scenario.group)) groups.push(scenario.group);
    }
    const defaults = this.defaults(actor, { tenants, users, businesses, models });
    return {
      enabled: this.enabled,
      generatedAt: isoNow(),
      profile: this.config.profile,
      version: this.version,
      capabilities: {
        // 前端据此决定显隐，避免"按钮点了才发现没权限"
        canSimulateAnyTenant: actor.scope === 'platform',
        canGrantDebugKeys: actor.scope === 'platform' || this.config.debug.allowTenantAdmin,
        canRun: true,
        stream: true,
        affectEndpointHealth: this.config.debug.affectEndpointHealth !== false,
      },
      actor: {
        role: actor.role, scope: actor.scope, tenantId: actor.tenantId,
        name: actor.name, via: actor.via, keyId: actor.keyId,
      },
      groups,
      scenarios,
      options: { tenants, users, businesses, services, models, keys },
      limits: {
        maxBatchSize: this.config.debug.maxBatchSize,
        maxConcurrency: this.config.debug.maxConcurrency,
        timeoutMs: this.config.debug.timeoutMs,
        historyLimit: this.config.debug.historyLimit,
        retentionDays: this.config.debug.retentionDays,
        storeContent: this.config.debug.storeContent !== false,
      },
      defaults,
      stats: this.store.debugRunStats({ sinceDays: 7, tenantId: actor.scope === 'tenant' ? actor.tenantId : null }),
    };
  }

  defaults(actor, { tenants, users, businesses, models }) {
    const tenantId = actor.tenantId || tenants[0]?.id || null;
    const tenantUsers = users.filter((user) => user.tenantId === tenantId && user.status === 'active');
    const tenantBusinesses = businesses.filter((item) => item.tenantId === tenantId && item.status === 'active');
    const userId = actor.userId || tenantUsers[0]?.id || null;
    const businessId = actor.businessId || tenantBusinesses[0]?.id || null;
    const visible = models.filter((model) => model.enabled);
    return {
      tenantId,
      userId,
      businessId,
      modelId: visible[0]?.id || null,
      scenarioId: listScenarios()[0]?.id || null,
    };
  }

  /* ----------------------------- 身份模拟 ----------------------------- */

  /**
   * 把"用户填的身份"校验并补全成完整实体。
   * 严格模式（默认）要求租户/用户/业务真实存在且启用；
   * 非严格模式只允许平台管理员使用，用于验证"还没入库的新身份"在路由上的表现。
   */
  resolveIdentity(actor, input = {}) {
    const strict = input.strict !== false;
    let tenantId = input.tenantId ? String(input.tenantId) : null;
    if (actor.scope === 'tenant') {
      if (tenantId && tenantId !== actor.tenantId) {
        throw new GatewayError('debug_scope_denied', '当前身份只能模拟本租户', 403);
      }
      tenantId = actor.tenantId;
    }
    if (!tenantId) {
      const first = this.store.listTenants().find((tenant) => tenant.status === 'active');
      if (!first) {
        throw new GatewayError('tenant_not_found', '还没有可用的租户：请先在「租户与密钥」中创建', 404);
      }
      tenantId = first.id;
    }

    let tenant = this.store.getTenant(tenantId);
    let synthetic = false;
    if (!tenant && strict) throw new GatewayError('tenant_not_found', `租户不存在: ${tenantId}`, 404);
    if (!tenant && !strict) {
      if (actor.scope !== 'platform') throw new GatewayError('debug_scope_denied', '只有平台管理员可以模拟未登记的身份', 403);
      tenant = { id: tenantId, name: `模拟租户 ${tenantId}`, status: 'active' };
      synthetic = true;
    }
    if (tenant.status !== 'active' && strict) {
      throw new GatewayError('identity_disabled', `租户 ${tenant.id} 已停用`, 403);
    }

    const wantUserId = input.userId ? String(input.userId) : (actor.userId || null);
    let user = wantUserId ? this.store.getUser(wantUserId) : null;
    if (wantUserId && !user && strict) {
      throw new GatewayError('user_not_found', `用户不存在: ${wantUserId}`, 404);
    }
    if (!user) {
      const fallback = this.store.listUsers({ tenantId }).find((item) => item.status === 'active');
      if (!fallback && strict) {
        throw new GatewayError('user_not_found', `租户 ${tenantId} 下没有可用用户：请先创建用户`, 404);
      }
      user = fallback || (actor.scope === 'platform' && !strict
        ? { id: wantUserId || 'debug-user', tenantId, name: '模拟用户', status: 'active' }
        : null);
      if (!user) throw new GatewayError('user_not_found', `租户 ${tenantId} 下没有可用用户`, 404);
      if (!fallback) synthetic = true;
    }
    if (user.tenantId !== tenant.id) {
      throw new GatewayError('invalid_identity', `用户 ${user.id} 不属于租户 ${tenant.id}`, 400);
    }
    if (user.status !== 'active' && strict) {
      throw new GatewayError('identity_disabled', `用户 ${user.id} 已停用`, 403);
    }

    const wantBusinessId = input.businessId ? String(input.businessId) : (actor.businessId || null);
    let business = wantBusinessId ? this.store.getBusiness(wantBusinessId) : null;
    if (wantBusinessId && !business && strict) {
      throw new GatewayError('business_not_found', `业务不存在: ${wantBusinessId}`, 404);
    }
    if (!business) {
      const fallback = this.store.listBusinesses({ tenantId }).find((item) => item.status === 'active');
      if (!fallback && strict) {
        throw new GatewayError('business_not_found', `租户 ${tenantId} 下没有可用业务：请先创建业务`, 404);
      }
      business = fallback || (actor.scope === 'platform' && !strict
        ? { id: wantBusinessId || 'debug-business', tenantId, name: '模拟业务', status: 'active' }
        : null);
      if (!business) throw new GatewayError('business_not_found', `租户 ${tenantId} 下没有可用业务`, 404);
      if (!fallback) synthetic = true;
    }
    if (business.tenantId !== tenant.id) {
      throw new GatewayError('invalid_identity', `业务 ${business.id} 不属于租户 ${tenant.id}`, 400);
    }
    if (business.status !== 'active' && strict) {
      throw new GatewayError('identity_disabled', `业务 ${business.id} 已停用`, 403);
    }

    return {
      tenantId: tenant.id,
      userId: user.id,
      businessId: business.id,
      tenant,
      user,
      business,
      synthetic,
      strict,
      label: `${tenant.id} / ${user.id} / ${business.id}`,
      // 与真实请求里的 auth 形状保持一致：canAccessModel 只认 scope + tenantId
      auth: {
        keyId: actor.keyId || null,
        scope: 'project',
        tenantId: tenant.id,
        userId: user.id,
        businessId: business.id,
        tenant,
        user,
        business,
      },
    };
  }

  resolveModel(modelId, identity) {
    const requested = modelId ? String(modelId) : '';
    if (!requested) {
      const first = this.store.listModels({ enabledOnly: true })
        .find((model) => this.store.canAccessModel(identity.auth, model));
      if (!first) {
        throw new GatewayError('model_not_found', '当前身份没有可用模型：请先在「模型与服务」中注册', 404);
      }
      return first;
    }
    const model = this.registry.resolveModelOrThrow(requested);
    this.store.assertModelAccess(identity.auth, model);
    return model;
  }

  /* ----------------------------- 执行 ----------------------------- */

  /**
   * 跑一次调测。
   *
   * 参数/身份/模型层面的错误直接抛 4xx（这是调用方写错了）；
   * 场景执行失败（上游 5xx、超时、模型返回错误）返回 200 + status=error，
   * 因为"失败"本身就是调测要观察的结果，不能只剩一条错误信息。
   */
  async run({
    actor, scenarioId, params = {}, identity: identityInput = {},
    modelId = null, endpointId = null, stream = false, emit = null, signal = null,
  }) {
    const scenario = getScenario(scenarioId);
    if (!scenario) {
      throw new GatewayError('scenario_not_found', `未知调测场景: ${scenarioId || '(空)'}`, 404, {
        hint: `可用场景：${listScenarios().map((item) => item.id).join(', ')}`,
      });
    }
    const normalized = coerceParams(scenario, params);
    const identity = this.resolveIdentity(actor, identityInput);
    let model = null;
    if (scenario.requiresModel) {
      model = this.resolveModel(modelId, identity);
    } else if (modelId) {
      // 连通性类场景不依赖模型：带上 model 只用于展示，无权访问时不阻断
      try {
        model = this.resolveModel(modelId, identity);
      } catch {
        model = null;
      }
    }
    const id = `dbg_${randomBytes(6).toString('hex')}`;
    const createdAt = isoNow();
    const run = new DebugRun({
      id,
      scenario,
      params: normalized,
      identity,
      model,
      endpointId,
      actor,
      stream,
      emit,
      store: this.store,
      config: this.config,
      registry: this.registry,
      signal,
    });
    const startedMs = Date.now();
    let status = 'success';
    let errorCode = null;
    let errorMessage = null;
    let outcome = null;
    try {
      outcome = (await scenario.run(run)) || {};
      run.stage('run.done', { status });
    } catch (e) {
      const err = asGatewayError(e);
      status = 'error';
      errorCode = err.code;
      errorMessage = err.message;
      if (err.debugTrace) run.raw = err.debugTrace;
      run.stage('run.error', { code: err.code, message: truncate(err.message, 500) });
    }

    const output = this.buildOutput(run, outcome);
    const perf = this.buildPerf(run, outcome);
    const summary = outcome?.summary ?? null;
    const protocol = outcome?.protocol || (run.calls[0]?.protocol ?? null);
    const durationMs = Date.now() - startedMs;

    try {
      this.store.insertDebugRun({
        id,
        scenarioId: scenario.id,
        scenarioTitle: scenario.title,
        scenarioGroup: scenario.group,
        status,
        actor: actor.name,
        actorRole: actor.role,
        actorScope: actor.scope,
        via: actor.via,
        tenantId: identity.tenantId,
        userId: identity.userId,
        businessId: identity.businessId,
        apiKeyId: actor.keyId,
        modelId: model?.id ?? null,
        actualModelId: model?.backendModel ?? null,
        endpointId: run.endpoint?.id ?? (endpointId || null),
        serverId: run.endpoint?.serverId ?? null,
        stream,
        protocol: protocol?.client ?? null,
        upstreamProtocol: protocol?.upstream ?? null,
        params: this.config.debug.storeContent === false ? this.sanitizeParams(normalized) : normalized,
        output: this.stripForStorage(output),
        trace: run.trace,
        perf,
        errorCode,
        errorMessage: truncate(errorMessage, 2000),
        ttftMs: perf?.ttftMs ?? null,
        ttfbMs: perf?.ttfbMs ?? null,
        latencyMs: perf?.latencyMs ?? null,
        inputTokens: perf?.inputTokens ?? null,
        outputTokens: perf?.outputTokens ?? null,
        createdAt,
        finishedAt: isoNow(),
        dataSource: 'debug',
      });
    } catch (e) {
      // 历史写入失败不应该让这次调测结果丢掉：前端仍能拿到结果，只是不能回看
      run.note(`调测历史写入失败：${e.message}`);
    }

    // 默认不写业务流水；只有显式打开 debug.record_metering 才计入（用于联调计量链路本身）
    if (this.config.debug.recordMetering && this.metering && run.endpoint) {
      try {
        this.metering.record(buildLogEntry({
          requestId: id,
          auth: identity.auth,
          model,
          endpoint: run.endpoint,
          protocol: protocol?.client ?? null,
          upstreamProtocol: protocol?.upstream ?? null,
          stream,
          usage: perf
            ? {
              inputTokens: perf.inputTokens,
              outputTokens: perf.outputTokens,
              cachedTokens: perf.cachedTokens,
              usageSource: perf.usageSource,
            }
            : null,
          ttftMs: perf?.ttftMs ?? null,
          ttfbMs: perf?.ttfbMs ?? null,
          itl: perf?.itl ?? null,
          chunkCount: perf?.chunks ?? null,
          latencyMs: perf?.latencyMs ?? null,
          status,
          errorCode,
          httpStatus: status === 'success' ? 200 : 502,
          req: null,
          clientIp: null,
          dataSource: 'debug',
          storeContent: false,
          requestBody: null,
          createdAt,
        }));
      } catch (e) {
        run.note(`调测计量入队失败：${e.message}`);
      }
    }

    return {
      ok: status === 'success',
      run: {
        id,
        scenarioId: scenario.id,
        scenarioTitle: scenario.title,
        scenarioGroup: scenario.group,
        status,
        actor: {
          role: actor.role, scope: actor.scope, name: actor.name, via: actor.via, keyId: actor.keyId,
        },
        identity: {
          tenantId: identity.tenantId,
          userId: identity.userId,
          businessId: identity.businessId,
          tenantName: identity.tenant?.name ?? null,
          userName: identity.user?.name ?? null,
          businessName: identity.business?.name ?? null,
          synthetic: identity.synthetic,
        },
        model: model
          ? { id: model.id, backendModel: model.backendModel, protocol: model.protocol, engine: model.engine, hardware: model.hardware }
          : null,
        endpoint: run.endpoint
          ? { id: run.endpoint.id, protocol: run.endpoint.protocol, baseUrl: run.endpoint.baseUrl, serverId: run.endpoint.serverId, health: run.endpoint.health }
          : null,
        protocol,
        stream,
        createdAt,
        finishedAt: isoNow(),
        error: errorCode ? { code: errorCode, message: errorMessage } : null,
      },
      result: {
        output,
        summary,
        perf,
        trace: run.trace,
        raw: this.limitRaw(run.raw),
      },
      meta: {
        durationMs,
        profile: this.config.profile,
        version: this.version,
        limits: {
          timeoutMs: this.config.debug.timeoutMs,
          maxBatchSize: this.config.debug.maxBatchSize,
          maxConcurrency: this.config.debug.maxConcurrency,
          affectEndpointHealth: this.config.debug.affectEndpointHealth !== false,
        },
      },
    };
  }

  buildOutput(run, outcome) {
    const fromScenario = outcome?.output || null;
    if (fromScenario) return fromScenario;
    if (run.output) return run.output;
    return null;
  }

  buildPerf(run, outcome) {
    if (outcome?.perf) return outcome.perf;
    if (run.perf) return run.perf;
    return {
      ttfbMs: null,
      ttftMs: null,
      latencyMs: run.elapsedMs(),
      generationMs: null,
      inputTokens: null,
      outputTokens: null,
      tokensPerSecond: null,
      usageSource: 'unknown',
      stream: run.stream,
    };
  }

  /** 存储前裁剪：正文/大对象可能有几十 KB，历史表不需要逐字保存 */
  stripForStorage(output) {
    if (output === null || output === undefined) return null;
    if (this.config.debug.storeContent === false) {
      // 只隐藏"用户内容"（Prompt / 回答正文 / System），保留路由决策、候选端点、用量等结构，
      // 否则关掉正文保存后，分流预演这类场景的历史就没法回看了。
      return redactContent(output, 0);
    }
    if (typeof output !== 'object') return output;
    if (typeof output.content === 'string') {
      return { ...output, content: capText(output.content) };
    }
    return output;
  }

  /** 入参脱敏：store_content=false 时不把用户 Prompt 写进历史 */
  sanitizeParams(params) {
    const clone = { ...params };
    for (const key of ['prompt', 'system', 'messages', 'body', 'json']) {
      if (typeof clone[key] === 'string' && clone[key].length > 0) {
        clone[key] = `[已隐藏 ${clone[key].length} 字符：debug.store_content=false]`;
      } else if (clone[key] && typeof clone[key] === 'object') {
        clone[key] = '[已隐藏：debug.store_content=false]';
      }
    }
    return clone;
  }

  limitRaw(raw) {
    if (!raw) return null;
    const text = JSON.stringify(raw);
    if (!text) return null;
    if (text.length <= MAX_STORED_CHARS) return raw;
    return {
      truncated: true,
      chars: text.length,
      note: '原始报文超过 40 KB，已省略；完整报文请调小 max_tokens 或分批验证',
      request: raw.request ? {
        endpointId: raw.request.endpointId,
        url: raw.request.url,
        protocol: raw.request.protocol,
        headers: raw.request.headers,
      } : null,
      response: raw.response ? { status: raw.response.status, id: raw.response.id, model: raw.response.model } : null,
      events: raw.events ? { count: raw.events.count, samples: [] } : null,
    };
  }

  /* ----------------------------- 历史与授权 ----------------------------- */

  runScope(actor) {
    return actor.scope === 'tenant' ? actor.tenantId : null;
  }

  listRuns(actor, { scenarioId, status, limit = 20, offset = 0 } = {}) {
    const tenantId = this.runScope(actor);
    const capped = Math.min(Number(limit) || 20, this.config.debug.historyLimit || 500);
    const rows = this.store.listDebugRuns({
      scenarioId: scenarioId || undefined,
      status: status || undefined,
      tenantId,
      limit: capped,
      offset,
    });
    return {
      runs: rows.map((row) => this.publicRun(row)),
      total: this.store.countDebugRuns({ scenarioId: scenarioId || undefined, status: status || undefined, tenantId }),
    };
  }

  getRun(actor, id) {
    const row = this.store.getDebugRun(id);
    if (!row) throw new GatewayError('debug_run_not_found', `调测记录不存在: ${id}`, 404);
    if (actor.scope === 'tenant' && row.tenantId && row.tenantId !== actor.tenantId) {
      throw new GatewayError('debug_scope_denied', '该调测记录属于其他租户', 403);
    }
    return this.publicRun(row, { detail: true });
  }

  deleteRun(actor, id) {
    const row = this.store.getDebugRun(id);
    if (!row) throw new GatewayError('debug_run_not_found', `调测记录不存在: ${id}`, 404);
    if (actor.scope === 'tenant' && row.tenantId && row.tenantId !== actor.tenantId) {
      throw new GatewayError('debug_scope_denied', '该调测记录属于其他租户', 403);
    }
    this.store.deleteDebugRun(id);
    return { ok: true, id };
  }

  clearRuns(actor, { scenarioId = null } = {}) {
    if (actor.scope !== 'platform') {
      throw new GatewayError('debug_scope_denied', '只有平台管理员可以清空调测历史', 403);
    }
    const removed = this.store.clearDebugRuns({ scenarioId });
    return { ok: true, removed };
  }

  stats(actor) {
    return this.store.debugRunStats({
      sinceDays: 7,
      tenantId: this.runScope(actor),
    });
  }

  authorizedKeys(actor) {
    const tenantId = this.runScope(actor);
    const keys = this.store.listApiKeys({ tenantId: tenantId || undefined, limit: 500 })
      .filter((key) => key.status !== 'deleted')
      .map((key) => ({
        id: key.id,
        maskedKey: key.maskedKey,
        label: key.label,
        scope: key.scope,
        tenantId: key.tenantId,
        tenantName: key.tenantName,
        userId: key.userId,
        userName: key.userName,
        businessId: key.businessId,
        businessName: key.businessName,
        status: key.status,
        debugEnabled: key.debugEnabled,
        expiresOn: key.expiresOn,
        lastUsedAt: key.lastUsedAt,
      }));
    return {
      keys,
      authorized: keys.filter((key) => key.debugEnabled).length,
      canGrant: actor.scope === 'platform' || this.config.debug.allowTenantAdmin,
    };
  }

  grantKey(actor, keyId, enabled) {
    const key = this.store.getApiKey(keyId);
    if (!key) throw new GatewayError('key_not_found', `API Key 不存在: ${keyId}`, 404);
    if (actor.scope === 'tenant' && key.tenantId !== actor.tenantId) {
      throw new GatewayError('debug_scope_denied', '只能授权本租户的 API Key', 403);
    }
    if (enabled && key.status !== 'active') {
      throw new GatewayError('invalid_key_state', '只有 active 状态的密钥可以授权调测', 409);
    }
    const updated = this.store.setKeyDebug(keyId, enabled);
    return { ok: true, key: {
      id: updated.id, maskedKey: updated.maskedKey, tenantId: updated.tenantId,
      status: updated.status, debugEnabled: updated.debugEnabled,
    } };
  }

  /** 历史列表不返回大字段，抽屉里再取详情 */
  publicRun(row, { detail = false } = {}) {
    const base = {
      id: row.id,
      scenarioId: row.scenarioId,
      scenarioTitle: row.scenarioTitle,
      scenarioGroup: row.scenarioGroup,
      status: row.status,
      actor: row.actor,
      actorRole: row.actorRole,
      via: row.via,
      tenantId: row.tenantId,
      userId: row.userId,
      businessId: row.businessId,
      modelId: row.modelId,
      endpointId: row.endpointId,
      stream: row.stream,
      protocol: row.protocol,
      upstreamProtocol: row.upstreamProtocol,
      ttftMs: row.ttftMs,
      ttfbMs: row.ttfbMs,
      latencyMs: row.latencyMs,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      errorCode: row.errorCode,
      errorMessage: row.errorMessage,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
      dataSource: row.dataSource,
    };
    if (!detail) {
      return { ...base, paramsSummary: this.summarizeParams(row.params) };
    }
    return { ...base, params: row.params, output: row.output, trace: row.trace, perf: row.perf };
  }

  summarizeParams(params) {
    if (!params || typeof params !== 'object') return null;
    const parts = [];
    for (const [key, value] of Object.entries(params)) {
      if (value === null || value === undefined || value === '') continue;
      if (typeof value === 'string') {
        parts.push(`${key}=${value.length > 24 ? `${value.slice(0, 24)}…` : value}`);
      } else if (typeof value === 'boolean' || typeof value === 'number') {
        parts.push(`${key}=${value}`);
      }
      if (parts.length >= 4) break;
    }
    return parts.join(' · ');
  }
}

export { publicScenario, listScenarios, getScenario };
