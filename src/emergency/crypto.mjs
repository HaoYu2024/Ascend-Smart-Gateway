/**
 * 应急密钥的静态加密（AES-256-GCM）。
 *
 * 应急通道要在"服务已经不可用"时把裸金属平台 API Key 发出去，
 * 所以这把 Key 必须能落库、能被独立的看门狗进程读出来 —— 不能只存在内存里。
 * 落库就意味着"数据库文件被拷走 = 密钥泄露"，因此统一用主密钥封装：
 *
 *   enc:v1:<iv b64>:<tag b64>:<密文 b64>
 *
 * 主密钥来源（按优先级）：
 *   1. 环境变量 SMART_GATE_EMERGENCY_SECRET（32 字节 hex / base64；其它长度走 scrypt 派生）
 *   2. <data_dir>/emergency.key（首次启动自动生成，权限 0600，随数据库一起备份）
 *   3. 都没有 → 自动生成并写文件，保证零配置也能用
 *
 * 只有 node:crypto 一个依赖：局点离线交付时不需要装任何加密库。
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { log } from '../log.mjs';

const AAD = Buffer.from('ascend-smart-gateway/emergency/v1', 'utf8');
const SEALED_PREFIX = 'enc:v1:';
const KEY_BYTES = 32;

/** 判断一个值是否为封存后的密文 */
export function isSealed(value) {
  return typeof value === 'string' && value.startsWith(SEALED_PREFIX);
}

function normalizeKeyMaterial(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');
  if (/^[A-Za-z0-9+/=_-]{43,44}$/.test(text)) {
    const buf = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (buf.length === KEY_BYTES) return buf;
  }
  // 口令形式：scrypt 派生（盐固定为项目标识，环境变量本身就是机密）
  return scryptSync(text, 'ascend-smart-gateway/emergency', KEY_BYTES);
}

/** 主密钥对应的指纹（只用于界面展示，不可逆推出密钥） */
export function keyFingerprint(key) {
  return createHash('sha256').update(key).digest('hex').slice(0, 12);
}

/**
 * 解析主密钥。
 * @param {{secret?: string, dataDir?: string, keyFile?: string, create?: boolean}} options
 *   create=false 时只读取、不自动生成（状态查询用，避免"只看一眼设置页"就往数据目录写文件）
 * @returns {{key: Buffer|null, source: 'env'|'key-file'|'generated'|'none', file: string|null}}
 */
export function resolveMasterKey({ secret, dataDir, keyFile, create = true } = {}) {
  const fromEnv = normalizeKeyMaterial(secret);
  if (fromEnv) return { key: fromEnv, source: 'env', file: null };

  const file = keyFile || path.join(dataDir || '.', 'emergency.key');
  if (existsSync(file)) {
    const raw = readFileSync(file, 'utf8').trim();
    const parsed = normalizeKeyMaterial(raw);
    if (parsed) return { key: parsed, source: 'key-file', file };
    // 文件损坏时按"重新生成"处理，但要留痕，避免静默丢弃历史密文
    log.warn('应急主密钥文件无法解析，将重新生成（已存密文需重新录入）', { file });
  }

  if (!create) return { key: null, source: 'none', file };

  const generated = randomBytes(KEY_BYTES);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${generated.toString('hex')}\n`, { encoding: 'utf8', mode: 0o600 });
    log.info('已生成应急主密钥文件（请随数据库一起备份，丢失将无法解密已存密钥）', { file });
  } catch (e) {
    log.warn('应急主密钥文件写入失败，本次使用进程内随机密钥', { file, error: e.message });
    return { key: generated, source: 'generated', file: null };
  }
  return { key: generated, source: 'generated', file };
}

/** 加密：返回 enc:v1:iv:tag:ct */
export function seal(plaintext, key) {
  if (plaintext === null || plaintext === undefined || plaintext === '') return '';
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new TypeError('应急加密需要 32 字节主密钥');
  }
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${SEALED_PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${ciphertext.toString('base64')}`;
}

/** 解密；密文被篡改或主密钥不匹配时抛错（调用方决定降级策略） */
export function open(sealed, key) {
  if (!isSealed(sealed)) return sealed;
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error('应急主密钥不可用');
  }
  const parts = sealed.slice(SEALED_PREFIX.length).split(':');
  if (parts.length !== 3) throw new Error('应急密文格式不正确');
  const [ivB64, tagB64, ctB64] = parts;
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAAD(AAD);
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(ctB64, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

/** 脱敏展示：只保留前后少量字符，避免日志/接口把密钥整串吐出去 */
export function maskSecret(value, { keepStart = 3, keepEnd = 4 } = {}) {
  const text = String(value || '');
  if (!text) return '';
  if (text.length <= keepStart + keepEnd + 2) return '••••••';
  return `${text.slice(0, keepStart)}…${text.slice(-keepEnd)}`;
}

/** 常数时间比较两个字符串（用于 API Key 之类的比对） */
export function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}
