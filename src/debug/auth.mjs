/**
 * 调测沙盒的鉴权：谁能进沙盒。
 *
 * 三种身份，能力依次收窄：
 *   1. 平台管理员令牌      —— 可模拟任意租户 / 用户 / 业务（跨租户排障的唯一入口）
 *   2. 租户管理者令牌      —— 只能模拟本租户内部的身份
 *   3. 被授权的 API Key    —— 只能模拟自己所属的租户与默认身份（"授权用户"）
 *
 * 与 /__test 端口的关键区别：调测接口**不绕过鉴权**，只是把"以谁的身份跑"变成可选项。
 */
import { GatewayError, extractClientToken, safeEqualHex, sha256Hex } from '../util.mjs';

/**
 * @returns {{
 *   role: 'admin'|'tenant_admin'|'debug_user', scope: 'platform'|'tenant',
 *   tenantId: string|null, name: string, via: string,
 *   keyId: string|null, userId: string|null, businessId: string|null
 * }}
 */
export function resolveDebugActor({ store, config, req }) {
  if (!config.debug?.enabled) {
    throw new GatewayError(
      'debug_disabled',
      '调测沙盒未启用（config: debug.enabled=false）',
      503,
      { hint: '在配置文件或 profile YAML 中设置 debug.enabled: true 后重启' },
    );
  }
  const expected = config.security.adminToken;
  const tenantAdmins = Array.isArray(config.security.tenantAdmins) ? config.security.tenantAdmins : [];
  const headerToken = req.headers['x-admin-token'];
  const { token } = extractClientToken(req.headers || {});
  const candidate = (typeof headerToken === 'string' && headerToken.trim()) || token || '';
  if (!candidate) {
    throw new GatewayError('missing_credentials', '缺少管理令牌或授权 API Key', 401);
  }
  const candidateHash = sha256Hex(candidate);

  if (expected && safeEqualHex(candidateHash, sha256Hex(expected))) {
    return {
      role: 'admin', scope: 'platform', tenantId: null, name: '平台管理员',
      via: 'admin_token', keyId: null, userId: null, businessId: null,
    };
  }

  for (const admin of tenantAdmins) {
    if (!admin.token || !safeEqualHex(candidateHash, sha256Hex(admin.token))) continue;
    if (!config.debug.allowTenantAdmin) {
      throw new GatewayError('debug_scope_denied', '调测沙盒未向租户管理者开放（config: debug.allow_tenant_admin=false）', 403);
    }
    return {
      role: 'tenant_admin', scope: 'tenant', tenantId: admin.tenantId, name: admin.name || '租户管理者',
      via: 'tenant_admin_token', keyId: null, userId: null, businessId: null,
    };
  }

  // 授权 API Key：只有显式开启 debug_enabled 的密钥才能进沙盒
  if (config.debug.allowAuthorizedKeys) {
    const auth = store.authenticateKey(candidate);
    if (auth.ok) {
      if (!auth.debugEnabled) {
        throw new GatewayError(
          'debug_not_authorized',
          '该 API Key 未被授权使用调测沙盒',
          403,
          { hint: '请管理员在「调测沙盒 → 授权用户」中为该 Key 打开调测权限' },
        );
      }
      return {
        role: 'debug_user', scope: 'tenant', tenantId: auth.tenantId,
        name: auth.user?.name || auth.userId, via: 'api_key',
        keyId: auth.keyId, userId: auth.userId, businessId: auth.businessId,
      };
    }
  }

  throw new GatewayError(
    'invalid_credentials',
    '管理令牌无效，或该 API Key 未被授权调测',
    401,
  );
}
