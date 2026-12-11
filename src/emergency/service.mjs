/**
 * 应急密钥（Break-glass）主服务。
 *
 * 职责边界：
 *   * 解析"到底用哪套配置"（.env > 数据库 settings > 配置文件默认值）；
 *   * 判断本机能不能出网、集群里哪台机器负责发信（租约选主）；
 *   * 把事件、投递结果、确认动作写进数据库（审计可追溯）；
 *   * 周期性自检：业务不可用时自动触发（进程内看门狗）；
 *   * 对外暴露给管理端 API 的状态与操作。
 *
 * 设计原则：
 *   1. 发信这件事必须"可离线降级"：HTTP 邮件 API 不通就试 SMTP；
 *   2. 绝不重复轰炸：同一 dedupeKey 在冷却期内只发一次（除非显式演练）；
 *   3. 集群里只让一台机器发：租约 + 数据库唯一约束，避免 4 个节点发 4 封；
 *   4. 无外网的节点不假装成功：事件落库为 delegated，由能出网的节点认领投递。
 */
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { GatewayError, isoFromMs, isoNow } from '../util.mjs';
import { log } from '../log.mjs';
import { isSealed, maskSecret, open as openSealed, resolveMasterKey, seal } from './crypto.mjs';
import { probeNetwork } from './network.mjs';
import { deliverMail } from './mailer.mjs';

const LEASE_NAME = 'emergency-dispatch';
const NODE_LEASE_PREFIX = 'node:';

const TIME_FMT = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit',
  hour12: false,
});

function toBool(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  if (['1', 'true', 'yes', 'on', '启用', '是'].includes(text)) return true;
  if (['0', 'false', 'no', 'off', '停用', '否'].includes(text)) return false;
  return fallback;
}

function asInt(value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function fingerprint(value) {
  return createHash('sha256').update(String(value || '')).digest('hex').slice(0, 12);
}

/** 有限并发 map：发信不能把 200 个联系人的请求同时打出去 */
async function mapLimit(items, limit, worker) {
  const list = Array.from(items);
  const size = Math.max(1, Math.min(limit, list.length || 1));
  const out = new Array(list.length);
  let cursor = 0;
  const runners = Array.from({ length: size }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= list.length) return;
      out[index] = await worker(list[index], index);
    }
  });
  await Promise.all(runners);
  return out;
}

export class EmergencyService {
  constructor({
    store,
    config,
    dataDir,
    logger = log,
    fetchImpl = fetch,
    now = () => Date.now(),
    hostnameValue = hostname(),
  } = {}) {
    this.store = store;
    this.config = config;
    this.emergencyConfig = config?.emergency || {};
    this.dataDir = dataDir || config?.dataDir || '.';
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.nodeId = String(this.emergencyConfig.cluster?.nodeId || hostnameValue || 'node').slice(0, 96);
    this.masterKeyCache = null;
    this.networkCache = null;
    this.watch = {
      timer: null,
      lastCheckAt: null,
      lastResult: null,
      consecutiveFailures: 0,
      lastIncidentAt: null,
      lastRecoveryAt: null,
      running: false,
    };
  }

  /* ------------------------------ 密钥与配置 ------------------------------ */

  masterKey({ create = true } = {}) {
    if (this.masterKeyCache && this.masterKeyCache.key) return this.masterKeyCache;
    const resolved = resolveMasterKey({
      secret: this.emergencyConfig.secret,
      dataDir: this.dataDir,
      keyFile: this.emergencyConfig.keyFile,
      create,
    });
    if (resolved.key) this.masterKeyCache = resolved;
    return resolved;
  }

  /** 状态展示用：只读探测主密钥，不自动生成文件 */
  masterKeyInfo() {
    return this.masterKey({ create: false });
  }

  /** DB 里存的是 enc:v1:…；明文（老数据/手工插入）原样返回 */
  decrypt(value, label = 'secret') {
    if (!isSealed(value)) return value || '';
    try {
      return openSealed(value, this.masterKey().key);
    } catch (e) {
      this.logger.warn('应急密文解密失败：主密钥可能已更换，需重新录入', { field: label, error: e.message });
      return '';
    }
  }

  sealSecret(value) {
    return value ? seal(String(value), this.masterKey().key) : '';
  }

  /**
   * 三层取值：环境变量 > 数据库设置 > 配置文件默认值。
   * 返回来源，前端据此提示"该项由 .env 提供，页面不可改"。
   */
  readSetting(dbKey, envValue, fallback) {
    if (envValue !== undefined && envValue !== null && String(envValue).trim() !== '') {
      return { value: String(envValue).trim(), source: 'env' };
    }
    const dbValue = this.store.getSetting(dbKey, null);
    if (dbValue !== null && dbValue !== undefined && String(dbValue).trim() !== '') {
      return { value: String(dbValue), source: 'db' };
    }
    return { value: fallback, source: 'default' };
  }

  /** 当前生效配置（含每个字段的来源） */
  effective() {
    const cfg = this.emergencyConfig;
    const env = cfg.env || {};
    const sources = {};
    const pick = (name, dbKey, envValue, fallback) => {
      const item = this.readSetting(dbKey, envValue, fallback);
      sources[name] = item.source;
      return item.value;
    };

    const enabledRaw = pick('enabled', 'emergency.enabled', env.enabled, cfg.enabled ? '1' : '0');
    const mailUrl = pick('mail.url', 'emergency.mail.url', env.mailUrl, cfg.mail.url);
    const mailProvider = pick('mail.provider', 'emergency.mail.provider', env.mailProvider, cfg.mail.provider);
    const mailFrom = pick('mail.from', 'emergency.mail.from', env.mailFrom, cfg.mail.from);
    const mailFromName = pick('mail.from_name', 'emergency.mail.from_name', undefined, cfg.mail.fromName);
    const mailAuthHeader = pick('mail.auth_header', 'emergency.mail.auth_header', env.mailAuthHeader, cfg.mail.authHeader);
    const mailAuthScheme = pick('mail.auth_scheme', 'emergency.mail.auth_scheme', undefined, cfg.mail.authScheme);
    const mailApiKey = this.decrypt(pick('mail.api_key', 'emergency.mail.api_key', env.mailApiKey, cfg.mail.apiKey), 'mail.api_key');
    const mailTimeout = pick('mail.timeout_ms', 'emergency.mail.timeout_ms', undefined, String(cfg.mail.timeoutMs));
    const mailRetries = pick('mail.retries', 'emergency.mail.retries', undefined, String(cfg.mail.retries));
    const mailTemplate = pick('mail.template', 'emergency.mail.template', undefined, cfg.mail.template);

    const smtpHost = pick('smtp.host', 'emergency.smtp.host', env.smtpHost, cfg.smtp.host);
    const smtpPort = pick('smtp.port', 'emergency.smtp.port', env.smtpPort, String(cfg.smtp.port));
    const smtpSecure = pick('smtp.secure', 'emergency.smtp.secure', undefined, cfg.smtp.secure ? '1' : '0');
    const smtpStarttls = pick('smtp.starttls', 'emergency.smtp.starttls', undefined, cfg.smtp.starttls ? '1' : '0');
    const smtpUser = pick('smtp.user', 'emergency.smtp.user', env.smtpUser, cfg.smtp.user);
    const smtpPass = this.decrypt(pick('smtp.pass', 'emergency.smtp.pass', env.smtpPass, cfg.smtp.pass), 'smtp.pass');
    const smtpFrom = pick('smtp.from', 'emergency.smtp.from', env.smtpFrom, cfg.smtp.from);

    const baremetalKey = this.decrypt(
      pick('baremetal.key', 'emergency.baremetal.key', env.baremetalKey, cfg.baremetal.key),
      'baremetal.key',
    );
    const baremetalLabel = pick('baremetal.label', 'emergency.baremetal.label', undefined, cfg.baremetal.label);

    const policy = {
      cooldownMinutes: asInt(pick('policy.cooldown_minutes', 'emergency.policy.cooldown_minutes', undefined, String(cfg.policy.cooldownMinutes)), cfg.policy.cooldownMinutes, 0, 10_080),
      requireNetwork: toBool(pick('policy.require_network', 'emergency.policy.require_network', undefined, cfg.policy.requireNetwork ? '1' : '0'), true),
      includeKey: toBool(pick('policy.include_key', 'emergency.policy.include_key', undefined, cfg.policy.includeKey ? '1' : '0'), true),
      heartbeatMs: cfg.policy.heartbeatMs,
      unhealthyFailures: asInt(pick('policy.unhealthy_failures', 'emergency.policy.unhealthy_failures', undefined, String(cfg.policy.unhealthyFailures)), cfg.policy.unhealthyFailures, 1, 50),
      errorRateThreshold: Math.min(1, Math.max(0, Number(pick('policy.error_rate_threshold', 'emergency.policy.error_rate_threshold', undefined, String(cfg.policy.errorRateThreshold))) || 0.5)),
      minSamples: asInt(pick('policy.min_samples', 'emergency.policy.min_samples', undefined, String(cfg.policy.minSamples)), cfg.policy.minSamples, 1, 1_000_000),
      notifyRecovery: toBool(pick('policy.notify_recovery', 'emergency.policy.notify_recovery', undefined, cfg.policy.notifyRecovery ? '1' : '0'), true),
      probeUrl: pick('policy.probe_url', 'emergency.policy.probe_url', undefined, cfg.policy.probeUrl),
      probeTimeoutMs: cfg.policy.probeTimeoutMs,
      maxRecipients: cfg.policy.maxRecipients,
      keyRoles: cfg.policy.keyRoles,
    };

    const mail = {
      url: String(mailUrl || ''),
      provider: String(mailProvider || 'custom'),
      from: String(mailFrom || ''),
      fromName: String(mailFromName || ''),
      authHeader: String(mailAuthHeader || 'Authorization'),
      authScheme: String(mailAuthScheme ?? 'Bearer'),
      apiKey: String(mailApiKey || ''),
      timeoutMs: asInt(mailTimeout, cfg.mail.timeoutMs, 500, 120_000),
      retries: asInt(mailRetries, cfg.mail.retries, 0, 4),
      retryBaseMs: cfg.mail.retryBaseMs,
      template: String(mailTemplate || ''),
      headers: cfg.mail.headers,
    };
    const smtp = {
      host: String(smtpHost || ''),
      port: asInt(smtpPort, cfg.smtp.port, 1, 65_535),
      secure: toBool(smtpSecure, cfg.smtp.secure),
      starttls: toBool(smtpStarttls, cfg.smtp.starttls),
      user: String(smtpUser || ''),
      pass: String(smtpPass || ''),
      from: String(smtpFrom || ''),
      timeoutMs: cfg.smtp.timeoutMs,
      rejectUnauthorized: cfg.smtp.rejectUnauthorized,
      ehloName: cfg.smtp.ehloName,
    };
    const transports = [];
    if (mail.url) transports.push('http');
    if (smtp.host) transports.push('smtp');

    return {
      enabled: toBool(enabledRaw, false),
      sources,
      mail,
      smtp,
      baremetal: { label: String(baremetalLabel || '裸金属平台 API Key'), key: String(baremetalKey || '') },
      policy,
      transports,
      adminEmails: Array.isArray(cfg.adminEmails) ? cfg.adminEmails : [],
      cluster: cfg.cluster,
    };
  }

  /* ------------------------------ 网络 / 集群 ------------------------------ */

  async probe({ timeoutMs } = {}) {
    const eff = this.effective();
    const result = await probeNetwork({
      mailUrl: eff.mail.url,
      smtpHost: eff.smtp.host,
      smtpPort: eff.smtp.port,
      timeoutMs: timeoutMs || Math.min(eff.mail.timeoutMs, 6000),
      fetchImpl: this.fetchImpl,
    });
    this.networkCache = { at: this.now(), value: result };
    return result;
  }

  async networkStatus({ force = false, maxAgeMs = 30_000 } = {}) {
    if (!force && this.networkCache && this.now() - this.networkCache.at < maxAgeMs) {
      return this.networkCache.value;
    }
    return this.probe();
  }

  /** 把本机心跳写进租约表：集群视图靠它判断"还有哪台机器能上网" */
  publishHeartbeat(network) {
    try {
      this.store.acquireEmergencyLease({
        name: `${NODE_LEASE_PREFIX}${this.nodeId}`,
        owner: this.nodeId,
        ttlSeconds: this.emergencyConfig.cluster?.peerFreshSeconds || 90,
        networkOk: Boolean(network?.online),
        now: this.now(),
      });
    } catch (e) {
      this.logger.warn('写入节点心跳失败', { error: e.message });
    }
  }

  clusterState() {
    const now = this.now();
    const freshIso = isoFromMs(now);
    const leases = this.store.listEmergencyLeases();
    const leaderLease = leases.find((item) => item.name === LEASE_NAME) || null;
    const leader = leaderLease && leaderLease.expiresAt > freshIso ? leaderLease : null;
    const nodes = leases
      .filter((item) => item.name.startsWith(NODE_LEASE_PREFIX) && item.expiresAt > freshIso)
      .map((item) => ({
        nodeId: item.owner,
        networkOk: item.networkOk,
        expiresAt: item.expiresAt,
        updatedAt: item.updatedAt,
      }));
    const onlinePeers = nodes.filter((item) => item.networkOk && item.nodeId !== this.nodeId);
    return {
      clusterId: this.emergencyConfig.cluster?.id || 'default',
      nodeId: this.nodeId,
      leader: leader ? { nodeId: leader.owner, expiresAt: leader.expiresAt, epoch: leader.epoch } : null,
      nodes,
      onlinePeers,
      peerOnline: onlinePeers.length > 0,
      anyOnline: nodes.some((item) => item.networkOk),
    };
  }

  /**
   * 保存应急配置前的门禁：本机不能出网、集群里也没人能出网时拒绝保存。
   * 这是需求里"必须联网，或集群中至少一台能联网才能配置"的落点。
   */
  async assertCanConfigure() {
    const eff = this.effective();
    const network = await this.networkStatus({ force: true });
    this.publishHeartbeat(network);
    if (network.online || !eff.policy.requireNetwork) {
      return { network, allowed: true, peer: null, skipped: !network.online };
    }
    const cluster = this.clusterState();
    if (cluster.peerOnline) {
      return { network, allowed: true, peer: cluster.onlinePeers[0] };
    }
    throw new GatewayError(
      'emergency_offline',
      '本机无法访问邮件通道，且集群中没有其它可联网节点：暂时无法保存应急配置。请先打通网络，或把 policy.require_network 设为 false 跳过该检查',
      409,
      { network },
    );
  }

  /* ------------------------------ 收件人 ------------------------------ */

  recipients() {
    const eff = this.effective();
    const map = new Map();
    const add = (email, entry) => {
      const key = String(email || '').trim().toLowerCase();
      if (!key || !key.includes('@')) return;
      if (map.has(key)) {
        const current = map.get(key);
        // 同一邮箱出现多次时保留角色更高的那条（管理员优先）
        const rank = { admin: 3, oncall: 2, key_user: 1 };
        if ((rank[entry.role] || 0) > (rank[current.role] || 0)) map.set(key, entry);
        return;
      }
      map.set(key, entry);
    };

    for (const contact of this.store.listEmergencyContacts({ enabled: true, limit: 1000 })) {
      add(contact.email, {
        email: contact.email,
        name: contact.name,
        role: contact.role,
        contactId: contact.id,
        source: contact.source || 'contact',
      });
    }
    for (const email of eff.adminEmails) {
      add(email, { email, name: '平台管理员', role: 'admin', contactId: null, source: 'config' });
    }
    // 数据库里的平台管理员（role=admin 且有邮箱）默认也纳入告警对象
    if (toBool(this.store.getSetting('emergency.policy.include_admin_users', '1'), true)) {
      for (const user of this.store.listUsers()) {
        if (user.role !== 'admin' || !user.email || user.status === 'disabled') continue;
        add(user.email, {
          email: user.email,
          name: user.name || user.id,
          role: 'admin',
          contactId: null,
          source: 'user',
          userId: user.id,
          tenantId: user.tenantId,
        });
      }
    }
    return [...map.values()].slice(0, eff.policy.maxRecipients);
  }

  recipientPreview({ key }) {
    const roles = new Set(this.effective().policy.keyRoles);
    return this.recipients().map((item) => ({
      ...item,
      getsKey: Boolean(key) && roles.has(item.role),
    }));
  }

  /* ------------------------------ 消息 ------------------------------ */

  buildMessage({ event, recipient, includeKey, apiKey, baremetalLabel }) {
    const time = TIME_FMT.format(new Date(event.startedAt || isoNow())).replace(/\//g, '-');
    const keyBlockText = includeKey && apiKey
      ? [
        `${baremetalLabel || '裸金属平台 API Key'}（请妥善保管，勿转发）：`,
        '',
        apiKey,
        '',
        '该密钥仅在应急预案下使用：业务恢复后请立即在裸金属平台轮换本密钥，并在网关设置页更新。',
      ].join('\n')
      : (includeKey
        ? '（未包含密钥：系统尚未录入裸金属平台 API Key，请到「设置 → 应急密钥」补齐）'
        : '（本次告警按策略不包含密钥，请持管理员令牌登录网关查看。）');
    const detailText = event.detail
      ? (typeof event.detail === 'string' ? event.detail : JSON.stringify(event.detail, null, 2))
      : '';
    const adminUrl = this.config?.server?.publicUrl
      ? `${this.config.server.publicUrl}${this.config.server.adminPath || '/admin'}/#/settings`
      : '';

    const lines = [
      '昇腾智能网关 · 应急告警（Break-glass）',
      '================================================================',
      `事件编号 : ${event.id}`,
      `触发时间 : ${time}（Asia/Shanghai）`,
      `告警级别 : ${event.severity || 'critical'}`,
      `触发来源 : ${event.triggerSource || 'manual'}`,
      `节点     : ${this.nodeId} / 集群 ${this.emergencyConfig.cluster?.id || 'default'}`,
      `摘要     : ${event.summary || '（无摘要）'}`,
      detailText ? `详情     : ${detailText}` : null,
      '',
      '--------------------- 应急密钥 ---------------------',
      keyBlockText,
      '',
      '--------------------- 处理指引 ---------------------',
      '1. 应急告警表示网关或其后端（例如 Python 推理服务）已经不可用，属于"业务中断"场景；',
      '2. 使用上面的裸金属平台 API Key 在平台侧恢复/接管资源，或按应急预案切换；',
      '3. 网关恢复后，请到「设置 → 应急密钥」对本次事件点「确认」，并轮换已外发的密钥；',
      '4. 本邮件由网关的应急通道自动发出，不需要登录网关即可阅读。',
      adminUrl ? `\n管理入口 : ${adminUrl}` : null,
      '',
      `收件人   : ${recipient?.email || ''}（${recipient?.role || 'contact'}）`,
      '本邮件为系统自动发送，请勿直接回复。',
      '================================================================',
    ].filter((line) => line !== null);

    const text = lines.join('\n');
    const esc = (value) => String(value ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;line-height:1.65;color:#111">
  <h2 style="color:#b42318;margin:0 0 8px">昇腾智能网关 · 应急告警</h2>
  <p style="color:#555;margin:0 0 16px">Break-glass 自动通知，请按应急预案处理。</p>
  <table style="border-collapse:collapse;font-size:13px">
    <tr><td style="padding:3px 12px 3px 0;color:#666">事件编号</td><td style="font-family:monospace">${esc(event.id)}</td></tr>
    <tr><td style="padding:3px 12px 3px 0;color:#666">触发时间</td><td>${esc(time)}（Asia/Shanghai）</td></tr>
    <tr><td style="padding:3px 12px 3px 0;color:#666">告警级别</td><td>${esc(event.severity)}</td></tr>
    <tr><td style="padding:3px 12px 3px 0;color:#666">触发来源</td><td>${esc(event.triggerSource)}</td></tr>
    <tr><td style="padding:3px 12px 3px 0;color:#666">节点 / 集群</td><td>${esc(this.nodeId)} / ${esc(this.emergencyConfig.cluster?.id || 'default')}</td></tr>
    <tr><td style="padding:3px 12px 3px 0;color:#666">摘要</td><td>${esc(event.summary || '（无摘要）')}</td></tr>
  </table>
  ${detailText ? `<pre style="background:#f6f8fa;padding:10px;border-radius:6px;font-size:12px;white-space:pre-wrap">${esc(detailText)}</pre>` : ''}
  <h3 style="margin:18px 0 6px">应急密钥</h3>
  <pre style="background:#fff4f2;border:1px solid #ffd6d0;padding:12px;border-radius:6px;font-size:13px;white-space:pre-wrap">${esc(keyBlockText)}</pre>
  <h3 style="margin:18px 0 6px">处理指引</h3>
  <ol style="font-size:13px;color:#333">
    <li>应急告警表示网关或其 Python 后端已经不可用，属于业务中断场景；</li>
    <li>使用上面的裸金属平台 API Key 在平台侧恢复/接管资源，或按应急预案切换；</li>
    <li>网关恢复后到「设置 → 应急密钥」确认本次事件，并轮换已外发的密钥；</li>
    <li>本邮件由应急通道自动发出，无需登录网关即可阅读。</li>
  </ol>
  ${adminUrl ? `<p style="font-size:12px;color:#666">管理入口：<a href="${esc(adminUrl)}">${esc(adminUrl)}</a></p>` : ''}
  <p style="font-size:12px;color:#888;margin-top:18px">收件人：${esc(recipient?.email || '')}（${esc(recipient?.role || 'contact')}）<br/>本邮件为系统自动发送，请勿直接回复。</p>
</div>`;

    const subjectPrefix = this.store.getSetting('emergency.mail.subject_prefix', '【应急密钥】') || '【应急密钥】';
    const subject = `${subjectPrefix}${event.summary || '网关应急告警'}`.slice(0, 180);

    return { subject, text, html, to: [recipient.email], eventId: event.id, severity: event.severity };
  }

  /* ------------------------------ 投递 ------------------------------ */

  async deliverEvent(event, { eff, targets, includeKey }) {
    const key = includeKey ? eff.baremetal.key : '';
    let delivered = 0;
    let failed = 0;
    const transports = new Set();

    await mapLimit(targets, 3, async (target) => {
      const message = this.buildMessage({
        event,
        recipient: target,
        includeKey,
        apiKey: key,
        baremetalLabel: eff.baremetal.label,
      });
      const result = await deliverMail({
        mail: eff.mail,
        smtp: eff.smtp,
        message,
        fetchImpl: this.fetchImpl,
      });
      transports.add(result.transport);
      try {
        this.store.insertEmergencyDelivery({
          eventId: event.id,
          contactId: target.contactId || null,
          recipient: target.email,
          role: target.role || null,
          transport: result.transport,
          status: result.ok ? 'sent' : 'failed',
          attempts: result.attempts,
          httpStatus: result.httpStatus ?? null,
          providerId: result.providerId ?? null,
          error: result.ok ? null : result.error,
        });
      } catch (e) {
        this.logger.warn('应急投递明细写入失败', { error: e.message, event: event.id });
      }
      if (result.ok) delivered += 1;
      else {
        failed += 1;
        this.logger.warn('应急邮件投递失败', {
          event: event.id, recipient: target.email, transport: result.transport, error: result.error,
        });
      }
    });

    const status = delivered > 0 && failed === 0 ? 'sent' : delivered > 0 ? 'partial' : 'failed';
    const updated = this.store.updateEmergencyEvent(event.id, {
      status,
      delivered,
      failed,
      recipients: targets.length,
      transport: [...transports].join('+') || null,
      finishedAt: isoNow(),
    });
    this.logger.info('应急告警投递完成', {
      event: event.id, status, delivered, failed, recipients: targets.length, transports: [...transports],
    });
    return { event: updated, delivered, failed, recipients: targets.length, suppressed: false, delegated: false };
  }

  /**
   * 触发一次应急投递。
   *
   * @param {object} options
   * @param {string} [options.kind] incident | gateway_down | drill | test | recovery
   * @param {string} [options.severity]
   * @param {string} [options.summary]
   * @param {object|string} [options.detail]
   * @param {string} [options.triggerSource] manual | watchdog | cli
   * @param {boolean} [options.force] 跳过"已启用"与冷却期检查（演练/测试）
   * @param {string} [options.dedupeKey]
   * @param {boolean} [options.includeKey]
   * @param {Array} [options.recipients] 覆盖收件人（测试用）
   */
  async dispatch({
    kind = 'incident',
    severity = 'critical',
    summary = '网关应急告警',
    detail = null,
    triggerSource = 'manual',
    force = false,
    dedupeKey = null,
    includeKey,
    recipients,
  } = {}) {
    const eff = this.effective();
    if (!eff.enabled && !force) {
      throw new GatewayError('emergency_disabled', '应急通道未启用：请先在「设置 → 应急密钥」启用并验证连通性', 409);
    }
    if (eff.transports.length === 0) {
      throw new GatewayError('emergency_not_configured', '应急通道未配置邮件通道：请填写 HTTP 邮件 API 或 SMTP', 409);
    }

    const targets = Array.isArray(recipients) && recipients.length > 0 ? recipients : this.recipients();
    if (targets.length === 0) {
      throw new GatewayError('emergency_no_recipient', '没有可用的应急联系人：请先添加平台管理员或策略指定的关键用户', 409);
    }

    const includeKeyFlag = includeKey === undefined ? eff.policy.includeKey : Boolean(includeKey);
    const now = this.now();

    // 冷却期：同一个故障在 30 分钟内只提醒一次，避免把收件箱打爆。
    // 只把"确实有过送达尝试/其他节点已接手"的事件算作已提醒：
    // network_unavailable / failed 不参与冷却，否则网络一恢复反而会被自己压住。
    if (!force && dedupeKey && eff.policy.cooldownMinutes > 0) {
      const sinceIso = isoFromMs(now - eff.policy.cooldownMinutes * 60_000);
      const recent = this.store.findRecentEmergencyEvent({
        dedupeKey,
        sinceIso,
        statuses: ['sending', 'sent', 'partial', 'delegated', 'suppressed', 'acked'],
      });
      if (recent) {
        const event = this.store.createEmergencyEvent({
          kind,
          severity,
          status: 'suppressed',
          triggerSource,
          dedupeKey,
          summary,
          detail,
          recipients: targets.length,
          owner: this.nodeId,
          extra: { suppressedBy: recent.id, cooldownMinutes: eff.policy.cooldownMinutes },
        });
        return {
          suppressed: true,
          delegated: false,
          event,
          cooldownRemainingSeconds: Math.max(
            0,
            eff.policy.cooldownMinutes * 60 - Math.round((now - Date.parse(recent.startedAt)) / 1000),
          ),
        };
      }
    }

    const network = await this.networkStatus({ force: true });
    this.publishHeartbeat(network);

    // 没有外网：交给集群里能出网的节点，而不是假装成功
    if (!network.online) {
      const cluster = this.clusterState();
      const peer = cluster.onlinePeers[0] || null;
      if (!peer) {
        const event = this.store.createEmergencyEvent({
          kind,
          severity,
          status: 'network_unavailable',
          triggerSource,
          dedupeKey,
          summary,
          detail,
          recipients: targets.length,
          owner: this.nodeId,
          extra: { includeKey: includeKeyFlag, network: network.error, transports: eff.transports },
        });
        throw new GatewayError(
          'emergency_offline',
          `本机无法访问邮件通道，且集群内没有可联网节点；事件已记录（${event.id}）但未投递`,
          503,
          { eventId: event.id },
        );
      }
      const event = this.store.createEmergencyEvent({
        kind,
        severity,
        status: 'delegated',
        triggerSource,
        dedupeKey,
        summary,
        detail,
        recipients: targets.length,
        owner: peer.nodeId,
        extra: { includeKey: includeKeyFlag, network: network.error, transports: eff.transports },
      });
      return { suppressed: false, delegated: true, event, node: peer.nodeId };
    }

    // 选主：同一时刻只让一台机器发信
    const lease = this.store.acquireEmergencyLease({
      name: LEASE_NAME,
      owner: this.nodeId,
      ttlSeconds: eff.cluster.leaseSeconds,
      networkOk: true,
      now,
    });
    if (!lease.acquired) {
      const event = this.store.createEmergencyEvent({
        kind,
        severity,
        status: 'suppressed',
        triggerSource,
        dedupeKey,
        summary,
        detail,
        recipients: targets.length,
        owner: lease.lease?.owner || null,
        extra: { reason: 'leader-busy', leader: lease.lease?.owner || null },
      });
      return { suppressed: true, delegated: false, event, leader: lease.lease?.owner || null };
    }

    try {
      const event = this.store.createEmergencyEvent({
        kind,
        severity,
        status: 'sending',
        triggerSource,
        dedupeKey,
        summary,
        detail,
        recipients: targets.length,
        owner: this.nodeId,
        extra: { includeKey: includeKeyFlag, transports: eff.transports },
      });
      return await this.deliverEvent(event, { eff, targets, includeKey: includeKeyFlag });
    } finally {
      try {
        this.store.releaseEmergencyLease({ name: LEASE_NAME, owner: this.nodeId });
      } catch {
        /* ignore */
      }
    }
  }

  /** 认领并投递别的节点留下的 delegated / pending 事件 */
  async processPending({ limit = 5 } = {}) {
    const eff = this.effective();
    if (!eff.enabled) return { processed: 0, skipped: 'disabled' };
    const network = await this.networkStatus({ force: true });
    this.publishHeartbeat(network);
    if (!network.online) return { processed: 0, offline: true };

    const pending = this.store.pendingEmergencyEvents({ limit });
    let processed = 0;
    for (const event of pending) {
      if (!this.store.claimEmergencyEvent(event.id, this.nodeId)) continue;
      const targets = this.recipients();
      const includeKey = event.extra?.includeKey !== false;
      try {
        await this.deliverEvent(event, { eff, targets, includeKey });
        processed += 1;
      } catch (e) {
        this.logger.warn('认领事件投递失败', { event: event.id, error: e.message });
        this.store.updateEmergencyEvent(event.id, { status: 'failed', finishedAt: isoNow(), detail: { ...(event.detail || {}), error: e.message } });
      }
    }
    return { processed, pending: pending.length };
  }

  /* ------------------------------ 健康自检 ------------------------------ */

  async healthCheck({ gatewayProbeUrl } = {}) {
    const eff = this.effective();
    const checks = [];
    const now = this.now();

    let dbOk = true;
    try {
      this.store.entityCounts();
    } catch (e) {
      dbOk = false;
      checks.push({ id: 'db', label: '数据库读写', ok: false, detail: e.message });
    }
    if (dbOk) checks.push({ id: 'db', label: '数据库读写', ok: true, detail: 'ok' });

    const stats = this.store.emergencyHealthStats({
      from: isoFromMs(now - 5 * 60_000),
      to: isoFromMs(now + 1000),
    });
    const rate = stats.requests > 0 ? stats.failures / stats.requests : 0;
    const trafficOk = stats.requests < eff.policy.minSamples || rate < eff.policy.errorRateThreshold;
    checks.push({
      id: 'traffic',
      label: '近 5 分钟请求失败率',
      ok: trafficOk,
      detail: `${stats.failures}/${stats.requests}（${(rate * 100).toFixed(1)}%）`,
      value: { requests: stats.requests, failures: stats.failures, rate },
    });

    const endpoints = this.store.listEndpoints().filter((endpoint) => endpoint.enabled);
    const down = endpoints.filter(
      (endpoint) => endpoint.health === 'down'
        || Number(endpoint.consecutiveFailures || 0) >= eff.policy.unhealthyFailures,
    );
    checks.push({
      id: 'endpoints',
      label: '上游端点健康',
      ok: endpoints.length === 0 || down.length < endpoints.length,
      detail: endpoints.length === 0 ? '尚未注册端点' : `${down.length}/${endpoints.length} 异常`,
      value: { total: endpoints.length, down: down.map((endpoint) => endpoint.id) },
    });

    const probeTargets = [];
    if (eff.policy.probeUrl) probeTargets.push({ id: 'probe', label: 'Python 推理服务探测', url: eff.policy.probeUrl });
    if (gatewayProbeUrl) probeTargets.push({ id: 'gateway', label: '网关 /readyz 探测', url: gatewayProbeUrl });

    for (const target of probeTargets) {
      let ok = false;
      let detail = target.url;
      try {
        const signal = AbortSignal.timeout ? AbortSignal.timeout(eff.policy.probeTimeoutMs) : undefined;
        const res = await this.fetchImpl(target.url, { signal, headers: { 'user-agent': 'smart-gate-emergency-watchdog' } });
        ok = res.ok;
        if (target.id === 'gateway') {
          const body = await res.json().catch(() => null);
          ok = res.ok && (!body || body.status === 'ready');
          if (body?.status) detail = `${res.status} ${body.status}`;
        } else {
          detail = `HTTP ${res.status}`;
        }
      } catch (e) {
        detail = e.message;
      }
      checks.push({ id: target.id, label: target.label, ok, detail });
    }

    const failed = checks.filter((item) => !item.ok);
    return {
      ok: failed.length === 0,
      reasons: failed.map((item) => item.id),
      checks,
      stats,
      checkedAt: isoNow(),
    };
  }

  /** 进程内看门狗：连续 N 次不健康就发应急告警 */
  async tick() {
    const eff = this.effective();
    if (!eff.enabled) return { skipped: 'disabled' };
    if (this.watch.running) return { skipped: 'busy' };
    this.watch.running = true;
    try {
      const result = await this.healthCheck();
      this.watch.lastCheckAt = result.checkedAt;
      this.watch.lastResult = result;

      if (result.ok) {
        const wasFailing = this.watch.consecutiveFailures > 0;
        this.watch.consecutiveFailures = 0;
        if (wasFailing && eff.policy.notifyRecovery && this.watch.lastIncidentAt) {
          try {
            const out = await this.dispatch({
              kind: 'recovery',
              severity: 'info',
              summary: '网关业务健康检查已恢复',
              detail: { checks: result.checks },
              triggerSource: 'watchdog',
              dedupeKey: 'recovery',
              force: true,
              includeKey: false,
            });
            this.watch.lastRecoveryAt = out.event?.startedAt || isoNow();
          } catch (e) {
            this.logger.warn('恢复通知发送失败', { error: e.message });
          }
          this.watch.lastIncidentAt = null;
        }
        return result;
      }

      this.watch.consecutiveFailures += 1;
      if (this.watch.consecutiveFailures >= eff.policy.unhealthyFailures) {
        try {
          const out = await this.dispatch({
            kind: 'incident',
            severity: 'critical',
            summary: `业务健康检查连续失败 ${this.watch.consecutiveFailures} 次（${result.reasons.join('、')}）`,
            detail: { checks: result.checks, consecutiveFailures: this.watch.consecutiveFailures },
            triggerSource: 'watchdog',
            dedupeKey: `health:${result.reasons.slice().sort().join('+')}`,
            includeKey: true,
          });
          if (out.event) this.watch.lastIncidentAt = out.event.id;
        } catch (e) {
          this.logger.warn('应急告警发送失败', { error: e.message, reasons: result.reasons });
        }
      }
      return result;
    } finally {
      this.watch.running = false;
    }
  }

  start() {
    if (this.watch.timer) return this.watch.timer;
    const interval = Math.max(5000, this.effective().policy.heartbeatMs);
    this.watch.timer = setInterval(() => {
      this.tick().catch((e) => this.logger.warn('应急自检异常', { error: e.message }));
    }, interval);
    this.watch.timer.unref?.();
    this.logger.info('应急通道自检已启动', { intervalMs: interval, node: this.nodeId });
    return this.watch.timer;
  }

  stop() {
    if (this.watch.timer) {
      clearInterval(this.watch.timer);
      this.watch.timer = null;
    }
  }

  /* ------------------------------ 设置写入 ------------------------------ */

  /**
   * 更新应急配置。只有白名单字段可写；密钥类字段写入前用主密钥封装。
   * @param {object} patch 扁平键（mail.url / policy.cooldown_minutes / baremetal.key …）
   */
  async updateSettings(patch = {}, { actor = null } = {}) {
    const eff = this.effective();
    const applied = {};
    const allowed = new Set([
      'enabled',
      'mail.url', 'mail.provider', 'mail.from', 'mail.from_name', 'mail.auth_header',
      'mail.auth_scheme', 'mail.api_key', 'mail.timeout_ms', 'mail.retries', 'mail.template',
      'mail.subject_prefix',
      'smtp.host', 'smtp.port', 'smtp.secure', 'smtp.starttls', 'smtp.user', 'smtp.pass', 'smtp.from',
      'baremetal.label', 'baremetal.key',
      'policy.cooldown_minutes', 'policy.require_network', 'policy.include_key',
      'policy.unhealthy_failures', 'policy.error_rate_threshold', 'policy.min_samples',
      'policy.notify_recovery', 'policy.probe_url', 'policy.include_admin_users',
    ]);

    const next = { ...patch };
    if (next.mail && typeof next.mail === 'object') {
      for (const [key, value] of Object.entries(next.mail)) next[`mail.${key}`] = value;
      delete next.mail;
    }
    if (next.smtp && typeof next.smtp === 'object') {
      for (const [key, value] of Object.entries(next.smtp)) next[`smtp.${key}`] = value;
      delete next.smtp;
    }
    if (next.baremetal && typeof next.baremetal === 'object') {
      for (const [key, value] of Object.entries(next.baremetal)) next[`baremetal.${key}`] = value;
      delete next.baremetal;
    }
    if (next.policy && typeof next.policy === 'object') {
      for (const [key, value] of Object.entries(next.policy)) next[`policy.${key}`] = value;
      delete next.policy;
    }

    for (const key of Object.keys(next)) {
      if (!allowed.has(key)) {
        delete next[key];
      }
    }
    if (Object.keys(next).length === 0) {
      throw new GatewayError('invalid_request', '没有可更新的应急配置项', 400);
    }

    // 启用 / 改通道 / 改密钥属于"需要联网才能配置"的变更
    const touchesChannel = Object.keys(next).some((key) => key.startsWith('mail.') || key.startsWith('smtp.') || key === 'baremetal.key');
    const willEnable = next.enabled === undefined ? eff.enabled : toBool(next.enabled, false);
    if (eff.policy.requireNetwork && (touchesChannel || (willEnable && !eff.enabled))) {
      const guard = await this.assertCanConfigure();
      applied.network = {
        online: guard.network.online,
        via: guard.network.via,
        peer: guard.peer?.nodeId || null,
        checkedAt: guard.network.checkedAt,
      };
    }

    const write = (key, value) => {
      this.store.setSetting(key, value === undefined || value === null ? '' : String(value));
      // 密钥类字段在前面单独处理（已脱敏），这里不再做二次掩码：
      // 否则 policy.include_key 这种"名字里带 key"的开关也会被掩掉。
      applied[key] = value;
    };

    const numericRanges = {
      'mail.timeout_ms': [500, 120_000],
      'mail.retries': [0, 4],
      'smtp.port': [1, 65_535],
      'policy.cooldown_minutes': [0, 10_080],
      'policy.unhealthy_failures': [1, 50],
      'policy.min_samples': [1, 1_000_000],
    };

    for (const [key, rawValue] of Object.entries(next)) {
      if (key === 'enabled') {
        write('emergency.enabled', toBool(rawValue, false) ? '1' : '0');
        continue;
      }
      if (key === 'mail.api_key' || key === 'smtp.pass' || key === 'baremetal.key') {
        // 空值表示"清空"；未提交表示"保持原值"（由调用方决定是否带上该键）
        const value = rawValue === null || rawValue === undefined ? '' : String(rawValue);
        this.store.setSetting(`emergency.${key}`, value ? this.sealSecret(value) : '');
        applied[key] = value ? maskSecret(value) : '';
        applied[`${key}Set`] = Boolean(value);
        continue;
      }
      if (numericRanges[key]) {
        const [min, max] = numericRanges[key];
        write(`emergency.${key}`, String(asInt(rawValue, min, min, max)));
        continue;
      }
      if (key === 'policy.error_rate_threshold') {
        const n = Math.min(1, Math.max(0, Number(rawValue) || 0));
        write(`emergency.${key}`, String(n));
        continue;
      }
      if (['smtp.secure', 'smtp.starttls', 'policy.require_network', 'policy.include_key', 'policy.notify_recovery', 'policy.include_admin_users'].includes(key)) {
        write(`emergency.${key}`, toBool(rawValue, false) ? '1' : '0');
        continue;
      }
      write(`emergency.${key}`, rawValue);
    }

    this.logger.info('应急配置已更新', { actor: actor?.name || null, keys: Object.keys(applied) });
    return { applied, status: await this.status() };
  }

  /* ------------------------------ 查询 ------------------------------ */

  async status({ probe = false } = {}) {
    const eff = this.effective();
    const network = probe ? await this.probe() : this.networkCache?.value || null;
    if (probe) this.publishHeartbeat(network);
    const cluster = this.clusterState();
    const contacts = this.store.listEmergencyContacts({ limit: 1000 });
    const targets = this.recipients();
    const events = this.store.listEmergencyEvents({ limit: 10 });
    const master = this.masterKeyInfo();
    const lastEvent = events[0] || null;
    const cooldownRemainingSeconds = lastEvent && eff.policy.cooldownMinutes > 0
      ? Math.max(0, eff.policy.cooldownMinutes * 60 - Math.round((this.now() - Date.parse(lastEvent.startedAt)) / 1000))
      : 0;

    return {
      enabled: eff.enabled,
      nodeId: this.nodeId,
      clusterId: eff.cluster.id || 'default',
      transports: eff.transports,
      configured: {
        http: Boolean(eff.mail.url),
        smtp: Boolean(eff.smtp.host),
        baremetalKey: Boolean(eff.baremetal.key),
        recipients: targets.length,
        ready: eff.transports.length > 0 && targets.length > 0,
      },
      mail: {
        url: eff.mail.url,
        urlSource: eff.sources['mail.url'],
        provider: eff.mail.provider,
        providerSource: eff.sources['mail.provider'],
        from: eff.mail.from,
        fromSource: eff.sources['mail.from'],
        fromName: eff.mail.fromName,
        authHeader: eff.mail.authHeader,
        authScheme: eff.mail.authScheme,
        apiKeySet: Boolean(eff.mail.apiKey),
        apiKeyMasked: eff.mail.apiKey ? maskSecret(eff.mail.apiKey) : '',
        apiKeySource: eff.sources['mail.api_key'],
        timeoutMs: eff.mail.timeoutMs,
        retries: eff.mail.retries,
        templateSet: Boolean(eff.mail.template),
      },
      smtp: {
        host: eff.smtp.host,
        hostSource: eff.sources['smtp.host'],
        port: eff.smtp.port,
        secure: eff.smtp.secure,
        starttls: eff.smtp.starttls,
        user: eff.smtp.user,
        passSet: Boolean(eff.smtp.pass),
        passMasked: eff.smtp.pass ? maskSecret(eff.smtp.pass) : '',
        from: eff.smtp.from,
      },
      baremetal: {
        label: eff.baremetal.label,
        keySet: Boolean(eff.baremetal.key),
        keyMasked: eff.baremetal.key ? maskSecret(eff.baremetal.key) : '',
        fingerprint: eff.baremetal.key ? fingerprint(eff.baremetal.key) : null,
        source: eff.sources['baremetal.key'],
        envName: this.emergencyConfig.baremetal?.keyEnv || 'SMART_GATE_BAREMETAL_API_KEY',
      },
      policy: eff.policy,
      network,
      cluster,
      contacts: {
        total: contacts.length,
        enabled: contacts.filter((item) => item.enabled).length,
        admins: contacts.filter((item) => item.role === 'admin').length,
        keyUsers: contacts.filter((item) => item.role === 'key_user').length,
        oncall: contacts.filter((item) => item.role === 'oncall').length,
        items: contacts,
        effective: this.recipientPreview({ key: eff.baremetal.key }),
      },
      events,
      lastEvent,
      cooldownRemainingSeconds,
      watch: {
        intervalMs: eff.policy.heartbeatMs,
        running: Boolean(this.watch.timer),
        lastCheckAt: this.watch.lastCheckAt,
        lastResult: this.watch.lastResult,
        consecutiveFailures: this.watch.consecutiveFailures,
        lastIncidentAt: this.watch.lastIncidentAt,
      },
      secrets: {
        masterKeySource: master.source,
        masterKeyFile: master.file,
        masterKeyFingerprint: master.key ? fingerprint(master.key.toString('hex')) : null,
      },
      server: {
        publicUrl: this.config?.server?.publicUrl || '',
        adminPath: this.config?.server?.adminPath || '/admin',
      },
    };
  }

  listEvents({ limit = 50, offset = 0, status } = {}) {
    return this.store.listEmergencyEvents({ limit, offset, status });
  }

  listDeliveries(eventId) {
    return this.store.listEmergencyDeliveries(eventId);
  }

  ack(eventId, { actor = null } = {}) {
    const event = this.store.getEmergencyEvent(eventId);
    if (!event) throw new GatewayError('event_not_found', `应急事件不存在: ${eventId}`, 404);
    const updated = this.store.updateEmergencyEvent(eventId, {
      status: 'acked',
      ackedAt: isoNow(),
      ackedBy: actor?.name || 'platform-admin',
    });
    this.logger.info('应急事件已确认', { event: eventId, actor: actor?.name || null });
    return updated;
  }
}
