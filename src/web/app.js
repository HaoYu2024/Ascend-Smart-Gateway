/* =============================================================================
 * 昇腾智能网关 · 管理控制台（纯前端，零依赖）
 * 分区：常量 → 状态 → 格式化 → API → 图标 → 登录 → 布局 → 路由
 *       → 通用片段 → 各页面渲染 → 图表 → 模态/抽屉 → 事件 → 启动
 * ========================================================================== */

/* ------------------------------ 常量 ------------------------------ */
const TOKEN_KEY = 'smart-gate.adminToken';
const ADMIN_BASE = new URL('.', import.meta.url).pathname.replace(/\/$/, '');
const API_BASE = `${ADMIN_BASE}/api`;
const TZ = 'Asia/Shanghai';
const WINDOWS = ['1h', '6h', '24h', '7d', '14d'];
const WINDOW_TEXT = { '1h': '近 1 小时', '6h': '近 6 小时', '24h': '近 24 小时', '7d': '近 7 天', '14d': '近 14 天' };
const GROUP_TEXT = {
  business: '业务',
  model: '模型',
  tenant: '租户',
  user: '用户',
  service: '服务',
  server: '服务器',
  endpoint: '端点',
  deployment: '接入方式',
};
const DONUT_COLORS = ['#38bdf8', '#22d3c5', '#8b7cf6', '#f5b544', '#37d399', '#f472b6', '#f2555a', '#7dd3fc'];
const ALIASES = { tenants: 'entities', users: 'entities', businesses: 'entities', apikeys: 'keys', requests: 'logs', usage2: 'usage' };

const state = {
  token: null,
  profile: '',
  version: '',
  who: null,
  route: 'overview',
  window: '24h',
  usageGroup: 'business',
  usage: { userId: '', businessId: '', modelId: '', serviceId: '', serverId: '', bucket: '', metric: 'tokens' },
  experienceGroup: 'server',
  experience: {
    userId: '', userQuery: '', businessId: '', modelId: '', serviceId: '', serverId: '',
    bucket: '', dimension: 'model', metric: 'ttft', picked: {},
  },
  dataSourceId: '',
  sources: [],
  sourcesAt: 0,
  tenantId: null,
  newKey: null,
  keys: { tenantId: '', status: '', scope: '', search: '' },
  keyDrawer: null,
  dataSource: { live: 0, seed: 0 },
  seq: {},
  logs: { status: '', stream: '', dataSource: '', search: '', offset: 0, limit: 20 },
  pending: 0,
  forceAll: false,
  last: { experience: null, usage: null },
  // 调测沙盒（V0.14）：目录、身份、场景参数、运行态与历史
  debug: {
    catalog: null,
    scenarioId: '',
    params: {},
    identity: { tenantId: '', userId: '', businessId: '' },
    modelId: '',
    endpointId: '',
    running: false,
    liveText: '',
    liveStages: [],
    liveTtft: null,
    result: null,
    error: null,
    done: null,
    tab: 'result',
    history: [],
    historyTotal: 0,
    historyLoading: false,
    errorBanner: '',
  },
};

const CACHE = {};

/* ------------------------------ DOM ------------------------------ */
const sidebarEl = document.getElementById('sidebar');
const topbarEl = document.getElementById('topbar');
const mainEl = document.getElementById('main');
const loginRoot = document.getElementById('login-root');
const modalRoot = document.getElementById('modal-root');
const drawerRoot = document.getElementById('drawer-root');
const toastRoot = document.getElementById('toast-root');

/* ------------------------------ 格式化 ------------------------------ */
function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

/** 文本占位：null / undefined / 空串 → — */
function text(value) {
  if (value === null || value === undefined || value === '') return '—';
  return esc(value);
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function fmtNum(value, digits = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function fmtInt(value) {
  return fmtNum(value, 0);
}

/** 大数字缩写：2.84亿 / 238.99万 */
function fmtCompact(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  const abs = Math.abs(n);
  const trim = (s) => s.replace(/\.?0+$/, '');
  if (abs >= 1e8) return `${trim((n / 1e8).toFixed(2))}亿`;
  if (abs >= 1e4) return `${trim((n / 1e4).toFixed(2))}万`;
  return fmtInt(n);
}

function fmtPct(value, digits = 2) {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  return `${(n * 100).toFixed(digits)}%`;
}

function fmtMs(value, digits = 2) {
  if (value === null || value === undefined || value === '') return '—';
  const n = Number(value);
  if (!Number.isFinite(n)) return '—';
  if (n >= 100) return `${fmtInt(n)} ms`;
  return `${n.toFixed(digits)} ms`;
}

function fmtCost(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '—';
  return `$${n.toFixed(4)}`;
}

const DTF = new Intl.DateTimeFormat('en-CA', {
  timeZone: TZ,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

function partsOf(iso) {
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const out = {};
  for (const p of DTF.formatToParts(d)) out[p.type] = p.value;
  return out;
}

/** ISO-8601 UTC → Asia/Shanghai YYYY-MM-DD HH:mm:ss */
function fmtTime(iso) {
  if (!iso) return '—';
  const p = partsOf(iso);
  if (!p) return '—';
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

/** 图表坐标轴：小时桶 → HH:00，天桶 → MM-DD */
function fmtBucket(bucket, hourBucket) {
  if (!bucket) return '';
  const raw = String(bucket);
  const iso = raw.length === 10 ? `${raw}T00:00:00Z` : raw;
  const p = partsOf(iso);
  if (!p) return raw;
  return hourBucket ? `${p.hour}:${p.minute}` : `${p.month}-${p.day}`;
}

function fmtBytes(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function fmtUptime(seconds) {
  const s = num(seconds);
  if (s <= 0) return '—';
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${sec} 秒`;
  return `${sec} 秒`;
}

function maskToken() {
  if (!state.token) return '—';
  const t = state.token;
  return t.length > 10 ? `${t.slice(0, 4)}…${t.slice(-4)}` : '••••';
}

function shortId(id) {
  const v = String(id || '');
  if (!v) return '—';
  return v.length > 18 ? `${v.slice(0, 10)}…${v.slice(-4)}` : v;
}

function safeWidth(ratio) {
  const n = num(ratio);
  return `${Math.max(0, Math.min(100, n * 100)).toFixed(1)}%`;
}

function qs(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue;
    sp.set(k, String(v));
  }
  if (params?.window && state.profile === 'local') sp.set('sample', '1');
  const s = sp.toString();
  return s ? `?${s}` : '';
}

function debounce(fn, wait) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
}

/* ------------------------------ API ------------------------------ */
class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'ApiError';
    this.status = status || 0;
    this.code = code || '';
  }
}

async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: {
        'x-admin-token': state.token || '',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch (err) {
    throw new ApiError('网络请求失败：无法连接网关服务', 0, 'network');
  }

  if (res.status === 401) {
    handleUnauthorized();
    throw new ApiError('管理令牌无效', 401, 'unauthorized');
  }

  const ct = res.headers.get('content-type') || '';
  let payload = null;
  if (ct.includes('application/json')) payload = await res.json().catch(() => null);
  else payload = await res.text().catch(() => null);

  if (!res.ok) {
    const message =
      (payload && payload.error && payload.error.message) ||
      (typeof payload === 'string' && payload ? payload : '') ||
      `请求失败（HTTP ${res.status}）`;
    throw new ApiError(message, res.status, (payload && payload.error && payload.error.code) || '');
  }
  return payload;
}

async function downloadExport(params, button) {
  if (button) button.disabled = true;
  try {
    const res = await fetch(`${API_BASE}/export${qs(params)}`, { headers: { 'x-admin-token': state.token || '' } });
    if (res.status === 401) {
      handleUnauthorized();
      return;
    }
    if (!res.ok) {
      let msg = `导出失败（HTTP ${res.status}）`;
      try {
        const body = await res.json();
        if (body && body.error && body.error.message) msg = body.error.message;
      } catch (err) {
        /* 忽略非 JSON 响应 */
      }
      throw new ApiError(msg, res.status, 'export_failed');
    }
    const blob = await res.blob();
    const cd = res.headers.get('content-disposition') || '';
    const match = /filename="?([^";]+)"?/.exec(cd);
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = match ? match[1] : 'export.csv';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast('导出已开始下载', 'ok');
  } catch (err) {
    if (err.status !== 401) toast(err.message || '导出失败', 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

/* ------------------------------ Toast / 复制 ------------------------------ */
function toast(message, tone = 'ok') {
  if (!toastRoot) return;
  const el = document.createElement('div');
  el.className = `toast ${tone === 'error' ? 'error' : 'ok'}`;
  el.innerHTML = `<span class="toast-icon">${iconSvg(tone === 'error' ? 'alert' : 'check', 14)}</span><span class="toast-msg">${esc(message)}</span>`;
  toastRoot.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 220);
  }, 2500);
}

async function copyText(value, okMessage = '已复制') {
  const str = String(value === null || value === undefined ? '' : value);
  if (!str) return;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(str);
    } else {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(okMessage, 'ok');
  } catch (err) {
    toast('复制失败，请手动选择文本', 'error');
  }
}

/* ------------------------------ 图标（内联 SVG） ------------------------------ */
const ICONS = {
  overview: '<rect x="3" y="3" width="7.5" height="7.5" rx="1.6"/><rect x="13.5" y="3" width="7.5" height="7.5" rx="1.6"/><rect x="3" y="13.5" width="7.5" height="7.5" rx="1.6"/><rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.6"/>',
  usage: '<path d="M4 20V11"/><path d="M10 20V4"/><path d="M16 20v-6"/><path d="M22 20H2"/>',
  logs: '<path d="M9 6h12M9 12h12M9 18h12"/><path d="M4 6h.01M4 12h.01M4 18h.01"/>',
  models: '<rect x="7" y="7" width="10" height="10" rx="2.2"/><path d="M4 9.5h3M4 14.5h3M17 9.5h3M17 14.5h3M9.5 4v3M14.5 4v3M9.5 17v3M14.5 17v3"/>',
  entities: '<circle cx="9.5" cy="8.5" r="3.3"/><path d="M3.6 19.4a6 6 0 0 1 11.8 0"/><path d="M16 6a3 3 0 0 1 0 5.6"/><path d="M17.6 14a5.6 5.6 0 0 1 3.2 5"/>',
  sla: '<path d="M12 3.2l7 3v5.4c0 4.5-3 7.7-7 9.4-4-1.7-7-4.9-7-9.4V6.2l7-3z"/><path d="M9.2 12.2l2 2 3.8-4"/>',
  status: '<path d="M2.8 12.4h4.1L9.4 5l4 14 2.6-6.6h5.2"/>',
  settings: '<path d="M4 6.5h9M17 6.5h3M4 12h3M11 12h9M4 17.5h9M17 17.5h3"/><circle cx="15" cy="6.5" r="2.1"/><circle cx="9" cy="12" r="2.1"/><circle cx="15" cy="17.5" r="2.1"/>',
  refresh: '<path d="M20.4 11a8.4 8.4 0 1 0-2.5 6.6"/><path d="M20.4 4.6v6.2h-6.2"/>',
  clock: '<circle cx="12" cy="12" r="8.4"/><path d="M12 7.6V12l3 1.8"/>',
  filter: '<path d="M4 5.5h16l-6.2 7.4v5.1l-3.6 1.9v-7L4 5.5z"/>',
  pin: '<path d="M9 4h6l-1 5 3.4 3.4V14H6.6v-1.6L10 9 9 4z"/><path d="M12 14v6"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2.2"/><path d="M5 15V5.2A2.2 2.2 0 0 1 7.2 3H16"/>',
  download: '<path d="M12 3.6v11.2"/><path d="M7.2 10.4L12 15.2l4.8-4.8"/><path d="M4.5 20.2h15"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="6.4"/><path d="M16 16l4.6 4.6"/>',
  check: '<path d="M4.5 12.6l4.8 4.8L19.6 7"/>',
  alert: '<path d="M12 3.6l8.6 15H3.4l8.6-15z"/><path d="M12 9.4v4.4M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="8.6"/><path d="M12 11v5.2M12 7.8h.01"/>',
  key: '<circle cx="8" cy="12" r="4.2"/><path d="M12.2 12H21M17.4 12v3.2M20 12v2.4"/>',
  logout: '<path d="M14.5 8.4V5.6A1.8 1.8 0 0 0 12.7 3.8H5.6A1.8 1.8 0 0 0 3.8 5.6v12.8a1.8 1.8 0 0 0 1.8 1.8h7.1a1.8 1.8 0 0 0 1.8-1.8v-2.8"/><path d="M9.4 12h10.8M17 8.8L20.2 12 17 15.2"/>',
  edit: '<path d="M4 20h4.2L19.6 8.6a2 2 0 0 0 0-2.8l-1.4-1.4a2 2 0 0 0-2.8 0L4 15.8V20z"/><path d="M13.8 6.2l4 4"/>',
  trash: '<path d="M4.5 6.8h15"/><path d="M9.4 6.8V4.6h5.2v2.2"/><path d="M6.6 6.8l.9 12.4a1.6 1.6 0 0 0 1.6 1.5h5.8a1.6 1.6 0 0 0 1.6-1.5l.9-12.4"/>',
  box: '<path d="M12 3.4l8 4.3v8.6l-8 4.3-8-4.3V7.7l8-4.3z"/><path d="M4 7.7l8 4.3 8-4.3M12 12v8.6"/>',
  chart: '<path d="M4 19V5"/><path d="M4 19h16"/><path d="M7.5 15l3.2-4.4 3 2.6 4-5.4"/>',
  layers: '<path d="M12 3.8l8 4.1-8 4.1-8-4.1 8-4.1z"/><path d="M4 12.2l8 4.1 8-4.1"/><path d="M4 16.2l8 4.1 8-4.1"/>',
  link: '<path d="M10.4 13.6a3.6 3.6 0 0 0 5.1 0l2.6-2.6a3.6 3.6 0 0 0-5.1-5.1l-1.5 1.5"/><path d="M13.6 10.4a3.6 3.6 0 0 0-5.1 0l-2.6 2.6a3.6 3.6 0 0 0 5.1 5.1l1.5-1.5"/>',
  flask: '<path d="M9 3.5h6"/><path d="M10 3.5v5L5.2 17a2.4 2.4 0 0 0 2.1 3.5h9.4a2.4 2.4 0 0 0 2.1-3.5L14 8.5v-5"/><path d="M7.6 14.4h8.8"/>',
  pause: '<path d="M9.2 5v14M14.8 5v14"/>',
  play: '<path d="M7.6 4.8l11.4 7.2-11.4 7.2V4.8z"/>',
};

const LOGO = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.6l8 4.6v9.6l-8 4.6-8-4.6V7.2l8-4.6z"/><path d="M12 8.2l4 2.3v4.6l-4 2.3-4-2.3v-4.6l4-2.3z"/></svg>';

function iconSvg(name, size = 16) {
  const path = ICONS[name] || ICONS.box;
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

/* ------------------------------ 药丸 / 徽标 ------------------------------ */
function pill(label, tone = 'muted') {
  return `<span class="pill pill-${tone}">${esc(label)}</span>`;
}

function statusPill(status) {
  const map = {
    success: ['成功', 'success'],
    error: ['失败', 'danger'],
    timeout: ['超时', 'danger'],
    upstream_error: ['上游失败', 'danger'],
    cancelled: ['取消', 'warn'],
    rejected: ['拒绝', 'warn'],
    unauthorized: ['未授权', 'warn'],
  };
  const hit = map[status];
  if (!hit) return `<span class="pill pill-unknown">${text(status)}</span>`;
  return pill(hit[0], hit[1]);
}

function healthPill(health) {
  const map = { healthy: ['健康', 'success'], degraded: ['降级', 'warn'], unhealthy: ['异常', 'danger'], down: ['不可用', 'danger'], unknown: ['未知', 'muted'] };
  const hit = map[health];
  if (!hit) return `<span class="pill pill-unknown">${text(health)}</span>`;
  return pill(hit[0], hit[1]);
}

function sourcePill(source) {
  const map = { live: ['实时', 'info'], seed: ['演示', 'warn'] };
  const hit = map[source];
  if (!hit) return `<span class="pill pill-unknown">${text(source)}</span>`;
  return pill(hit[0], hit[1]);
}

function usageSourcePill(source) {
  const map = { observed: ['后端返回', 'success'], estimated: ['网关估算', 'warn'], unknown: ['未知', 'muted'] };
  const hit = map[source];
  if (!hit) return `<span class="pill pill-unknown">${text(source)}</span>`;
  return pill(hit[0], hit[1]);
}

/* ------------------------------ 登录 ------------------------------ */
function showLogin(message) {
  const existing = loginRoot.querySelector('.login-layer');
  if (existing) {
    const box = existing.querySelector('.login-error');
    if (box) {
      if (message) {
        box.classList.remove('hidden');
        box.innerHTML = `${iconSvg('alert', 14)}<span>${esc(message)}</span>`;
      } else {
        box.classList.add('hidden');
      }
    }
    const input = existing.querySelector('input[name="token"]');
    if (input) input.focus();
    return;
  }
  loginRoot.innerHTML = `
    <div class="login-layer" role="dialog" aria-modal="true" aria-label="管理控制台登录">
      <form class="login-card" data-form="login" autocomplete="off">
        <div class="login-brand">
          <div class="logo">${LOGO}</div>
          <div>
            <div class="login-brand-name">昇腾智能网关</div>
            <div class="login-brand-sub">Ascend Smart Gateway</div>
          </div>
          <span class="ver right">V0.1</span>
        </div>
        <h1 class="login-title">进入管理控制台</h1>
        <p class="login-sub">本局点未启用会话登录。请输入管理令牌以加载监控与配置数据。</p>
        <label class="field">
          <span>管理令牌</span>
          <input class="input" type="password" name="token" placeholder="粘贴 x-admin-token" autocomplete="off" spellcheck="false" />
        </label>
        <div class="login-error hidden" role="alert"></div>
        <button class="btn btn-primary btn-block" type="submit">进入控制台</button>
        <p class="login-note">
          令牌位于 <code>data/&lt;profile&gt;/admin-token.txt</code>，对应请求头
          <code>x-admin-token</code>，<strong>不会过期</strong>；本地版、空白版、压测版各有自己的令牌。
          它只保存在本机浏览器 localStorage 中，不会上传到任何第三方。
        </p>
        <div class="login-foot">
          <span>${esc(location.host)}</span>
          <span>${esc(ADMIN_BASE)}/api</span>
        </div>
      </form>
      <div class="login-signature">Ascend Smart Gateway · 本局点管理通道</div>
    </div>`;
  const box = loginRoot.querySelector('.login-error');
  if (message && box) {
    box.classList.remove('hidden');
    box.innerHTML = `${iconSvg('alert', 14)}<span>${esc(message)}</span>`;
  }
  const input = loginRoot.querySelector('input[name="token"]');
  if (input) setTimeout(() => input.focus(), 40);
}

function hideLogin() {
  loginRoot.innerHTML = '';
}

function showLoginError(message) {
  const box = loginRoot.querySelector('.login-error');
  if (!box) return;
  box.classList.remove('hidden');
  box.innerHTML = `${iconSvg('alert', 14)}<span>${esc(message)}</span>`;
}

function readStoredToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch (err) {
    return '';
  }
}

function storeToken(token) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch (err) {
    /* localStorage 不可用时仅保留内存态 */
  }
}

/** 开发便利：?token=xxx 自动登录并清理地址栏 */
function consumeUrlToken() {
  const params = new URLSearchParams(location.search);
  const token = params.get('token');
  if (!token) return '';
  params.delete('token');
  const search = params.toString();
  history.replaceState(null, '', `${location.pathname}${search ? `?${search}` : ''}${location.hash || ''}`);
  return token;
}

async function submitLogin(form) {
  const input = form.querySelector('input[name="token"]');
  const button = form.querySelector('button[type="submit"]');
  const token = (input && input.value ? input.value : '').trim();
  if (!token) {
    showLoginError('请输入管理令牌');
    return;
  }
  if (button) {
    button.disabled = true;
    button.classList.add('is-busy');
  }
  try {
    const res = await fetch(`${API_BASE}/whoami`, { headers: { 'x-admin-token': token } });
    if (!res.ok) {
      showLoginError(res.status === 401 ? '管理令牌无效。请核对 data/<profile>/admin-token.txt（令牌不会过期；本地版与空白版令牌不同）' : `验证失败（HTTP ${res.status}）`);
      return;
    }
    const who = await res.json();
    state.token = token;
    storeToken(token);
    state.who = who;
    state.profile = who.profile || '';
    state.version = who.version || '';
    hideLogin();
    renderSidebar();
    renderTopbar();
    renderRoute();
    toast('已进入控制台', 'ok');
  } catch (err) {
    showLoginError('无法连接网关服务，请确认服务已启动');
  } finally {
    if (button) {
      button.disabled = false;
      button.classList.remove('is-busy');
    }
  }
}

function handleUnauthorized() {
  state.token = null;
  storeToken('');
  for (const key of Object.keys(CACHE)) delete CACHE[key];
  closeDrawer();
  modalRoot.innerHTML = '';
  showLogin('管理令牌无效，请重新输入');
}

function logout() {
  state.token = null;
  storeToken('');
  for (const key of Object.keys(CACHE)) delete CACHE[key];
  state.profile = '';
  state.version = '';
  state.who = null;
  closeDrawer();
  mainEl.innerHTML = '';
  renderSidebar();
  renderTopbar();
  showLogin();
  toast('已退出，令牌已从本机清除', 'ok');
}

/* ------------------------------ 布局 ------------------------------ */
function profileLabel() {
  return ({ local: 'Demo 演示', blank: '实际业务' })[state.profile] || state.profile || '未连接';
}

function navScope() {
  return (state.who && state.who.scope) || 'platform';
}

/** 租户管理者只看到「API Key」与「调测沙盒」；平台管理员看全部 */
function navAllows(pageKey) {
  if (navScope() !== 'tenant') return true;
  return pageKey === 'keys' || pageKey === 'debug';
}

function renderSidebar() {
  const groups = [];
  for (const [key, page] of Object.entries(PAGES)) {
    if (!navAllows(key)) continue;
    let group = groups.find((g) => g.name === page.group);
    if (!group) {
      group = { name: page.group, items: [] };
      groups.push(group);
    }
    group.items.push({ key, ...page });
  }
  const tone = state.profile === 'blank' ? 'blank' : 'local';
  const seed = num(state.dataSource && state.dataSource.seed);
  const tenantManager = navScope() === 'tenant' && state.who;
  sidebarEl.innerHTML = `
    <div class="side-brand">
      <div class="logo">${LOGO}</div>
      <div class="brand-text">
        <span class="brand-name">昇腾智能网关</span>
        <span class="brand-sub">Ascend Smart Gateway</span>
      </div>
      <span class="ver">V0.1</span>
    </div>
    <div class="side-profile">
      <span class="badge ${tone}" title="交付版本">${esc(profileLabel())}</span>
      <span class="side-note">${tenantManager
        ? `租户管理者 · ${esc(state.who.tenantId || '')}`
        : '本局点 · SQLite'}</span>
    </div>
    <nav class="nav" aria-label="页面导航">
      ${groups
        .map(
          (group) => `
        <div class="nav-group">
          <div class="nav-group-title">${esc(group.name)}</div>
          ${group.items
            .map(
              (item) => `
            <a class="nav-item${state.route === item.key ? ' active' : ''}" href="#/${item.key}" title="${esc(item.title)}">
              <span class="nav-icon">${iconSvg(item.icon)}</span>
              <span class="nav-label">${esc(item.title)}</span>
            </a>`,
            )
            .join('')}
        </div>`,
        )
        .join('')}
    </nav>
    <div class="side-foot">
      <span>${esc(state.version ? `v${state.version}` : 'v0.1.0')} · ${state.token ? '令牌已加载' : '未登录'}</span>
      <span>${seed > 0 ? `演示数据 ${fmtInt(seed)} 条` : 'L4 业务层 · L3 服务层已接入'}</span>
    </div>`;
}

function renderTopbar() {
  const page = PAGES[state.route] || PAGES.overview;
  const seed = num(state.dataSource && state.dataSource.seed);
  topbarEl.innerHTML = `
    <div class="topbar-inner">
      <div class="tb-left">
        <span class="tb-title">${esc(page.title)}</span>
        <span class="tb-sub">${esc(page.sub)}</span>
      </div>
      <div class="tb-right">
        ${
          page.window
            ? `<div class="segmented" role="group" aria-label="时间窗口">
                ${WINDOWS.map(
                  (w) =>
                    `<button type="button" class="seg-btn${state.window === w ? ' active' : ''}" data-action="window" data-window="${w}" title="${esc(WINDOW_TEXT[w] || w)}">${esc(w)}</button>`,
                ).join('')}
              </div>`
            : ''
        }
        <button type="button" class="icon-btn" data-action="refresh" title="刷新当前页" aria-label="刷新当前页">${iconSvg('refresh')}</button>
        <span class="ds-badge${seed > 0 ? ' seed' : ''}" title="数据来源：live 实时 / seed 演示数据；统计来自总览窗口">
          <i class="dot"></i>${esc(profileLabel())}${seed > 0 ? ` · 演示 ${fmtInt(seed)}` : ''}
        </span>
        <span class="tb-token mono" title="当前管理令牌（部分）">${esc(maskToken())}</span>
        <button type="button" class="btn btn-ghost btn-sm" data-action="logout" title="清除本地令牌">${iconSvg('logout', 14)} 退出</button>
      </div>
    </div>`;
}

/* ------------------------------ 路由 ------------------------------ */
const PAGES = {
  overview: { title: '总览', sub: '运行态势 · 24 小时窗口', group: '监控', icon: 'overview', window: true, render: renderOverview },
  usage: { title: '用量分析', sub: 'Token 结构、请求量与分组排名（直读请求流水）', group: '监控', icon: 'usage', window: true, render: renderUsage },
  logs: { title: '请求流水', sub: '逐请求审计与排查', group: '监控', icon: 'logs', window: true, render: renderLogs },
  experience: { title: '体验分析', sub: '用户 × 时间段 × 服务 / 模型 的时延与引擎指标', group: '监控', icon: 'chart', window: true, render: renderExperience },
  models: { title: '模型与服务', sub: '逻辑模型 · 端点 · 受控转发', group: '资源', icon: 'models', window: false, render: renderModels },
  entities: { title: '租户与配发', sub: '配置身份、授权与签发', group: '资源', icon: 'entities', window: false, render: renderEntities },
  keys: { title: '密钥治理', sub: '查看用量、管理状态与批量签发', group: '资源', icon: 'key', window: true, render: renderKeys },
  sla: { title: 'SLA', sub: '服务目标与达标评估', group: '资源', icon: 'sla', window: true, render: renderSla },
  debug: { title: '调测沙盒', sub: '模拟任意身份 · 选模型 · 看结果与性能', group: '系统', icon: 'flask', window: false, render: renderDebug },
  status: { title: '系统状态', sub: '运行时 · 端点健康 · 四层监控', group: '系统', icon: 'status', window: false, render: renderStatus },
  settings: { title: '设置', sub: '生效配置 · 时钟偏差 · 应急密钥', group: '系统', icon: 'settings', window: false, render: renderSettings },
};

function currentRawRoute() {
  const raw = String(location.hash || '').replace(/^#\/?/, '').split('?')[0].replace(/\/+$/, '');
  return raw || 'overview';
}

function renderRoute() {
  const raw = currentRawRoute();
  let key = PAGES[raw] ? raw : ALIASES[raw] || '';
  if (key && !navAllows(key)) {
    // 租户管理者没有权限的页面，直接回到密钥页，避免看到空壳与 403
    key = 'keys';
    const target = `${location.pathname}${location.search}#/keys`;
    if (`${location.pathname}${location.search}#/${raw}` !== target) history.replaceState(null, '', target);
  }
  if (!key) {
    key = navAllows('overview') ? 'overview' : 'keys';
    if (raw !== key) history.replaceState(null, '', `${location.pathname}${location.search}#/${key}`);
  } else if (key !== raw) {
    history.replaceState(null, '', `${location.pathname}${location.search}#/${key}`);
  }
  state.route = key;
  state.newKey = null;
  closeDrawer();
  renderSidebar();
  renderTopbar();
  window.scrollTo({ top: 0, behavior: 'auto' });
  document.title = `${PAGES[key].title} · 昇腾智能网关`;
  PAGES[key].render();
}

async function refreshCurrentPage(button) {
  if (button) button.classList.add('spinning');
  state.forceAll = true;
  try {
    await PAGES[state.route].render({ force: true });
  } finally {
    setTimeout(() => {
      if (button) button.classList.remove('spinning');
    }, 320);
  }
}

/* ------------------------------ 通用片段 ------------------------------ */
function setMain(html) {
  mainEl.innerHTML = html;
}

function pageHead({ title, sub, actions = '', note = '' }) {
  return `<div class="page-head">
    <div class="page-head-main">
      <h1 class="page-title">${esc(title)}</h1>
      ${sub ? `<p class="page-sub">${sub}</p>` : ''}
    </div>
    <div class="head-actions">${actions}${note}</div>
  </div>`;
}

function windowSub(win, extra = '') {
  const label = (win && win.label) || state.window;
  return `<span>${esc((state.profile === 'local' ? '样例窗口 · ' : '') + (WINDOW_TEXT[label] || label))}</span>
    <span class="sep">·</span><span class="mono">${fmtTime(win && win.from)}</span>
    <span class="sep">→</span><span class="mono">${fmtTime(win && win.to)}</span>
    ${extra ? `<span class="sep">·</span>${extra}` : ''}`;
}

/** 部分接口不返回窗口时间，用本地窗口标签推算，避免出现 “— → —” */
function localWindowRange(label) {
  const map = { '1h': 3600e3, '6h': 6 * 3600e3, '24h': 24 * 3600e3, '7d': 7 * 864e5, '14d': 14 * 864e5 };
  const span = map[label] || 24 * 3600e3;
  const to = new Date();
  const from = new Date(to.getTime() - span);
  return { label, from: from.toISOString(), to: to.toISOString() };
}

function emptyState({ title, desc = '', actionHtml = '', icon = 'box' }) {
  return `<div class="empty">
    <div class="empty-icon">${iconSvg(icon, 22)}</div>
    <p class="empty-title">${esc(title)}</p>
    ${desc ? `<p class="empty-desc">${esc(desc)}</p>` : ''}
    ${actionHtml ? `<div class="empty-actions">${actionHtml}</div>` : ''}
  </div>`;
}

function errorCard(message) {
  return `<div class="card error-card">
    <span class="err-icon">${iconSvg('alert', 20)}</span>
    <div class="flex-1"><strong>数据加载失败</strong><p>${esc(message)}</p></div>
    <button type="button" class="btn btn-sm" data-action="retry">重试</button>
  </div>`;
}

function prependError(message) {
  mainEl.insertAdjacentHTML('afterbegin', `<div class="inline-error">${iconSvg('alert', 14)}<span>${esc(message)}（显示上次成功加载的数据）</span></div>`);
}

function skeletonPage({ kpis = 0, chart = false, rows = 5, grid = 'kpi' } = {}) {
  const kpiBlocks = `<div class="${grid === 'kpi' ? 'kpi-grid' : 'grid grid-2'}">${Array.from({ length: kpis })
    .map(() => '<div class="sk kpi"></div>')
    .join('')}</div>`;
  const chartBlocks = chart ? '<div class="grid grid-2"><div class="sk chart"></div><div class="sk chart"></div></div>' : '';
  const tableBlock = rows
    ? `<div class="card"><div class="sk title"></div>${Array.from({ length: rows })
        .map(() => `<div class="sk line ${['w60', 'w40', 'w60', 'w40', 'w20'][Math.floor(Math.random() * 5)]}"></div>`)
        .join('')}</div>`
    : '';
  return `<div class="sk title" style="margin:6px 0 14px;width:320px"></div>${kpiBlocks}${chartBlocks}${tableBlock}`;
}

/**
 * 统一的数据装载：缓存命中时直接渲染，失败保留旧数据并提示。
 * key 里带上窗口/筛选，避免不同参数共用缓存。
 *
 * 三条防"点了按钮没反应"的硬约束：
 *   1. 用户主动触发（force）时一定先画骨架，页面必须有反馈；
 *   2. 单次取数有超时，不会因为请求挂住而永久停留在旧内容/骨架屏；
 *   3. 渲染函数抛错也要落到界面上（而不是只进控制台）。
 */
const LOAD_TIMEOUT_MS = 25_000;

function withTimeout(promise, ms, message) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(message);
      err.status = 0;
      err.code = 'timeout';
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function runPage(key, { skeleton, load, render, auto = false, force = false }) {
  const primary = key.split(':')[0];
  const seq = (state.seq[key] || 0) + 1;
  state.seq[key] = seq;
  // 主动刷新/重试时允许一次性绕过缓存，保证界面上一定有动作
  const forced = force || state.forceAll === true;
  if (state.forceAll) state.forceAll = false;
  const cached = CACHE[key];
  const visible = state.route === primary;
  if (visible && (!cached || forced)) setMain(skeleton());
  state.pending += 1;
  try {
    const data = await withTimeout(load(), LOAD_TIMEOUT_MS, '数据加载超时（25 秒），请检查数据源或稍后重试');
    if (state.seq[key] !== seq || state.route !== primary) return;
    CACHE[key] = data;
    if (state.route === primary) {
      try {
        render(data);
      } catch (renderError) {
        console.error('页面渲染失败', renderError);
        setMain(errorCard(`页面渲染失败：${renderError.message}`));
      }
    }
  } catch (err) {
    if (err.status === 401) return;
    if (state.seq[key] !== seq || state.route !== primary) return;
    if (cached && !forced) {
      try {
        render(cached);
      } catch (renderError) {
        setMain(errorCard(`页面渲染失败：${renderError.message}`));
      }
      prependError(err.message);
    } else {
      setMain(errorCard(err.message));
    }
    if (!auto) toast(err.message, 'error');
  } finally {
    state.pending -= 1;
  }
}

/* ------------------------------ 图表与导出 ------------------------------
 * 图表全部用内联 SVG 画，不引入任何图表库（网关要能离线交付）：
 *   - 颜色与字体写成属性/内联样式，导出 PNG 时不会丢样式；
 *   - 每张图都能「下载图片」(PNG) 与「导出 CSV」，导出的是同一份数据，
 *     方便把体验问题直接贴进周报或故障复盘。
 */
const CHART_COLORS = {
  cyan: '#38bdf8', teal: '#22d3c5', amber: '#f5b544', red: '#f2555a',
  violet: '#8b7cf6', green: '#37d399', blue: '#7dd3fc', pink: '#f472b6',
};
const CHART_PALETTE = [CHART_COLORS.cyan, CHART_COLORS.teal, CHART_COLORS.amber, CHART_COLORS.violet, CHART_COLORS.green];
const CHART_W = 1100;
const CHART_BG = '#0b1220';

/** 导出 PNG 时把 CSS 类补进 SVG，脱离页面样式也能正确渲染 */
const CHART_INLINE_STYLE = `<style>
  text{font-family:"Segoe UI","Microsoft YaHei",system-ui,sans-serif}
  .grid-line{stroke:rgba(120,160,255,.12);stroke-width:1}
  .axis-line{stroke:rgba(120,160,255,.20);stroke-width:1}
  .axis-label{fill:#6d7c98;font-size:10px}
  .bar-rect{opacity:.9}
  .chart-legend{font-size:10.5px;fill:#93a4bf}
</style>`;

function axisText(x, y, content, { anchor = 'start', size = 10, fill = '#6d7c98', weight = 400 } = {}) {
  return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${anchor}" font-size="${size}" font-weight="${weight}" fill="${fill}">${esc(content)}</text>`;
}

function legendSvg(series, width) {
  let x = 12;
  return series
    .map((item, index) => {
      const color = item.color || CHART_PALETTE[index % CHART_PALETTE.length];
      const label = item.name;
      const block = `<g><rect x="${x}" y="8" width="9" height="9" rx="2" fill="${color}"></rect>${axisText(x + 14, 16, label, { size: 10.5, fill: '#93a4bf' })}</g>`;
      x += 34 + String(label).length * 7.2;
      return x > width - 60 ? '' : block;
    })
    .join('');
}

/**
 * 折线图（同一单位的多条序列，支持 null 断点）
 * @param {{series: Array<{name: string, color?: string, values: Array<number|null>}>, labels: string[], height?: number, yFormat?: (v:number)=>string, unit?: string, aria?: string}} spec
 */
/**
 * 轴上限：用 P90 而不是最大值。
 * 一条 20 分钟的异常请求就能把 y 轴拉到几十万毫秒，其余点会被压成一条直线——
 * 这种图看起来"全是平的"，比没有图更误导。
 */
function robustPeak(values) {
  const list = values.filter((v) => v !== null && v !== undefined && Number.isFinite(Number(v))).map(Number).sort((a, b) => a - b);
  if (list.length === 0) return 1;
  const index = Math.min(list.length - 1, Math.floor((list.length - 1) * 0.9));
  return Math.max(1, Math.max(list[index], list[list.length - 1] * 0.35));
}

function lineChartSvg({ series, labels, height = 220, width = CHART_W, yFormat = (v) => fmtNum(v, 0), unit = '', aria = '趋势图' }) {
  const H = height;
  const W = width;
  const pad = { l: 54, r: 16, t: 30, b: 26 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const flat = series.flatMap((item) => item.values || []);
  const peak = robustPeak(flat);
  const step = niceStep((peak * 1.12) / 4);
  const top = step * 4;
  const n = labels.length;
  const xAt = (i) => pad.l + (n <= 1 ? plotW / 2 : (i * plotW) / (n - 1));
  const yAt = (v) => pad.t + plotH * (1 - Math.min(1, Math.max(0, Number(v) || 0) / top));

  let grid = '';
  for (let i = 0; i <= 4; i += 1) {
    const value = (top / 4) * i;
    const y = yAt(value);
    grid += `<line class="grid-line" x1="${pad.l}" y1="${y.toFixed(1)}" x2="${W - pad.r}" y2="${y.toFixed(1)}"></line>`;
    grid += axisText(pad.l - 8, y + 3.5, yFormat(value), { anchor: 'end' });
  }

  const maxLabels = Math.max(3, Math.min(9, Math.floor(plotW / 88)));
  const stepX = Math.max(1, Math.ceil(n / maxLabels));
  let xLabels = '';
  for (let i = 0; i < n; i += stepX) {
    const anchor = i === 0 ? 'start' : i >= n - 2 ? 'end' : 'middle';
    xLabels += axisText(xAt(i), H - 8, labels[i], { anchor });
  }

  const paths = series.map((item, index) => {
    const color = item.color || CHART_PALETTE[index % CHART_PALETTE.length];
    let d = '';
    let pen = false;
    (item.values || []).forEach((value, i) => {
      if (value === null || value === undefined || !Number.isFinite(Number(value))) {
        pen = false;
        return;
      }
      d += `${pen ? ' L' : ' M'} ${xAt(i).toFixed(1)} ${yAt(value).toFixed(1)}`;
      pen = true;
    });
    return `<path d="${d.trim()}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></path>`;
  }).join('');

  const dots = series.map((item, index) => {
    const color = item.color || CHART_PALETTE[index % CHART_PALETTE.length];
    return (item.values || []).map((value, i) => (value === null || value === undefined
      ? ''
      : `<circle cx="${xAt(i).toFixed(1)}" cy="${yAt(value).toFixed(1)}" r="2.6" fill="#0b1220" stroke="${color}" stroke-width="1.6"></circle>`)).join('');
  }).join('');

  const svg = `<svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(aria)}"
      data-pad-l="${pad.l}" data-plot-w="${plotW}" data-n="${n}" data-w="${W}" data-top="${top}" data-height="${H}" data-unit="${esc(unit)}">
    ${CHART_INLINE_STYLE}
    ${legendSvg(series, W)}
    ${grid}
    <line class="axis-line" x1="${pad.l}" y1="${pad.t + plotH}" x2="${W - pad.r}" y2="${pad.t + plotH}"></line>
    ${paths}
    ${dots}
    ${xLabels}
  </svg>`;
  return svg;
}

/** 柱状图（按时间桶，单序列） */
function columnChartSvg({ items, height = 200, width = CHART_W, valueFormat = (v) => fmtInt(v), color = CHART_COLORS.cyan, aria = '柱状图' }) {
  const H = height;
  const W = width;
  const pad = { l: 46, r: 14, t: 24, b: 26 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const n = items.length;
  const peak = robustPeak(items.map((item) => num(item.value)));
  const step = niceStep((peak * 1.1) / 4);
  const top = step * 4;
  const slot = n > 0 ? plotW / n : plotW;
  const barW = Math.max(2, Math.min(26, slot * 0.62));
  const yAt = (v) => pad.t + plotH * (1 - Math.min(1, Math.max(0, num(v)) / top));

  let grid = '';
  for (let i = 0; i <= 4; i += 1) {
    const value = (top / 4) * i;
    const y = yAt(value);
    grid += `<line class="grid-line" x1="${pad.l}" y1="${y.toFixed(1)}" x2="${W - pad.r}" y2="${y.toFixed(1)}"></line>`;
    grid += axisText(pad.l - 8, y + 3.5, valueFormat(value), { anchor: 'end' });
  }

  const bars = items.map((item, i) => {
    const x = pad.l + slot * i + (slot - barW) / 2;
    const y = yAt(item.value);
    const h = Math.max(1, pad.t + plotH - y);
    const fill = item.color || color;
    return `<g><title>${esc(item.label)} · ${esc(valueFormat(item.value))}</title>
      <rect class="bar-rect" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="2" fill="${fill}"></rect></g>`;
  }).join('');

  const maxLabels = Math.max(3, Math.min(10, Math.floor(plotW / 78)));
  const stepX = Math.max(1, Math.ceil(n / maxLabels));
  let xLabels = '';
  for (let i = 0; i < n; i += stepX) {
    const anchor = i === 0 ? 'start' : i >= n - 2 ? 'end' : 'middle';
    xLabels += axisText(pad.l + slot * i + slot / 2, H - 8, items[i].label, { anchor });
  }

  return `<svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(aria)}"
      data-pad-l="${pad.l}" data-plot-w="${plotW}" data-n="${n}" data-w="${W}" data-top="${top}" data-height="${H}">
    ${CHART_INLINE_STYLE}
    ${grid}
    <line class="axis-line" x1="${pad.l}" y1="${pad.t + plotH}" x2="${W - pad.r}" y2="${pad.t + plotH}"></line>
    ${bars}
    ${xLabels}
  </svg>`;
}

/** 横向条形图（维度对比：模型 / 服务 / 服务器 …） */
function barChartSvg({ items, width = CHART_W, valueFormat = (v) => fmtNum(v, 0), color = CHART_COLORS.cyan, labelWidth = 168, aria = '维度对比' }) {
  const W = width;
  const rowH = 30;
  const H = Math.max(rowH + 10, items.length * rowH + 10);
  const pad = { l: 8, r: 76, t: 6, b: 4 };
  const plotW = W - pad.l - pad.r - labelWidth;
  const peak = Math.max(1, ...items.map((item) => num(item.value)));
  const rows = items.map((item, i) => {
    const y = pad.t + i * rowH;
    const width = Math.max(2, (num(item.value) / peak) * plotW);
    const fill = item.color || color;
    return `<g><title>${esc(item.label)} · ${esc(valueFormat(item.value))}</title>
      <text x="${pad.l}" y="${(y + 18).toFixed(1)}" font-size="11.5" fill="#dbe4f5">${esc(item.label)}</text>
      <rect x="${(pad.l + labelWidth).toFixed(1)}" y="${(y + 6).toFixed(1)}" width="${plotW.toFixed(1)}" height="14" rx="3" fill="rgba(120,160,255,.08)"></rect>
      <rect x="${(pad.l + labelWidth).toFixed(1)}" y="${(y + 6).toFixed(1)}" width="${width.toFixed(1)}" height="14" rx="3" fill="${fill}" opacity=".9"></rect>
      <text x="${(pad.l + labelWidth + plotW + 8).toFixed(1)}" y="${(y + 18).toFixed(1)}" font-size="11" fill="#93a4bf">${esc(valueFormat(item.value))}</text>
    </g>`;
  }).join('');
  return `<svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(aria)}">${CHART_INLINE_STYLE}${rows}</svg>`;
}

/** 给折线/柱状图挂上悬停提示（坐标换算用 SVG 上的 data-*，不依赖布局） */
function bindChartHover(box, labels, rowsFor) {
  const svg = box.querySelector('svg');
  if (!svg) return;
  const tip = box.querySelector('.chart-tip');
  if (!tip) return;
  const n = Number(svg.dataset.n || 0);
  const padL = Number(svg.dataset.padL || 54);
  const plotW = Number(svg.dataset.plotW || 600);
  if (n <= 0) return;
  const move = (event) => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = (Number(svg.dataset.w) || CHART_W) / rect.width;
    const px = (event.clientX - rect.left) * ratio;
    const index = Math.max(0, Math.min(n - 1, Math.round(((px - padL) / (plotW || 1)) * (n - 1))));
    const rows = rowsFor(index);
    if (!rows) return;
    tip.hidden = false;
    tip.innerHTML = `<div class="tip-title">${esc(labels[index])}</div>${rows}`;
    const boxRect = box.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left = event.clientX - boxRect.left + 14;
    let topPos = event.clientY - boxRect.top - 10;
    if (left + tw > boxRect.width - 6) left = event.clientX - boxRect.left - tw - 14;
    if (left < 6) left = 6;
    if (topPos + th > boxRect.height - 4) topPos = boxRect.height - th - 4;
    if (topPos < 4) topPos = 4;
    tip.style.left = `${left}px`;
    tip.style.top = `${topPos}px`;
  };
  svg.addEventListener('mousemove', move);
  svg.addEventListener('mouseleave', () => { tip.hidden = true; });
}

function chartBox(svg) {
  return `<div class="chart-inner">${svg}<div class="chart-tip" hidden></div></div>`;
}

/* ------------------------------ 导出 ------------------------------ */

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/**
 * 把页面里的 SVG 图表导出为 PNG（2 倍分辨率，深色底）。
 * 用 canvas 而不是截图 API：不依赖浏览器扩展，CSP 也允许 data: 图片。
 */
async function exportChartPng(box, filename, button) {
  const svg = box && box.querySelector('svg');
  if (!svg) {
    toast('当前没有可导出的图表', 'error');
    return;
  }
  if (button) button.disabled = true;
  try {
    const rect = svg.getBoundingClientRect();
    const width = Math.max(320, Math.round(rect.width || CHART_W));
    const viewBox = (svg.getAttribute('viewBox') || `0 0 ${CHART_W} 220`).split(/\s+/).map(Number);
    const logicalH = viewBox[3] || 220;
    const logicalW = viewBox[2] || CHART_W;
    const height = Math.round((width / logicalW) * logicalH);
    const clone = svg.cloneNode(true);
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('width', String(width));
    clone.setAttribute('height', String(height));
    const xml = new XMLSerializer().serializeToString(clone);
    const image = new Image();
    const loaded = new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('图表渲染失败，无法导出图片'));
      image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
    });
    await loaded;
    const scale = 2;
    const canvas = document.createElement('canvas');
    canvas.width = width * scale;
    canvas.height = height * scale;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = CHART_BG;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.drawImage(image, 0, 0, width, height);
    const blob = await new Promise((resolve) => canvas.toBlob((value) => resolve(value), 'image/png'));
    if (!blob) throw new Error('浏览器未生成图片数据');
    downloadBlob(blob, filename.endsWith('.png') ? filename : `${filename}.png`);
    toast('图片已开始下载', 'ok');
  } catch (err) {
    toast(err.message || '导出图片失败', 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

/** 导出 CSV（带 BOM，Excel 直接打开不乱码） */
function downloadCsv(rows, columns, filename) {
  const escape = (value) => {
    if (value === null || value === undefined) return '';
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = [columns.map((column) => escape(column.label)).join(',')];
  for (const row of rows) lines.push(columns.map((column) => escape(column.value(row))).join(','));
  const blob = new Blob([`\uFEFF${lines.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
  downloadBlob(blob, filename.endsWith('.csv') ? filename : `${filename}.csv`);
  toast(`已导出 ${rows.length} 行 CSV`, 'ok');
}

/** 图表卡片：标题 + 提示 + 下载图片 / 导出 CSV */
function chartCard({ title, hint, bodyId, actions = '', legend = '' }) {
  return `<section class="card chart-card">
    <div class="card-head">
      <div><h2 class="card-title">${esc(title)}</h2>${hint ? `<p class="card-hint">${hint}</p>` : ''}</div>
      <div class="row gap-8">${legend}${actions}</div>
    </div>
    <div id="${esc(bodyId)}" class="chart-wrap"></div>
  </section>`;
}

function chartActions(kind, label = '下载图片') {
  return `<button type="button" class="btn btn-ghost btn-sm" data-action="chart-png" data-chart="${esc(kind)}">${iconSvg('download', 13)} ${esc(label)}</button>
    <button type="button" class="btn btn-ghost btn-sm" data-action="chart-csv" data-chart="${esc(kind)}">${iconSvg('download', 13)} 导出 CSV</button>`;
}

const dayStamp = () => new Date().toISOString().slice(0, 10);

/**
 * 数据源清单：看板每个页面都能切数据源。
 * 30 秒内复用，避免每次翻页都探测一遍远端端口。
 */
async function loadSources() {
  if (state.sources.length > 0 && Date.now() - state.sourcesAt < 30_000) return state.sources;
  try {
    const payload = await api('/data/sources?probe=1');
    state.sources = payload.sources || [];
    state.sourcesAt = Date.now();
    if (!state.dataSourceId && payload.defaultId) state.defaultSourceId = payload.defaultId;
  } catch (err) {
    if (err.status === 401) throw err;
    state.sources = state.sources || [];
  }
  return state.sources;
}

/**
 * 图表 CSV 导出：导的就是图上那份数据。
 * 一旦数据源降级（rows 为空），这里会提示而不是导出空文件。
 */
function exportChartCsv(kind) {
  const experience = state.last.experience;
  const usage = state.last.usage;
  if (kind === 'exp-requests') {
    if (!experience || !(experience.series || []).length) { toast('当前没有可导出的趋势数据', 'error'); return; }
    downloadCsv(experience.series, [
      { label: '时间桶', value: (row) => row.bucket },
      { label: '请求数', value: (row) => row.requests },
      { label: '成功', value: (row) => row.successes },
      { label: '失败', value: (row) => row.failures },
      { label: '取消', value: (row) => row.cancelled },
      { label: '成功率', value: (row) => row.successRate },
      { label: '输出Token', value: (row) => row.outputTokens },
    ], `experience-requests-${dayStamp()}.csv`);
    return;
  }
  if (kind === 'exp-latency') {
    if (!experience || !(experience.series || []).length) { toast('当前没有可导出的时延数据', 'error'); return; }
    downloadCsv(experience.series, [
      { label: '时间桶', value: (row) => row.bucket },
      { label: 'TTFT_P50_ms', value: (row) => row.ttft?.p50 },
      { label: 'TTFT_P95_ms', value: (row) => row.ttft?.p95 },
      { label: 'TTFT_样本', value: (row) => row.ttft?.n },
      { label: 'ITL_P95_ms', value: (row) => row.itl?.p95 },
      { label: 'ITL_样本', value: (row) => row.itl?.n },
      { label: '端到端_P95_ms', value: (row) => row.e2e?.p95 },
      { label: '端到端_样本', value: (row) => row.e2e?.n },
      { label: '客户端TTFB_P95_ms', value: (row) => row.clientTtfb?.p95 },
    ], `experience-latency-${dayStamp()}.csv`);
    return;
  }
  if (kind === 'exp-itl') {
    if (!experience || !(experience.series || []).length) { toast('当前没有可导出的 ITL 数据', 'error'); return; }
    downloadCsv(experience.series, [
      { label: '时间桶', value: (row) => row.bucket },
      { label: 'ITL_P50_ms', value: (row) => row.itl?.p50 },
      { label: 'ITL_P95_ms', value: (row) => row.itl?.p95 },
      { label: 'ITL_样本', value: (row) => row.itl?.n },
      { label: '请求数', value: (row) => row.requests },
    ], `experience-itl-${dayStamp()}.csv`);
    return;
  }
  if (kind === 'exp-dim') {
    if (!experience) { toast('当前没有可导出的维度数据', 'error'); return; }
    const dimension = state.experience.dimension || 'model';
    const rows = (experience.breakdowns || {})[dimension] || [];
    if (rows.length === 0) { toast('当前维度没有数据', 'error'); return; }
    downloadCsv(rows, [
      { label: '维度', value: () => dimension },
      { label: '标识', value: (row) => row.key },
      { label: '名称', value: (row) => row.name },
      { label: '请求数', value: (row) => row.requests },
      { label: '成功', value: (row) => row.successes },
      { label: '失败', value: (row) => row.failures },
      { label: '成功率', value: (row) => row.successRate },
      { label: 'TTFT_P50_ms', value: (row) => row.ttft?.p50 },
      { label: 'TTFT_P95_ms', value: (row) => row.ttft?.p95 },
      { label: 'TTFT_样本', value: (row) => row.ttft?.n },
      { label: 'ITL_P95_ms', value: (row) => row.itl?.p95 },
      { label: 'ITL_样本', value: (row) => row.itl?.n },
      { label: '端到端_P95_ms', value: (row) => row.e2e?.p95 },
      { label: '客户端TTFB_P95_ms', value: (row) => row.clientTtfb?.p95 },
      { label: '输出Token', value: (row) => row.outputTokens },
    ], `experience-${dimension}-${dayStamp()}.csv`);
    return;
  }
  if (kind === 'usage-trend') {
    if (!usage || !(usage.series || []).length) { toast('当前没有可导出的趋势数据', 'error'); return; }
    downloadCsv(usage.series, [
      { label: '时间桶', value: (row) => row.bucket },
      { label: '输入Token', value: (row) => row.inputTokens },
      { label: '输出Token', value: (row) => row.outputTokens },
      { label: '缓存Token', value: (row) => row.cachedTokens },
      { label: '请求数', value: (row) => row.requests },
    ], `usage-trend-${dayStamp()}.csv`);
    return;
  }
  if (kind === 'usage-top') {
    if (!usage || !(usage.rows || []).length) { toast('当前没有可导出的分组数据', 'error'); return; }
    downloadCsv(usage.rows, [
      { label: '分组', value: (row) => row.key },
      { label: '名称', value: (row) => row.name },
      { label: '请求数', value: (row) => row.requests },
      { label: '输入Token', value: (row) => row.inputTokens },
      { label: '输出Token', value: (row) => row.outputTokens },
      { label: '合计Token', value: (row) => row.totalTokens },
      { label: '平均TTFT_ms', value: (row) => row.avgTtftMs },
      { label: '成功率', value: (row) => (row.requests ? row.successes / row.requests : null) },
    ], `usage-${state.usageGroup}-${dayStamp()}.csv`);
    return;
  }
  toast('未知的导出类型', 'error');
}

/** 导出当前体验视图：汇总 + 所有维度明细，一个文件摊平 */
function exportExperienceView() {
  const data = state.last.experience;
  if (!data) { toast('页面还没加载完', 'error'); return; }
  const rows = [];
  const summary = data.summary || {};
  rows.push({
    dimension: 'summary', key: 'total', name: '合计', requests: summary.requests,
    successRate: summary.successRate, ttft_p50: summary.ttft?.p50, ttft_p95: summary.ttft?.p95,
    ttft_n: summary.ttft?.n, itl_p95: summary.itl?.p95, itl_n: summary.itl?.n,
    e2e_p95: summary.e2e?.p95, client_ttfb_p95: summary.clientTtfb?.p95,
  });
  for (const [dimension, list] of Object.entries(data.breakdowns || {})) {
    for (const row of list) {
      rows.push({
        dimension, key: row.key, name: row.name, requests: row.requests,
        successRate: row.successRate, ttft_p50: row.ttft?.p50, ttft_p95: row.ttft?.p95,
        ttft_n: row.ttft?.n, itl_p95: row.itl?.p95, itl_n: row.itl?.n,
        e2e_p95: row.e2e?.p95, client_ttfb_p95: row.clientTtfb?.p95,
      });
    }
  }
  downloadCsv(rows, [
    { label: '维度', value: (row) => row.dimension },
    { label: '标识', value: (row) => row.key },
    { label: '名称', value: (row) => row.name },
    { label: '请求数', value: (row) => row.requests },
    { label: '成功率', value: (row) => row.successRate },
    { label: 'TTFT_P50_ms', value: (row) => row.ttft_p50 },
    { label: 'TTFT_P95_ms', value: (row) => row.ttft_p95 },
    { label: 'TTFT_样本', value: (row) => row.ttft_n },
    { label: 'ITL_P95_ms', value: (row) => row.itl_p95 },
    { label: 'ITL_样本', value: (row) => row.itl_n },
    { label: '端到端_P95_ms', value: (row) => row.e2e_p95 },
    { label: '客户端TTFB_P95_ms', value: (row) => row.client_ttfb_p95 },
  ], `experience-view-${dayStamp()}.csv`);
}



const ovKey = () => `overview:${state.window}`;

function sparkline(values, color = 'rgba(56,189,248,.75)') {
  const vals = (values || []).map((v) => num(v));
  if (vals.length < 2) return '<div class="spark"></div>';
  const max = Math.max(...vals);
  const min = Math.min(...vals);
  const span = max - min || 1;
  const points = vals
    .map((v, i) => {
      const x = (i / (vals.length - 1)) * 100;
      const y = 26 - ((v - min) / span) * 22;
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(' ');
  return `<svg class="spark" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true" style="color:${color}">
    <polyline points="${points}" fill="none" stroke="currentColor" stroke-width="1.6" vector-effect="non-scaling-stroke" />
  </svg>`;
}

function kpiCard({ label, value, unit, sub, spark, tone = 'cyan', windowLabel }) {
  return `<article class="card kpi" data-tone="${tone}">
    <div class="kpi-top">
      <span class="kpi-label">${esc(label)}</span>
      <span class="kpi-unit">${esc(windowLabel || state.window)}${unit ? ` · ${esc(unit)}` : ''}</span>
    </div>
    <div class="kpi-value">${value}</div>
    <div class="kpi-sub">${sub}</div>
    ${spark || ''}
  </article>`;
}

function slaMetricLine(label, actual, target, ok, ratio) {
  return `<div class="sla-metric">
    <div class="metric-line"><span>${esc(label)}</span><span><b>${actual}</b> <span class="target">/ ${target}</span></span></div>
    <div class="bar ${ok ? '' : 'over'}"><i style="width:${safeWidth(ratio)}"></i></div>
  </div>`;
}

function overviewSlaHtml(sla) {
  if (!sla.length) {
    return emptyState({
      title: '尚未配置 SLA 策略',
      desc: '配置全局或业务级成功率与 P95 时延目标后，这里会给出达标评估。',
      actionHtml: '<a class="btn btn-sm btn-primary" href="#/sla">配置 SLA</a>',
      icon: 'sla',
    });
  }
  return `<div class="sla-list">${sla
    .map((item) => {
      const status = item.status === 'met' ? 'met' : item.status === 'breached' ? 'breached' : 'no_data';
      const statusText = status === 'met' ? '达标' : status === 'breached' ? '未达标' : '无数据';
      const sr = num(item.successRate);
      const srTarget = num(item.targetSuccessRate);
      const ttft = num(item.p95TtftMs);
      const ttftTarget = num(item.targetTtftP95Ms);
      return `<div class="sla-item">
        <div class="sla-item-head">
          <div style="min-width:0">
            <div class="sla-name">${text(item.name)}</div>
            <div class="sla-scope">${esc(item.scopeType || 'global')} · ${esc(item.scopeId || '*')} · ${fmtInt(item.requests)} 次</div>
          </div>
          <span class="pill pill-${status === 'no_data' ? 'no_data' : status}">${statusText}</span>
        </div>
        <div class="sla-metrics">
          ${slaMetricLine('成功率', fmtPct(sr), fmtPct(srTarget), sr >= srTarget, srTarget ? sr / srTarget : 1)}
          ${slaMetricLine('P95 TTFT', fmtMs(ttft), fmtMs(ttftTarget), ttft <= ttftTarget, ttftTarget ? ttft / ttftTarget : 1)}
        </div>
      </div>`;
    })
    .join('')}</div>`;
}

function overviewModelsTable(models) {
  if (!models.length) {
    return emptyState({
      title: '尚未注册逻辑模型',
      desc: '登记对外逻辑模型 ID 与后端推理端点后，这里会展示服务健康与性能。',
      actionHtml: '<a class="btn btn-sm btn-primary" href="#/models">去登记模型</a>',
      icon: 'models',
    });
  }
  return `<div class="table-wrap">
    <table class="table compact">
      <thead><tr><th>逻辑模型</th><th>健康</th><th class="num">请求</th><th class="num">成功率</th><th class="num">P95 TTFT</th><th>最近调用</th></tr></thead>
      <tbody>${models
        .map(
          (m) => `<tr>
        <td><span class="mono">${text(m.id)}</span></td>
        <td>${healthPill(m.health)}</td>
        <td class="num">${fmtInt(m.requests)}</td>
        <td class="num">${fmtPct(m.successRate)}</td>
        <td class="num">${fmtMs(m.p95TtftMs)}</td>
        <td class="nowrap small dim">${fmtTime(m.lastSeenAt)}</td>
      </tr>`,
        )
        .join('')}</tbody>
    </table>
  </div>`;
}

function overviewHtml(d) {
  const k = d.kpis || {};
  const win = d.window || {};
  const series = d.series || [];
  const businesses = (d.breakdowns && d.breakdowns.businesses) || [];
  const seed = num(d.dataSource && d.dataSource.seed);
  const hour = win.bucket === 'hour';
  const actions = `<a class="btn btn-sm" href="#/logs">${iconSvg('logs', 13)} 查看流水</a>`;
  const note = seed > 0 ? `<span class="head-note amber">${iconSvg('info', 13)} 含演示数据 ${fmtInt(seed)} 条</span>` : '';
  return [
    pageHead({ title: '运行态势总览', sub: windowSub(win, `<span>生成于 ${fmtTime(d.generatedAt)}</span>`), actions, note }),
    `<div class="kpi-grid">
      ${kpiCard({
        label: '总请求数',
        value: fmtInt(k.requests),
        unit: '次',
        tone: 'cyan',
        windowLabel: win.label,
        sub: `<span>成功 <b>${fmtInt(k.successes)}</b></span><span>失败 <b>${fmtInt(k.failures)}</b></span><span>取消 <b>${fmtInt(k.cancelled)}</b></span>`,
        spark: sparkline(series.map((s) => s.requests), 'rgba(56,189,248,.7)'),
      })}
      ${kpiCard({
        label: '总 Token',
        value: fmtCompact(k.totalTokens),
        unit: 'tokens',
        tone: 'teal',
        windowLabel: win.label,
        sub: `<span>输入 <b>${fmtCompact(k.inputTokens)}</b></span><span>输出 <b>${fmtCompact(k.outputTokens)}</b></span><span>缓存 <b>${fmtCompact(k.cachedTokens)}</b></span>`,
        spark: sparkline(series.map((s) => num(s.inputTokens) + num(s.outputTokens)), 'rgba(34,211,197,.7)'),
      })}
      ${kpiCard({
        label: '服务成功率',
        value: fmtPct(k.successRate),
        unit: 'success',
        tone: 'green',
        windowLabel: win.label,
        sub: `<span>P95 时延 <b>${fmtMs(k.p95LatencyMs)}</b></span><span>吞吐 <b>${fmtNum(k.throughputTps, 2)}</b> tok/s</span>`,
        spark: sparkline(series.map((s) => (num(s.requests) ? num(s.successes) / num(s.requests) : 0)), 'rgba(55,211,153,.7)'),
      })}
      ${kpiCard({
        label: 'P95 TTFT',
        value: fmtMs(k.p95TtftMs),
        unit: '首 token',
        tone: 'amber',
        windowLabel: win.label,
        sub: `<span>平均 TTFT <b>${fmtMs(k.avgTtftMs)}</b></span><span>P95 TPOT <b>${fmtMs(k.p95TpotMs)}</b></span>`,
        spark: sparkline(series.map((s) => s.avgTtftMs), 'rgba(245,181,68,.7)'),
      })}
    </div>`,
    `<div class="grid grid-2">
      <section class="card">
        <div class="card-head">
          <div>
            <h2 class="card-title">Token 吞吐</h2>
            <p class="card-hint">按${hour ? '小时' : '天'}聚合 · 悬停查看分桶明细</p>
          </div>
          <div class="legend">
            <span class="legend-item"><i class="swatch in"></i>输入 Token</span>
            <span class="legend-item"><i class="swatch out"></i>输出 Token</span>
          </div>
        </div>
        <div id="trend" class="chart-wrap"></div>
      </section>
      <section class="card donut-card">
        <div class="card-head">
          <div>
            <h2 class="card-title">业务 Token 占比</h2>
            <p class="card-hint">按业务（business）聚合的 Token 结构</p>
          </div>
        </div>
        ${donutHtml(businesses, k.totalTokens)}
        ${donutFooter(businesses, k)}
      </section>
    </div>`,
    `<div class="grid grid-2">
      <section class="card">
        <div class="card-head">
          <div><h2 class="card-title">模型服务状态</h2><p class="card-hint">当前窗口内各逻辑模型的调用与性能</p></div>
          <a class="btn btn-sm btn-ghost" href="#/models">管理模型</a>
        </div>
        ${overviewModelsTable(d.models || [])}
      </section>
      <section class="card">
        <div class="card-head">
          <div><h2 class="card-title">SLA 达标摘要</h2><p class="card-hint">实际值 / 目标值</p></div>
          <a class="btn btn-sm btn-ghost" href="#/sla">全部策略</a>
        </div>
        ${overviewSlaHtml(d.sla || [])}
      </section>
    </div>`,
    `<section class="card stat-strip">
      <div class="stat"><span class="stat-label">平均 TTFT</span><span class="stat-value">${fmtMs(k.avgTtftMs)}</span></div>
      <div class="stat"><span class="stat-label">平均 TPOT</span><span class="stat-value">${fmtMs(k.avgTpotMs)}</span></div>
      <div class="stat"><span class="stat-label">平均时延</span><span class="stat-value">${fmtMs(k.avgLatencyMs)}</span></div>
      <div class="stat"><span class="stat-label">P95 时延</span><span class="stat-value">${fmtMs(k.p95LatencyMs)}</span></div>
      <div class="stat"><span class="stat-label">吞吐</span><span class="stat-value">${fmtNum(k.throughputTps, 2)}<small>tok/s</small></span></div>
      <div class="stat"><span class="stat-label">成本</span><span class="stat-value">${fmtCost(k.costUsd)}</span></div>
    </section>`,
  ].join('');
}

async function renderOverview(opts = {}) {
  const key = ovKey();
  await runPage(key, {
    skeleton: () => skeletonPage({ kpis: 4, chart: true, rows: 3 }),
    load: () => api(`/overview${qs({ window: state.window })}`),
    auto: !!opts.auto,
    render: (d) => {
      if (d.profile) state.profile = d.profile;
      if (d.dataSource) state.dataSource = d.dataSource;
      renderSidebar();
      renderTopbar();
      setMain(overviewHtml(d));
      drawTrend(d.series || [], (d.window || {}).bucket);
    },
  });
}

/* ------------------------------ 图表：Token 吞吐 ------------------------------ */
function niceStep(value) {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(value)));
  const f = value / exp;
  const steps = [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10];
  const n = steps.find((s) => f <= s) || 10;
  return n * exp;
}

/** 从桶标签推断粒度：YYYY-MM-DD 为天，ISO 时间戳为小时 */
function bucketOf(series) {
  const first = series && series.length ? String(series[0].bucket || '') : '';
  return first.length === 10 ? 'day' : 'hour';
}

/** 窗口跨度（毫秒）：后端不一定回传 spanMs，用 from/to 现算 */
function windowSpanMs(win) {
  if (!win || !win.from || !win.to) return 0;
  const span = Date.parse(win.to) - Date.parse(win.from);
  return Number.isFinite(span) && span > 0 ? span : 0;
}

/**
 * 趋势图横轴标签：按真实粒度格式化，而不是"小时/天"二选一。
 * 用量分析支持 5m / 30m / 6h / 1d 等任意粒度，用旧逻辑会把 6h 桶显示成 00:00。
 */
function trendBucketLabel(bucket, bucketSeconds, spanMs) {
  const raw = String(bucket || '');
  if (!raw) return '';
  if (raw.length === 10) return raw.slice(5); // YYYY-MM-DD → MM-DD
  return bucketAxisLabel(raw, bucketSeconds, spanMs);
}

function drawTrend(seriesRaw, bucket, opts = {}) {
  const box = document.getElementById(opts.id || 'trend');
  if (!box) return;
  const series = (seriesRaw || []).map((s) => ({
    bucket: s.bucket,
    input: num(s.inputTokens),
    output: num(s.outputTokens),
    requests: num(s.requests),
  }));
  const bucketSeconds = Number(opts.bucketSeconds) || (bucket === 'day' ? 86_400 : 3600);
  const spanMs = Number(opts.spanMs) || 0;
  const labelOf = (value) => trendBucketLabel(value, bucketSeconds, spanMs);
  if (!series.length) {
    box.innerHTML = `<div class="chart-empty">${iconSvg('chart', 22)}<span>${esc(opts.emptyText || '该窗口内暂无 Token 数据')}</span></div>`;
    return;
  }

  const W = Math.max(360, Math.round(box.clientWidth || 720));
  const H = opts.height || 280;
  const pad = { l: 54, r: 16, t: 18, b: 32 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const peak = Math.max(1, ...series.map((s) => Math.max(s.input, s.output)));
  const step = niceStep((peak * 1.08) / 4);
  const top = step * 4;
  const xAt = (i) => pad.l + (series.length === 1 ? plotW / 2 : (i * plotW) / (series.length - 1));
  const yAt = (v) => pad.t + plotH * (1 - v / top);
  const baseY = pad.t + plotH;

  const linePoints = (key) => series.map((s, i) => `${xAt(i).toFixed(1)},${yAt(s[key]).toFixed(1)}`).join(' ');
  const areaPath = (key) =>
    `M ${xAt(0).toFixed(1)} ${baseY.toFixed(1)} L ${series.map((s, i) => `${xAt(i).toFixed(1)} ${yAt(s[key]).toFixed(1)}`).join(' L ')} L ${xAt(series.length - 1).toFixed(1)} ${baseY.toFixed(1)} Z`;

  let grid = '';
  let yLabels = '';
  for (let i = 0; i <= 4; i += 1) {
    const v = (top / 4) * i;
    const y = yAt(v);
    grid += `<line x1="${pad.l}" y1="${y.toFixed(1)}" x2="${W - pad.r}" y2="${y.toFixed(1)}" class="grid-line" />`;
    yLabels += `<text x="${pad.l - 10}" y="${(y + 3.5).toFixed(1)}" class="axis-label" text-anchor="end">${esc(fmtCompact(v))}</text>`;
  }

  // x 轴标签：按可用宽度控制数量，并避免末尾两个标签挤在一起
  const maxLabels = Math.max(4, Math.min(9, Math.floor(plotW / 82)));
  const stepX = Math.max(1, Math.ceil(series.length / maxLabels));
  const wanted = [];
  for (let i = 0; i < series.length; i += stepX) wanted.push(i);
  if (wanted[wanted.length - 1] !== series.length - 1) wanted.push(series.length - 1);
  const labelIdx = wanted.filter((idx, k) => k === 0 || Math.abs(xAt(idx) - xAt(wanted[k - 1])) >= 58);
  let xLabels = '';
  labelIdx.forEach((idx) => {
    const anchor = idx === 0 ? 'start' : idx === series.length - 1 ? 'end' : 'middle';
    xLabels += `<text x="${xAt(idx).toFixed(1)}" y="${H - 10}" class="axis-label" text-anchor="${anchor}">${esc(labelOf(series[idx].bucket))}</text>`;
  });

  const svg = `<svg class="chart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Token 吞吐趋势图">
    <defs>
      <linearGradient id="grad-in" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.34" />
        <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.01" />
      </linearGradient>
      <linearGradient id="grad-out" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#22d3c5" stop-opacity="0.3" />
        <stop offset="100%" stop-color="#22d3c5" stop-opacity="0.01" />
      </linearGradient>
    </defs>
    ${grid}
    ${yLabels}
    <path class="area-in" d="${areaPath('input')}" />
    <path class="area-out" d="${areaPath('output')}" />
    <polyline class="series-in" points="${linePoints('input')}" />
    <polyline class="series-out" points="${linePoints('output')}" />
    <line class="guide" x1="0" y1="${pad.t}" x2="0" y2="${baseY}" opacity="0" />
    <circle class="hover-dot" r="4" stroke="#38bdf8" cx="0" cy="0" opacity="0" />
    <circle class="hover-dot" r="4" stroke="#22d3c5" cx="0" cy="0" opacity="0" />
    <line class="axis-line" x1="${pad.l}" y1="${baseY}" x2="${W - pad.r}" y2="${baseY}" />
    ${xLabels}
  </svg>`;

  box.innerHTML = `<div class="chart-inner">${svg}<div class="chart-tip" hidden></div></div>`;

  const svgEl = box.querySelector('svg');
  const tip = box.querySelector('.chart-tip');
  const guide = box.querySelector('.guide');
  const dots = box.querySelectorAll('.hover-dot');
  const [dotIn, dotOut] = dots;
  if (!svgEl || !tip || !guide) return;

  const move = (event) => {
    const rect = svgEl.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = W / rect.width;
    const px = (event.clientX - rect.left) * ratio;
    const step = series.length > 1 ? plotW / (series.length - 1) : plotW;
    let index = Math.round((px - pad.l) / (step || 1));
    index = Math.max(0, Math.min(series.length - 1, index));
    const s = series[index];
    const x = xAt(index);
    guide.setAttribute('x1', x.toFixed(1));
    guide.setAttribute('x2', x.toFixed(1));
    guide.setAttribute('opacity', '0.7');
    dotIn.setAttribute('cx', x.toFixed(1));
    dotIn.setAttribute('cy', yAt(s.input).toFixed(1));
    dotIn.setAttribute('opacity', '1');
    dotOut.setAttribute('cx', x.toFixed(1));
    dotOut.setAttribute('cy', yAt(s.output).toFixed(1));
    dotOut.setAttribute('opacity', '1');

    tip.hidden = false;
    tip.innerHTML = `<div class="tip-title">${esc(labelOf(s.bucket))}</div>
      <div class="tip-row"><span><i style="background:#38bdf8"></i>输入</span><b>${fmtInt(s.input)}</b></div>
      <div class="tip-row"><span><i style="background:#22d3c5"></i>输出</span><b>${fmtInt(s.output)}</b></div>
      <div class="tip-row"><span>合计</span><b>${fmtInt(s.input + s.output)}</b></div>
      <div class="tip-row"><span>请求</span><b>${fmtInt(s.requests)}</b></div>`;

    const boxRect = box.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    let left = event.clientX - boxRect.left + 14;
    let topPos = event.clientY - boxRect.top - 10;
    if (left + tw > boxRect.width - 6) left = event.clientX - boxRect.left - tw - 14;
    if (left < 6) left = 6;
    if (topPos + th > boxRect.height - 4) topPos = boxRect.height - th - 4;
    if (topPos < 4) topPos = 4;
    tip.style.left = `${left}px`;
    tip.style.top = `${topPos}px`;
  };

  const leave = () => {
    tip.hidden = true;
    guide.setAttribute('opacity', '0');
    dotIn.setAttribute('opacity', '0');
    dotOut.setAttribute('opacity', '0');
  };

  svgEl.addEventListener('mousemove', move);
  svgEl.addEventListener('mouseleave', leave);
}

/* ------------------------------ 图表：业务占比环 ------------------------------ */
function donutFooter(businesses, k) {
  const count = (businesses || []).filter((b) => num(b.totalTokens) > 0).length;
  const cached = num(k && k.cachedTokens);
  const input = num(k && k.inputTokens);
  return `<div class="donut-foot">
    <div><span>业务数</span><b>${fmtInt(count)}</b></div>
    <div><span>缓存 Token</span><b>${fmtCompact(cached)}</b></div>
    <div><span>缓存 / 输入</span><b>${input ? fmtPct(cached / input) : '—'}</b></div>
  </div>`;
}

function donutHtml(rows, totalTokens) {
  const items = (rows || []).filter((r) => num(r.totalTokens) > 0).slice(0, 8);
  const total = items.reduce((sum, r) => sum + num(r.totalTokens), 0) || num(totalTokens);
  if (!items.length || total <= 0) {
    return emptyState({ title: '暂无 Token 用量', desc: '该窗口内还没有业务调用记录。', icon: 'chart' });
  }
  const C = 2 * Math.PI * 54;
  let offset = 0;
  const segments = items
    .map((row, i) => {
      const value = num(row.totalTokens);
      const len = (value / total) * C;
      const color = DONUT_COLORS[i % DONUT_COLORS.length];
      const circle = `<circle class="donut-seg" cx="70" cy="70" r="54" fill="none" stroke="${color}" stroke-width="14"
        stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}"
        transform="rotate(-90 70 70)" />`;
      offset += len;
      return circle;
    })
    .join('');
  const legend = items
    .map((row, i) => {
      const value = num(row.totalTokens);
      const pct = (value / total) * 100;
      const color = DONUT_COLORS[i % DONUT_COLORS.length];
      return `<div class="donut-row">
        <span class="swatch" style="background:${color}"></span>
        <span class="name" title="${esc(row.name || row.key || '')}">${text(row.name || row.key)}</span>
        <span class="pct">${pct.toFixed(1)}%</span>
        <span class="val">${fmtCompact(value)}</span>
      </div>`;
    })
    .join('');

  return `<div class="donut-wrap">
    <svg class="donut-svg" viewBox="0 0 140 140" role="img" aria-label="业务 Token 占比">
      <circle cx="70" cy="70" r="54" fill="none" stroke="rgba(255,255,255,0.05)" stroke-width="14" />
      ${segments}
      <text class="donut-total" x="70" y="69" text-anchor="middle">${esc(fmtCompact(total))}</text>
      <text class="donut-label" x="70" y="84" text-anchor="middle">TOKENS</text>
    </svg>
    <div class="donut-legend">${legend}</div>
  </div>`;
}

/* ------------------------------ 用量分析 ------------------------------ */
/**
 * 用量分析（V0.13.3）
 *
 * 与「请求流水」「体验分析」共用同一张 request_logs：筛选条件、成功率口径、Token 求和
 * 方式完全一致，所以三页的数字可以互相核对。页面上的 KPI 和"合计"来自后端整窗口聚合，
 * 不是把表格前 N 行相加 —— 分组被 Top N 截断时，行求和会明显小于真实值。
 */
const USAGE_FIELD_MAP = {
  user_id: 'userId',
  business_id: 'businessId',
  model_id: 'modelId',
  service_id: 'serviceId',
  server_id: 'serverId',
};

/** 缓存键：窗口 + 分组 + 数据源 + 筛选 + 粒度 + 排序，任何一个变了都必须重新取数 */
function usageKey() {
  const f = state.usage || {};
  return `usage:${JSON.stringify([
    state.window,
    state.usageGroup,
    state.dataSourceId || '',
    f.bucket || '',
    f.metric || 'tokens',
    f.userId || '',
    f.businessId || '',
    f.modelId || '',
    f.serviceId || '',
    f.serverId || '',
  ])}`;
}

function usageFilterParams() {
  const f = state.usage || {};
  return {
    user_id: f.userId || undefined,
    business_id: f.businessId || undefined,
    model_id: f.modelId || undefined,
    service_id: f.serviceId || undefined,
    server_id: f.serverId || undefined,
  };
}

function syncUsageFilters(form) {
  if (!form) return;
  const fd = new FormData(form);
  const group = form.querySelector('[name="group_by"]');
  if (group) state.usageGroup = group.value;
  const source = form.querySelector('[name="source"]');
  state.dataSourceId = source ? source.value : state.dataSourceId;
  for (const [name, key] of Object.entries(USAGE_FIELD_MAP)) {
    state.usage[key] = String(fd.get(name) || '');
  }
}

function usageMetric() {
  return state.usage && state.usage.metric === 'requests' ? 'requests' : 'tokens';
}

function usageMetricValue(row) {
  return usageMetric() === 'requests' ? num(row.requests) : num(row.totalTokens);
}

function usageRowsSorted(rows) {
  return [...(rows || [])].sort((a, b) => usageMetricValue(b) - usageMetricValue(a));
}

function usageFilterBar(d, sources) {
  const f = state.usage || {};
  const options = (d && d.options) || state.options || {};
  const effectiveBucket = (d && d.window && d.window.bucket) || '1h';
  const field = (label, name, value, items, placeholder) => `<label class="field"><span>${esc(label)}</span>
    <select class="select" name="${esc(name)}" data-action="usage-filter">
      <option value="">${esc(placeholder)}</option>
      ${(items || []).map((item) => `<option value="${esc(item.id)}"${value === item.id ? ' selected' : ''}>${esc(item.name || item.id)}</option>`).join('')}
    </select>
  </label>`;
  return `<form class="filter-bar usage-filters" data-form="usage-filters">
    <label class="field"><span>分组维度</span>
      <select class="select" name="group_by" data-action="usage-filter">
        ${Object.entries(GROUP_TEXT)
          .map(([value, label]) => `<option value="${value}"${state.usageGroup === value ? ' selected' : ''}>按${esc(label)}</option>`)
          .join('')}
      </select>
    </label>
    ${field('用户', 'user_id', f.userId, options.users, '全部用户')}
    ${field('业务', 'business_id', f.businessId, options.businesses, '全部业务')}
    ${field('模型', 'model_id', f.modelId, options.models, '全部模型')}
    ${field('服务', 'service_id', f.serviceId, options.services, '全部服务')}
    ${field('服务器', 'server_id', f.serverId, options.servers, '全部服务器')}
    <label class="field"><span>时间粒度</span>
      <button type="button" class="btn btn-sm bucket-btn" data-action="usage-bucket-open" title="点击自定义时间粒度">
        ${iconSvg('clock', 13)} ${esc(f.bucket ? bucketText(f.bucket) : `自动 · ${effectiveBucket}`)} <span class="caret">▾</span>
      </button>
    </label>
    <label class="field"><span>数据源</span>
      <select class="select" name="source" data-action="usage-filter">
        <option value="">默认数据源</option>
        ${(sources || []).map((item) => `<option value="${esc(item.id)}"${state.dataSourceId === item.id ? ' selected' : ''}>${esc(item.label)}（${item.type === 'remote' ? '远端' : '本机'}${item.reachable === false ? ' · 不可用' : ''}）</option>`).join('')}
      </select>
    </label>
    <div class="row gap-8">
      <button type="submit" class="btn btn-sm btn-primary">${iconSvg('search', 13)} 查询</button>
      <button type="button" class="btn btn-sm btn-ghost" data-action="usage-reset">重置</button>
    </div>
  </form>`;
}

/** 总 Token：新结构用 totalTokens，老对端（≤V0.13.2）只有 tokens；两者都没有就回落到行求和 */
function usageTotalTokens(totals, rows) {
  const t = totals || {};
  if (t.totalTokens !== undefined && t.totalTokens !== null) return num(t.totalTokens);
  if (t.tokens !== undefined && t.tokens !== null) return num(t.tokens);
  return (rows || []).reduce((sum, row) => sum + num(row.totalTokens), 0);
}

function usageKpis(d) {
  const t = d.totals || {};
  const requests = num(t.requests);
  const failures = num(t.failures);
  const totalTokens = usageTotalTokens(t, d.rows);
  const rate = t.successRate === null || t.successRate === undefined
    ? (requests ? num(t.successes) / requests : null)
    : num(t.successRate);
  const ttft = t.ttft || {};
  return `<div class="kpi-grid usage-kpis">
    <div class="kpi" data-tone="cyan"><div class="kpi-top"><span class="kpi-label">窗口请求</span></div>
      <div class="kpi-value">${fmtInt(requests)}</div>
      <div class="kpi-sub">成功 ${fmtInt(t.successes)} · 失败 ${fmtInt(failures)} · 取消 ${fmtInt(t.cancelled)}</div></div>
    <div class="kpi" data-tone="teal"><div class="kpi-top"><span class="kpi-label">总 Token</span></div>
      <div class="kpi-value">${fmtCompact(totalTokens)}</div>
      <div class="kpi-sub">输入 ${fmtCompact(t.inputTokens)} · 输出 ${fmtCompact(t.outputTokens)} · 缓存 ${fmtCompact(t.cachedTokens)}</div></div>
    <div class="kpi" data-tone="green"><div class="kpi-top"><span class="kpi-label">成功率</span></div>
      <div class="kpi-value">${rate === null ? '—' : fmtPct(rate)}</div>
      <div class="kpi-sub">按请求数加权 · 失败含超时/上游错误</div></div>
    <div class="kpi" data-tone="amber"><div class="kpi-top"><span class="kpi-label">TTFT P95</span></div>
      <div class="kpi-value">${ttft.p95 === null || ttft.p95 === undefined ? '—' : fmtMs(ttft.p95)}</div>
      <div class="kpi-sub">P50 ${ttft.p50 === null || ttft.p50 === undefined ? '—' : fmtMs(ttft.p50)} · 样本 ${fmtInt(ttft.n)}</div></div>
    <div class="kpi" data-tone="violet"><div class="kpi-top"><span class="kpi-label">Token 吞吐</span></div>
      <div class="kpi-value">${fmtNum(num(t.throughputTps), 1)}<span class="kpi-unit"> tok/s</span></div>
      <div class="kpi-sub">平均每次 ${fmtCompact(num(t.avgTokensPerRequest))} Token</div></div>
  </div>`;
}

function usageNotes(d) {
  const notes = Array.isArray(d.notes) ? d.notes : [];
  if (notes.length === 0) return '';
  return `<div class="data-state info">
    <span class="data-state-icon">${iconSvg('info', 18)}</span>
    <div class="flex-1"><strong>数据说明</strong>${notes.map((note) => `<p>${esc(note)}</p>`).join('')}</div>
  </div>`;
}

function usageTable(rows, groupBy, totals) {
  if (!rows || rows.length === 0) {
    return emptyState({
      title: '该筛选组合没有用量记录',
      desc: '换一个时间窗口，或放宽用户 / 业务 / 模型筛选；也可以到「请求流水」确认网关是否已经收到调用。',
      actionHtml: '<a class="btn btn-sm" href="#/logs">查看请求流水</a>',
      icon: 'usage',
    });
  }
  const label = GROUP_TEXT[groupBy] || '分组';
  const tokenTotal = usageTotalTokens(totals, rows);
  return `<div class="table-wrap" style="max-height:none">
    <table class="table wide">
      <thead><tr>
        <th style="width:38px">#</th><th>${esc(label)}</th>
        <th class="num">请求</th><th class="num">失败</th>
        <th class="num">输入 Token</th><th class="num">输出 Token</th><th class="num">合计</th><th class="num">缓存</th>
        <th style="min-width:150px">Token 占比</th>
        <th class="num">平均/次</th><th class="num">平均 TTFT</th><th style="min-width:132px">成功率</th>
      </tr></thead>
      <tbody>${rows
        .map((row, i) => {
          const requests = num(row.requests);
          const rate = requests ? num(row.successes) / requests : 0;
          const share = tokenTotal > 0 ? num(row.totalTokens) / tokenTotal : 0;
          return `<tr>
          <td class="num dim">${i + 1}</td>
          <td><div class="cell-name"><span class="name">${text(row.name || row.key)}</span><span class="cell-sub">${esc(row.key || '—')}</span></div></td>
          <td class="num">${fmtInt(requests)}</td>
          <td class="num">${num(row.failures) > 0 ? `<span style="color:#ffb3b6">${fmtInt(row.failures)}</span>` : '<span class="dim">0</span>'}</td>
          <td class="num">${fmtInt(row.inputTokens)}</td>
          <td class="num">${fmtInt(row.outputTokens)}</td>
          <td class="num"><b>${fmtInt(row.totalTokens)}</b></td>
          <td class="num">${fmtInt(row.cachedTokens)}</td>
          <td><div class="bar-cell">
            <div class="bar-top"><b>${fmtPct(share)}</b><span>${fmtCompact(row.totalTokens)} Token</span></div>
            <div class="bar"><i style="width:${safeWidth(share)}"></i></div>
          </div></td>
          <td class="num">${fmtCompact(num(row.avgTokensPerRequest))}</td>
          <td class="num">${row.avgTtftMs === null || row.avgTtftMs === undefined ? '<span class="dim">无样本</span>' : fmtMs(row.avgTtftMs)}</td>
          <td><div class="bar-cell">
            <div class="bar-top"><b>${fmtPct(rate)}</b><span>${fmtInt(row.successes)}/${fmtInt(requests)}</span></div>
            <div class="bar ${rate >= 0.99 ? '' : 'warn'}"><i style="width:${safeWidth(rate)}"></i></div>
          </div></td>
        </tr>`;
        })
        .join('')}</tbody>
    </table>
  </div>`;
}

function usageHtml(d) {
  const rows = usageRowsSorted(d.rows || []);
  const series = d.series || [];
  const win = d.window || {};
  const groupBy = d.groupBy || state.usageGroup;
  const totals = d.totals || {};
  const totalTokens = usageTotalTokens(totals, rows);
  const sources = d.sources || state.sources || [];
  const unavailable = d.dataState === 'unavailable';
  const metric = usageMetric();
  const topItems = rows
    .slice(0, 12)
    .map((row) => ({ label: row.name || row.key, value: usageMetricValue(row) }))
    .filter((item) => item.value > 0);
  const metricLabel = metric === 'requests' ? '请求数' : 'Token';
  const granularity = win.bucketSeconds
    ? bucketText(win.bucket)
    : bucketOf(series) === 'day' ? '每 1 天' : '每 1 小时';

  return [
    pageHead({
      title: '用量分析',
      sub: windowSub(win, `<span>${rows.length} 个${esc(GROUP_TEXT[groupBy] || '分组')} · 合计 ${fmtInt(totalTokens)} Token</span><span class="sep">·</span>${dataSourceChip(d.dataSourceInfo, sources)}`),
      actions: `<button type="button" class="btn btn-sm" data-action="export-usage">${iconSvg('download', 13)} 服务端导出 CSV</button>`,
    }),
    usageFilterBar(d, sources),
    dataNotice(d),
    usageNotes(d),
    unavailable ? '' : usageKpis(d),
    unavailable
      ? ''
      : `<section class="card chart-card">
        <div class="card-head">
          <div>
            <h2 class="card-title">窗口内 Token 趋势</h2>
            <p class="card-hint">${esc(granularity)}聚合 · 数据来自请求流水，与下表同一窗口</p>
          </div>
          <div class="row gap-8">
            <span class="legend-item"><i class="swatch in"></i>输入 Token</span>
            <span class="legend-item"><i class="swatch out"></i>输出 Token</span>
            ${chartActions('usage-trend')}
          </div>
        </div>
        <div id="usage-trend" class="chart-wrap short"></div>
      </section>`,
    unavailable
      ? ''
      : `<section class="card chart-card">
        <div class="card-head">
          <div><h2 class="card-title">${esc(metricLabel)}${metric === 'requests' ? ' Top' : ' 消耗 Top'} ${topItems.length || '—'}</h2><p class="card-hint">按「${esc(GROUP_TEXT[groupBy] || '分组')}」排序，先看谁在吃算力</p></div>
          <div class="row gap-8">
            <label class="field compact"><span>排序</span>
              <select class="select" data-action="usage-metric">
                <option value="tokens"${metric === 'tokens' ? ' selected' : ''}>按 Token</option>
                <option value="requests"${metric === 'requests' ? ' selected' : ''}>按请求数</option>
              </select>
            </label>
            ${chartActions('usage-top')}
          </div>
        </div>
        <div id="usage-top" class="chart-wrap"></div>
      </section>`,
    `<section class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title">分组明细</h2>
          <p class="card-hint">与「请求流水」同源（request_logs）；上方合计是整窗口精确值，不受 Top N 影响</p>
        </div>
        <div class="row gap-8"><span class="small dim">共 ${rows.length} 个${esc(GROUP_TEXT[groupBy] || '分组')}</span></div>
      </div>
      ${usageTable(rows, groupBy, totals)}
    </section>`,
  ].join('');
}

async function renderUsage() {
  const key = usageKey();
  await runPage(key, {
    skeleton: () => skeletonPage({ kpis: 4, chart: true, rows: 8 }),
    load: async () => {
      const payload = await api(`/usage${qs({
        window: state.window,
        group_by: state.usageGroup,
        bucket: state.usage.bucket || undefined,
        sort: usageMetric(),
        limit: 60,
        source: state.dataSourceId || undefined,
        ...usageFilterParams(),
      })}`);
      const sources = await loadSources().catch(() => []);
      if (payload.options) state.options = payload.options;
      return { ...payload, sources };
    },
    render: (d) => {
      state.last.usage = d;
      setMain(usageHtml(d));
      const series = d.series || [];
      const bucketSeconds = (d.window && d.window.bucketSeconds) || undefined;
      // 即使没有数据也调用：空态提示要画在图里，而不是留一个空白卡片
      drawTrend(series, bucketOf(series), {
        id: 'usage-trend', height: 230, bucketSeconds, spanMs: windowSpanMs(d.window),
        emptyText: '该筛选组合在当前窗口没有 Token 记录',
      });
      const topBox = document.getElementById('usage-top');
      if (topBox) {
        const items = usageRowsSorted(d.rows || [])
          .slice(0, 12)
          .map((row) => ({ label: row.name || row.key, value: usageMetricValue(row) }))
          .filter((item) => item.value > 0);
        topBox.innerHTML = items.length
          ? chartBox(barChartSvg({
            items,
            valueFormat: (value) => (usageMetric() === 'requests' ? fmtInt(value) : fmtCompact(value)),
            color: CHART_COLORS.teal,
            aria: usageMetric() === 'requests' ? '请求数排名' : 'Token 消耗排名',
          }))
          : `<div class="chart-empty">${iconSvg('chart', 22)}<span>该窗口没有可排名的数据</span></div>`;
      }
    },
  });
}

/* ------------------------------ 请求流水 ------------------------------ */
function logQuery() {
  return {
    window: state.window,
    status: state.logs.status,
    stream: state.logs.stream,
    search: state.logs.search,
    data_source: state.logs.dataSource,
    limit: state.logs.limit,
    offset: state.logs.offset,
  };
}

function logsHtml(d) {
  const rows = d.rows || [];
  const total = num(d.total);
  const limit = num(d.limit) || state.logs.limit;
  const offset = num(d.offset);
  const pages = Math.max(1, Math.ceil(total / limit));
  const page = Math.floor(offset / limit) + 1;

  const select = (name, value, options, action = 'log-filter') => `<label class="field"><span>${esc(name)}</span>
    <select class="select" name="${esc(options.name)}" data-action="${action}">
      ${options.items.map(([v, label]) => `<option value="${esc(v)}"${String(value) === String(v) ? ' selected' : ''}>${esc(label)}</option>`).join('')}
    </select></label>`;

  const filters = `<form class="filter-bar" data-form="log-filters">
    ${select('状态', state.logs.status, { name: 'status', items: [['', '全部状态'], ['success', '成功'], ['error', '失败（error）'], ['timeout', '超时'], ['upstream_error', '上游失败'], ['cancelled', '取消'], ['rejected', '拒绝'], ['unauthorized', '未授权']] })}
    ${select('流式', state.logs.stream, { name: 'stream', items: [['', '全部'], ['true', '流式'], ['false', '非流式']] })}
    ${select('数据来源', state.logs.dataSource, { name: 'data_source', items: [['', '全部来源'], ['live', '实时调用'], ['seed', '演示数据']] })}
    <label class="field grow"><span>搜索</span>
      <input class="input" name="search" value="${esc(state.logs.search)}" placeholder="请求 ID / 模型 / 业务 ID" />
    </label>
    <button class="btn" type="submit">${iconSvg('search', 13)} 查询</button>
    <button class="btn btn-ghost" type="button" data-action="log-reset">重置</button>
  </form>`;

  if (!rows.length) {
    return [
      pageHead({ title: '请求流水', sub: windowSub(d.window || localWindowRange(state.window), `<span>共 ${fmtInt(total)} 条</span>`), actions: `<button type="button" class="btn btn-sm" data-action="export-requests">${iconSvg('download', 13)} 导出 CSV</button>` }),
      filters,
      `<section class="card">${emptyState({ title: '没有匹配的请求', desc: '调整筛选条件，或确认该时间窗口内存在调用。', icon: 'logs' })}</section>`,
    ].join('');
  }

  return [
    pageHead({
      title: '请求流水',
      sub: windowSub(d.window || localWindowRange(state.window), `<span>共 ${fmtInt(total)} 条 · 第 ${page} / ${pages} 页</span>`),
      actions: `<button type="button" class="btn btn-sm" data-action="export-requests">${iconSvg('download', 13)} 导出 CSV</button>`,
    }),
    filters,
    `<section class="card" style="padding:0;border:none;background:transparent">
      <div class="table-wrap" style="max-height:calc(100vh - 340px)">
        <table class="table wide">
          <thead><tr>
            <th>时间</th><th>请求 ID</th><th>租户 · 用户 · 业务</th><th>模型</th><th>状态</th>
            <th class="num">输入</th><th class="num">输出</th><th class="num">缓存</th>
            <th class="num">TTFT</th><th class="num">TPOT</th><th class="num">时延</th>
            <th>流式</th><th>来源</th>
          </tr></thead>
          <tbody>${rows
            .map((row) => {
              const rid = String(row.requestId || '');
              return `<tr class="row-link" data-request-id="${esc(rid)}" title="点击查看请求详情">
              <td class="nowrap mono small">${fmtTime(row.createdAt)}</td>
              <td><span class="id-cell"><span class="mono small">${esc(shortId(rid))}</span><button type="button" class="copy-btn" data-copy="${esc(rid)}" title="复制完整请求 ID">${iconSvg('copy', 12)}</button></span></td>
              <td class="mono small nowrap">${esc([row.tenantId, row.userId, row.businessId].filter(Boolean).join(' / ') || '—')}</td>
              <td><div class="cell-name"><span class="mono small">${text(row.modelId)}</span>${row.actualModelId && row.actualModelId !== row.modelId ? `<span class="cell-sub">${esc(row.actualModelId)}</span>` : ''}</div></td>
              <td>${statusPill(row.status)}</td>
              <td class="num">${fmtInt(row.inputTokens)}</td>
              <td class="num">${fmtInt(row.outputTokens)}</td>
              <td class="num">${row.cachedTokens === null || row.cachedTokens === undefined ? '—' : fmtInt(row.cachedTokens)}</td>
              <td class="num">${fmtMs(row.ttftMs)}</td>
              <td class="num">${fmtMs(row.tpotMs)}</td>
              <td class="num">${fmtMs(row.latencyMs)}</td>
              <td>${row.stream ? pill('流式', 'info') : '<span class="pill pill-muted">非流式</span>'}</td>
              <td>${sourcePill(row.dataSource)}</td>
            </tr>`;
            })
            .join('')}</tbody>
        </table>
      </div>
      <div class="row between mt-12">
        <span class="small dim">共 ${fmtInt(total)} 条 · 每页 ${fmtInt(limit)} 条 · 第 ${page} / ${pages} 页</span>
        <div class="row gap-8">
          <button type="button" class="btn btn-sm" data-action="log-prev"${offset <= 0 ? ' disabled' : ''}>上一页</button>
          <button type="button" class="btn btn-sm" data-action="log-next"${offset + limit >= total ? ' disabled' : ''}>下一页</button>
        </div>
      </div>
    </section>`,
  ].join('');
}

async function renderLogs() {
  const key = `logs:${state.window}:${state.logs.status}:${state.logs.stream}:${state.logs.dataSource}:${state.logs.search}:${state.logs.offset}:${state.logs.limit}`;
  await runPage(key, {
    skeleton: () => skeletonPage({ kpis: 0, rows: 8 }),
    load: () => api(`/requests${qs(logQuery())}`),
    render: (d) => setMain(logsHtml(d)),
  });
}

function detailItem(label, valueHtml, mono = false) {
  return `<div class="detail-item"><span class="detail-label">${esc(label)}</span><span class="detail-value${mono ? ' mono' : ''}">${valueHtml}</span></div>`;
}

function detailItemWide(label, valueHtml, mono = false) {
  return `<div class="detail-item wide"><span class="detail-label">${esc(label)}</span><span class="detail-value${mono ? ' mono' : ''}">${valueHtml}</span></div>`;
}

function requestDetailHtml(row) {
  const rid = String(row.requestId || '');
  return `
    <div class="row wrap gap-8">
      ${statusPill(row.status)}
      ${sourcePill(row.dataSource)}
      ${usageSourcePill(row.usageSource)}
      <span class="small dim">HTTP ${row.httpStatus === null || row.httpStatus === undefined ? '—' : esc(row.httpStatus)}</span>
      <span class="small dim">总时延 ${fmtMs(row.latencyMs)}</span>
    </div>
    <div class="detail-section">
      <div class="detail-title">标识</div>
      <div class="detail-grid">
        ${detailItemWide('请求 ID', `${esc(rid)} <button type="button" class="copy-btn" data-copy="${esc(rid)}" title="复制完整请求 ID">${iconSvg('copy', 12)}</button>`, true)}
        ${detailItem('流水号', text(row.id), true)}
        ${detailItem('租户 / 用户 / 业务', `${text(row.tenantId)} · ${text(row.userId)} · ${text(row.businessId)}`, true)}
        ${detailItem('API Key', text(row.apiKeyId), true)}
      </div>
    </div>
    <div class="detail-section">
      <div class="detail-title">路由</div>
      <div class="detail-grid">
        ${detailItem('逻辑模型 modelId', text(row.modelId), true)}
        ${detailItem('实际模型 actualModelId', text(row.actualModelId), true)}
        ${detailItem('端点 endpointId', text(row.endpointId), true)}
        ${detailItem('服务 serviceId', text(row.serviceId), true)}
        ${detailItem('客户端协议', text(row.protocol), true)}
        ${detailItem('上游协议', text(row.upstreamProtocol), true)}
        ${detailItem('流式', row.stream ? '是' : '否')}
        ${detailItem('成本 costUsd', fmtCost(row.costUsd), true)}
      </div>
    </div>
    <div class="detail-section">
      <div class="detail-title">计量</div>
      <div class="detail-grid">
        ${detailItem('输入 Token', fmtInt(row.inputTokens), true)}
        ${detailItem('输出 Token', fmtInt(row.outputTokens), true)}
        ${detailItem('缓存 Token', row.cachedTokens === null || row.cachedTokens === undefined ? '—' : fmtInt(row.cachedTokens), true)}
        ${detailItem('推理 Token', row.reasoningTokens === null || row.reasoningTokens === undefined ? '—' : fmtInt(row.reasoningTokens), true)}
        ${detailItem('计量来源 usageSource', usageSourcePill(row.usageSource))}
        ${detailItem('数据来源 dataSource', sourcePill(row.dataSource))}
      </div>
    </div>
    <div class="detail-section">
      <div class="detail-title">性能</div>
      <div class="detail-grid">
        ${detailItem('首 Token 时延 TTFT', fmtMs(row.ttftMs), true)}
        ${detailItem('单 Token 时延 TPOT', fmtMs(row.tpotMs), true)}
        ${detailItem('总时延', fmtMs(row.latencyMs), true)}
        ${detailItem('创建时间（Asia/Shanghai）', fmtTime(row.createdAt), true)}
        ${detailItem('完成时间', fmtTime(row.completedAt), true)}
      </div>
    </div>
    <div class="detail-section">
      <div class="detail-title">状态与来源</div>
      <div class="detail-grid">
        ${detailItem('状态', statusPill(row.status))}
        ${detailItem('错误码 errorCode', text(row.errorCode), true)}
        ${detailItem('HTTP 状态', row.httpStatus === null || row.httpStatus === undefined ? '—' : esc(row.httpStatus), true)}
        ${detailItem('客户端 IP', text(row.clientIp), true)}
      </div>
      <div class="detail-item wide"><span class="detail-label">User-Agent</span><span class="detail-value wide mono">${text(row.userAgent)}</span></div>
    </div>`;
}

async function openRequestDrawer(requestId) {
  openDrawer({
    title: '请求详情',
    sub: requestId,
    body: `<div class="sk line w60"></div><div class="sk line w40"></div><div class="sk line w60"></div>`,
  });
  try {
    const row = await api(`/requests/${encodeURIComponent(requestId)}`);
    updateDrawerBody(requestDetailHtml(row));
  } catch (err) {
    if (err.status === 401) return;
    updateDrawerBody(errorCard(err.message));
    toast(err.message, 'error');
  }
}

/* ------------------------------ 模型与服务 ------------------------------ */
function modelsKey() {
  return 'models';
}

function epRowsTable(endpoints) {
  if (!endpoints.length) {
    return `<div class="empty" style="padding:22px"><p class="empty-desc">该模型还没有绑定端点，流量无法转发。</p></div>`;
  }
  return `<div class="table-wrap endpoint-table">
    <table class="table compact">
      <thead><tr>
        <th>端点 ID</th><th>协议</th><th>健康</th><th>归属服务器</th><th>形态</th><th class="num">权重</th><th>基础地址</th><th>密钥</th><th>监控地址</th><th>最近检查</th>
      </tr></thead>
      <tbody>${endpoints
        .map(
          (ep) => `<tr>
        <td><span class="mono small">${text(ep.id)}</span></td>
        <td><span class="mono small">${text(ep.protocol)}</span></td>
        <td>${healthPill(ep.health)}</td>
        <td><span class="mono small">${text(ep.serverId || '—')}</span></td>
        <td>${pill(DEPLOY_LABEL[ep.deploymentMode] || '未标注', ep.deploymentMode === 'baremetal' ? 'success' : ep.deploymentMode === 'loadbalancer' ? 'warn' : 'muted')}</td>
        <td class="num">${fmtInt(ep.weight)}</td>
        <td><span class="mono small ellipsis wide" title="${esc(ep.baseUrl || '')}">${text(ep.baseUrl)}</span></td>
        <td>${ep.hasApiKey ? pill('已配置', 'success') : pill('未配置', 'muted')}</td>
        <td><span class="mono small ellipsis" title="${esc(ep.metricsEndpoint || '')}">${text(ep.metricsEndpoint)}</span></td>
        <td class="nowrap small dim">${fmtTime(ep.lastCheckedAt)}</td>
      </tr>`,
        )
        .join('')}</tbody>
    </table>
  </div>`;
}

function modelCard(m) {
  const aliases = Array.isArray(m.aliases) ? m.aliases : [];
  return `<article class="card model-card">
    <div class="model-head">
      <div class="model-main">
        <div class="model-title">
          <span class="mid">${text(m.id)}</span>
          <span class="pill pill-info">${text(m.protocol)}</span>
          ${m.enabled === false ? pill('已禁用', 'muted') : pill('启用', 'success')}
          ${m.tenantId ? `<span class="pill pill-warn">租户 ${esc(m.tenantId)}</span>` : '<span class="pill pill-muted">公共模型</span>'}
        </div>
        <div class="model-sub">backend ${text(m.backendModel)} · ${text(m.engine)} · ${text(m.hardware)} · ${(m.endpoints || []).length} 个端点</div>
        ${m.description ? `<p class="model-desc">${esc(m.description)}</p>` : ''}
        ${aliases.length ? `<div class="chips">${aliases.map((a) => `<span class="chip">${esc(a)}</span>`).join('')}</div>` : ''}
      </div>
      <div class="model-actions">
        <button type="button" class="btn btn-sm" data-action="model-test" data-model="${esc(m.id)}">${iconSvg('flask', 13)} 测试连通性</button>
        <button type="button" class="btn btn-sm" data-action="model-edit" data-model="${esc(m.id)}">${iconSvg('edit', 13)} 编辑</button>
        <button type="button" class="btn btn-sm btn-danger" data-action="model-delete" data-model="${esc(m.id)}">${iconSvg('trash', 13)} 删除</button>
      </div>
    </div>
    <div class="test-result" data-test-result="${esc(m.id)}"></div>
    ${epRowsTable(m.endpoints || [])}
  </article>`;
}

function servicesSection(services) {
  if (!services.length) {
    return emptySectionServices();
  }
  return `<div class="grid grid-2-even">${services
    .map(
      (s) => `<article class="card">
      <div class="row between">
        <div class="model-title"><span class="mid">${text(s.name || s.id)}</span>${s.enabled === false ? pill('已禁用', 'muted') : pill('启用', 'success')}</div>
        <span class="pill pill-info">${text(s.protocol)}</span>
      </div>
      <div class="model-sub mt-8">${text(s.id)} · ${s.hasApiKey ? '密钥已配置' : '无密钥'}</div>
      <div class="mt-8"><span class="mono small ellipsis wide" title="${esc(s.baseUrl || '')}">${text(s.baseUrl)}</span></div>
      <div class="chips mt-8">${(s.allowPaths || []).map((p) => `<span class="chip">${esc(p)}</span>`).join('') || '<span class="small dim">未限制路径</span>'}</div>
    </article>`,
    )
    .join('')}</div>`;
}

function emptySectionServices() {
  return emptyState({
    title: '没有受控转发服务',
    desc: '受控转发用于把非推理类请求限定到白名单路径，V0.1 默认不开启。',
    icon: 'link',
  });
}

function serversSection(servers) {
  if (!servers.length) {
    return `<p class="small dim">还没有服务器。登记后才能把模型端点归属到裸金属 / 负载均衡 / 云，并在体验分析里按服务器统计。</p>`;
  }
  return `<div class="table-wrap" style="max-height:none">
    <table class="table compact">
      <thead><tr><th>ID</th><th>名称</th><th>类型</th><th>主机</th><th>NPU</th><th class="action-col"></th></tr></thead>
      <tbody>${servers.map((s) => `<tr>
        <td class="mono small">${esc(s.id)}</td>
        <td class="small">${text(s.name)}</td>
        <td>${pill(SERVER_KIND_LABEL[s.kind] || s.kind, s.kind === 'baremetal' ? 'success' : s.kind === 'cloud' ? 'info' : 'warn')}</td>
        <td class="mono small">${text(s.host)}</td>
        <td class="small">${s.npuModel ? `${esc(s.npuModel)} × ${fmtInt(s.npuCount || 0)}` : '—'}</td>
        <td class="action-col"><button type="button" class="btn btn-sm btn-danger" data-action="server-delete" data-server="${esc(s.id)}">删除</button></td>
      </tr>`).join('')}</tbody>
    </table>
  </div>`;
}

function serversForm() {
  return `<form class="mini-form" data-form="server">
    <div class="row-2">
      <input class="input" name="id" placeholder="服务器 ID（如 srv-910b-01）" required />
      <input class="input" name="name" placeholder="名称（如 裸金属 910B-01）" required />
    </div>
    <div class="row-2">
      <select class="select" name="kind">
        <option value="baremetal">裸金属</option>
        <option value="vm">虚拟机</option>
        <option value="k8s">Kubernetes</option>
        <option value="cloud">云服务</option>
        <option value="unknown">未知</option>
      </select>
      <input class="input" name="host" placeholder="管理 IP / 主机名（可选）" />
    </div>
    <div class="row-2">
      <input class="input" name="npuModel" placeholder="NPU 型号（可选，如 Ascend 910B）" />
      <input class="input" name="npuCount" type="number" min="0" placeholder="NPU 数量（可选）" />
    </div>
    <button class="btn btn-sm btn-primary" type="submit">${iconSvg('plus', 13)} 登记服务器</button>
  </form>`;
}

function modelsHtml(d) {
  const models = d.models || [];
  const services = d.services || [];
  const servers = d.servers || [];
  return [
    pageHead({
      title: '模型与服务',
      sub: '<span>逻辑模型是业务系统看到的 ID；端点才是真实推理服务地址</span>',
      actions: `<button type="button" class="btn btn-primary btn-sm" data-action="model-new">${iconSvg('plus', 13)} 新增模型</button>`,
    }),
    models.length
      ? models.map(modelCard).join('')
      : `<section class="card">${emptyState({
          title: '还没有逻辑模型',
          desc: '先登记一个对外模型 ID，并绑定至少一个后端推理端点。',
          actionHtml: `<button type="button" class="btn btn-sm btn-primary" data-action="model-new">${iconSvg('plus', 13)} 新增模型</button>`,
          icon: 'models',
        })}</section>`,
    `<section class="card">
      <div class="card-head">
        <div><h2 class="card-title">服务器</h2><p class="card-hint">裸金属 / 虚拟机 / K8s / 云；端点归属后可按服务器统计体验</p></div>
        <span class="badge">${servers.length} 台</span>
      </div>
      ${serversSection(servers)}
      <div class="mt-16">${serversForm()}</div>
    </section>`,
    `<section class="card">
      <div class="card-head">
        <div><h2 class="card-title">受控转发服务</h2><p class="card-hint">按 allowPaths 白名单转发的上游服务</p></div>
        <span class="badge">${services.length} 个</span>
      </div>
      ${services.length ? servicesSection(services) : emptySectionServices()}
    </section>`,
  ].join('');
}

async function renderModels() {
  await runPage(modelsKey(), {
    skeleton: () => skeletonPage({ kpis: 0, rows: 6 }),
    load: async () => {
      const [models, servers] = await Promise.all([api('/models'), api('/servers')]);
      return { ...models, servers: servers.servers || [] };
    },
    render: (d) => setMain(modelsHtml(d)),
  });
}

function epRowHtml(ep = {}, servers = []) {
  const id = ep.id || '';
  const mode = ep.deploymentMode || 'unknown';
  const serverOptions = [`<option value="">未归属服务器</option>`]
    .concat(servers.map((s) => `<option value="${esc(s.id)}"${ep.serverId === s.id ? ' selected' : ''}>${esc(s.id)} · ${esc(s.name)}</option>`))
    .join('');
  return `<div class="ep-row" data-ep-row${id ? ` data-ep-id="${esc(id)}"` : ''}>
    <input class="input" name="ep_id" placeholder="端点 ID" value="${esc(id)}"${id ? ' readonly' : ''} />
    <input class="input" name="ep_baseUrl" placeholder="https://host/v1" value="${esc(ep.baseUrl || '')}" />
    <select class="select" name="ep_protocol">
      <option value="">跟随模型</option>
      <option value="openai"${ep.protocol === 'openai' ? ' selected' : ''}>openai</option>
      <option value="anthropic"${ep.protocol === 'anthropic' ? ' selected' : ''}>anthropic</option>
    </select>
    <input class="input" name="ep_apiKey" placeholder="${ep.hasApiKey ? '已配置（留空保持）' : '上游 API Key'}" />
    <select class="select" name="ep_server" title="归属服务器">
      ${serverOptions}
    </select>
    <select class="select" name="ep_mode" title="部署形态">
      <option value="unknown"${mode === 'unknown' ? ' selected' : ''}>未标注</option>
      <option value="baremetal"${mode === 'baremetal' ? ' selected' : ''}>裸金属</option>
      <option value="loadbalancer"${mode === 'loadbalancer' ? ' selected' : ''}>负载均衡</option>
      <option value="k8s"${mode === 'k8s' ? ' selected' : ''}>K8s</option>
      <option value="cloud"${mode === 'cloud' ? ' selected' : ''}>云</option>
    </select>
    <input class="input" name="ep_weight" type="number" min="1" max="1000" step="1" value="${esc(ep.weight === undefined || ep.weight === null ? 100 : ep.weight)}" title="权重" />
    <button type="button" class="icon-btn" data-action="ep-remove" title="移除该端点">${iconSvg('close', 14)}</button>
  </div>`;
}

function openModelModal(id) {
  const data = CACHE[modelsKey()] || {};
  const model = id ? (data.models || []).find((m) => m.id === id) : null;
  const editing = !!model;
  const servers = data.servers || [];
  const endpoints = (model && model.endpoints) || [];
  const rows = endpoints.length ? endpoints.map((ep) => epRowHtml(ep, servers)).join('') : epRowHtml({}, servers);
  const body = `
    <div class="form-grid">
      <label class="field"><span>模型 ID（对外 logical id）</span>
        <input class="input" name="id" value="${esc(model ? model.id : '')}" placeholder="qwen-general" ${editing ? 'readonly' : ''} required />
      </label>
      <label class="field"><span>后端模型 backendModel</span>
        <input class="input" name="backendModel" value="${esc(model ? model.backendModel : '')}" placeholder="qwen3.8-max" />
      </label>
      <label class="field"><span>协议 protocol</span>
        <select class="select" name="protocol">
          <option value="openai"${!model || model.protocol === 'openai' ? ' selected' : ''}>openai</option>
          <option value="anthropic"${model && model.protocol === 'anthropic' ? ' selected' : ''}>anthropic</option>
        </select>
      </label>
      <label class="field"><span>推理引擎 engine</span>
        <input class="input" name="engine" value="${esc(model ? model.engine : '')}" placeholder="vllm / mindie" />
      </label>
      <label class="field"><span>硬件 hardware</span>
        <input class="input" name="hardware" value="${esc(model ? model.hardware : '')}" placeholder="ascend-910b" />
      </label>
      <label class="field"><span>归属租户（留空 = 公共模型）</span>
        <input class="input" name="tenantId" value="${esc(model && model.tenantId ? model.tenantId : '')}" placeholder="t001；填了就只允许该租户的密钥调用" />
      </label>
      <label class="field"><span>别名 aliases（逗号分隔）</span>
        <input class="input" name="aliases" value="${esc(model && Array.isArray(model.aliases) ? model.aliases.join(', ') : '')}" placeholder="qwen, general" />
      </label>
      <label class="field full"><span>描述</span>
        <textarea class="textarea" name="description" placeholder="用途、调用方、注意事项">${esc(model ? model.description || '' : '')}</textarea>
      </label>
      <label class="check"><input type="checkbox" name="enabled" ${!model || model.enabled !== false ? 'checked' : ''} /> 启用该模型</label>
    </div>
    <div class="ep-block">
      <div class="ep-block-head">
        <span class="ep-block-title">推理端点 endpoint</span>
        <button type="button" class="btn btn-sm" data-action="ep-add">${iconSvg('plus', 13)} 添加端点</button>
      </div>
      <p class="ep-hint">逻辑模型对外屏蔽地址变化；权重用于健康端点间的加权轮询。编辑时留空密钥表示保持原值。</p>
      <div class="ep-rows" id="ep-rows">${rows}</div>
    </div>`;

  openModal(
    `<form data-form="model" data-editing="${editing ? '1' : '0'}" data-model-id="${esc(model ? model.id : '')}">
      <div class="modal-head">
        <div><div class="modal-title">${editing ? '编辑模型' : '新增模型'}</div>
        <div class="modal-sub">${editing ? esc(model.id) : '逻辑模型 + 至少一个端点'}</div></div>
        <button type="button" class="icon-btn" data-modal-close aria-label="关闭">${iconSvg('close')}</button>
      </div>
      <div class="modal-body">${body}</div>
      <div class="modal-foot">
        <button type="button" class="btn" data-modal-close>取消</button>
        <button type="submit" class="btn btn-primary">${editing ? '保存修改' : '创建模型'}</button>
      </div>
    </form>`,
  );
}

function collectEndpoints(form) {
  return Array.from(form.querySelectorAll('[data-ep-row]'))
    .map((row) => {
      const get = (name) => row.querySelector(`[name="${name}"]`);
      const baseUrl = (get('ep_baseUrl') && get('ep_baseUrl').value ? get('ep_baseUrl').value : '').trim();
      if (!baseUrl) return null;
      const ep = { baseUrl, weight: Number(get('ep_weight') && get('ep_weight').value) || 100 };
      const protocol = get('ep_protocol') ? get('ep_protocol').value : '';
      if (protocol) ep.protocol = protocol;
      const id = row.dataset.epId || (get('ep_id') ? (get('ep_id').value || '').trim() : '');
      if (id) ep.id = id;
      const apiKey = get('ep_apiKey') ? (get('ep_apiKey').value || '').trim() : '';
      if (apiKey) ep.apiKey = apiKey;
      const serverId = get('ep_server') ? get('ep_server').value : '';
      if (serverId) ep.serverId = serverId;
      const deploymentMode = get('ep_mode') ? get('ep_mode').value : '';
      if (deploymentMode) ep.deploymentMode = deploymentMode;
      return ep;
    })
    .filter(Boolean);
}

async function submitModelForm(form) {
  const fd = new FormData(form);
  const id = String(fd.get('id') || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id)) {
    toast('模型 ID 只允许字母、数字与 . _ : -，最长 64 位', 'error');
    return;
  }
  const endpoints = collectEndpoints(form);
  const payload = {
    id,
    tenantId: String(fd.get('tenantId') || '').trim() || null,
    backendModel: String(fd.get('backendModel') || '').trim() || id,
    protocol: String(fd.get('protocol') || 'openai'),
    engine: String(fd.get('engine') || '').trim() || null,
    hardware: String(fd.get('hardware') || '').trim() || null,
    description: String(fd.get('description') || '').trim() || null,
    aliases: String(fd.get('aliases') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    enabled: fd.get('enabled') === 'on',
    endpoints,
  };
  const editing = form.dataset.editing === '1';
  if (editing) {
    const data = CACHE[modelsKey()] || {};
    const model = (data.models || []).find((m) => m.id === id);
    const kept = endpoints.filter((e) => e.id).map((e) => e.id);
    const removed = ((model && model.endpoints) || []).map((e) => e.id).filter((eid) => !kept.includes(eid));
    if (removed.length) payload.removeEndpointIds = removed;
  }
  const button = form.querySelector('button[type="submit"]');
  if (button) button.disabled = true;
  try {
    // 新建走 POST（ID 重复会被后端拒绝，不再静默覆盖），编辑走 PATCH（只改传了的字段）
    await api(editing ? `/models/${encodeURIComponent(id)}` : '/models', {
      method: editing ? 'PATCH' : 'POST',
      body: payload,
    });
    closeModal();
    toast(editing ? '模型已更新' : '模型已创建', 'ok');
    await renderModels();
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'error');
  } finally {
    if (button) button.disabled = false;
  }
}

async function testModel(modelId, button) {
  const box = mainEl.querySelector(`[data-test-result="${CSS.escape(modelId)}"]`);
  const count = ((CACHE[modelsKey()] || {}).models || []).find((m) => m.id === modelId);
  if (button) button.disabled = true;
  if (box) box.innerHTML = `<div class="test-pending">正在探测 ${(count && count.endpoints ? count.endpoints.length : 0) || '全部'} 个端点…</div>`;
  try {
    const res = await api(`/models/${encodeURIComponent(modelId)}/test`, { method: 'POST' });
    const results = res.results || [];
    const resultHtml = results
      .map(
        (r) => `<div class="test-row">
          <span>${text(r.endpointId)}</span>
          ${r.ok ? pill('可达', 'success') : pill('不可达', 'danger')}
          <span class="dim">HTTP ${r.status === undefined || r.status === null ? '—' : esc(r.status)}</span>
          <span class="dim">${fmtMs(r.latencyMs)}</span>
          ${r.error ? `<span class="test-err">${esc(r.error)}</span>` : ''}
        </div>`,
      )
      .join('');
    const okCount = results.filter((r) => r.ok).length;
    toast(`连通性测试完成：${okCount}/${results.length} 个端点正常`, okCount === results.length ? 'ok' : 'error');
    // 重新拉取端点健康后，把测试结果回填到新渲染的节点
    await renderModels();
    const fresh = mainEl.querySelector(`[data-test-result="${CSS.escape(modelId)}"]`);
    if (fresh) fresh.innerHTML = resultHtml;
  } catch (err) {
    if (err.status !== 401) {
      toast(err.message, 'error');
      if (box) box.innerHTML = `<div class="test-fail">${esc(err.message)}</div>`;
    }
  } finally {
    if (button) button.disabled = false;
  }
}

/* ------------------------------ 租户与密钥 ------------------------------ */
function entitiesKey(tenantId) {
  return `entities:${tenantId || 'all'}`;
}

function entityColumn(title, hint, bodyHtml, formHtml, badge) {
  return `<section class="card">
    <div class="card-head">
      <div><h2 class="card-title">${esc(title)}</h2><p class="card-hint">${esc(hint)}</p></div>
      ${badge || ''}
    </div>
    ${bodyHtml}
    ${formHtml || ''}
  </section>`;
}

function entitiesHtml(d) {
  const tenants = d.tenants || [];
  const users = d.users || [];
  const businesses = d.businesses || [];
  const activeTenant = tenants.find((t) => t.id === d.tenantId) || null;

  const policyChip = (kind, id, enabled, onLabel, offLabel) => `<button type="button"
    class="policy-chip${enabled ? ' on' : ''}" data-action="policy-toggle"
    data-kind="${esc(kind)}" data-id="${esc(id)}" data-enabled="${enabled ? '1' : '0'}"
    title="点击切换">${enabled ? esc(onLabel) : esc(offLabel)}</button>`;

  const tenantList = tenants.length
    ? `<div class="entity-list">${tenants
        .map(
          (t) => `<div class="entity-row">
        <button type="button" class="entity-item${t.id === d.tenantId ? ' active' : ''}" data-action="tenant-select" data-tenant="${esc(t.id)}">
          <span class="entity-name">${text(t.name)}<span class="meta-id">${esc(t.id)}</span></span>
          <span class="entity-meta">${fmtInt(t.users)} 用户 · ${fmtInt(t.businesses)} 业务 · ${fmtInt(t.keys)} 密钥</span>
        </button>
        ${policyChip('tenant', t.id, Boolean(t.allowSuperKey), '超级密钥', '+ 超级密钥')}
      </div>`,
        )
        .join('')}</div>`
    : `<p class="small dim">还没有租户，请先创建。</p>`;

  const tenantForm = `<form class="mini-form" data-form="tenant">
    <div class="row-2">
      <input class="input" name="id" placeholder="租户 ID" required />
      <input class="input" name="name" placeholder="租户名称" required />
    </div>
    <input class="input" name="contact" placeholder="联系人 / 邮箱（可选）" />
    <button class="btn btn-sm btn-primary" type="submit">${iconSvg('plus', 13)} 新增租户</button>
  </form>`;

  const userList = users.length
    ? `<div class="entity-list">${users
        .map(
          (u) => `<div class="entity-row">
        <div class="entity-item" style="cursor:default">
          <span class="entity-name">${text(u.name)}<span class="meta-id">${esc(u.id)}</span></span>
          <span class="entity-meta">${esc(u.role || 'member')}${u.email ? ` · ${esc(u.email)}` : ''}</span>
        </div>
        ${policyChip('user', u.id, Boolean(u.allowGlobalKey), '全局密钥', '+ 全局密钥')}
      </div>`,
        )
        .join('')}</div>`
    : `<p class="small dim">${activeTenant ? '该租户还没有用户。' : '创建租户后即可在此添加用户。'}</p>`;

  const userForm = activeTenant
    ? `<form class="mini-form" data-form="user">
      <div class="row-2">
        <input class="input" name="id" placeholder="用户 ID" required />
        <input class="input" name="name" placeholder="用户名称" required />
      </div>
      <div class="row-2">
        <select class="select" name="role"><option value="member">member</option><option value="admin">admin</option><option value="service">service</option></select>
        <input class="input" name="email" placeholder="邮箱（可选）" />
      </div>
      <button class="btn btn-sm btn-primary" type="submit">${iconSvg('plus', 13)} 新增用户</button>
    </form>`
    : '';

  const businessList = businesses.length
    ? `<div class="entity-list">${businesses
        .map(
          (b) => `<div class="entity-row">
        <div class="entity-item" style="cursor:default">
          <span class="entity-name">${text(b.name)}<span class="meta-id">${esc(b.id)}</span></span>
          <span class="entity-meta">${esc(b.description || b.ownerUserId || '—')}</span>
        </div>
        ${policyChip('business', b.id, Boolean(b.allowSelfIssue), '自助申请', '+ 自助申请')}
      </div>`,
        )
        .join('')}</div>`
    : `<p class="small dim">${activeTenant ? '该租户还没有业务。' : '创建租户后即可在此登记业务。'}</p>`;

  const ownerOptions = `<option value="">负责人（可选）</option>${users.map((u) => `<option value="${esc(u.id)}">${esc(u.id)} · ${esc(u.name)}</option>`).join('')}`;
  const businessForm = activeTenant
    ? `<form class="mini-form" data-form="business">
      <div class="row-2">
        <input class="input" name="id" placeholder="业务 ID" required />
        <input class="input" name="name" placeholder="业务名称" required />
      </div>
      <select class="select" name="ownerUserId">${ownerOptions}</select>
      <input class="input" name="description" placeholder="业务描述（可选）" />
      <button class="btn btn-sm btn-primary" type="submit">${iconSvg('plus', 13)} 新增业务</button>
    </form>`
    : '';

  const applyUrl = (state.newKey && state.newKey.applyUrl) || `${location.origin}/apply/`;
  const keyBanner = state.newKey
    ? (state.newKey.scope === 'invite'
      ? `<div class="key-banner">
      <div class="key-banner-head">${iconSvg('key', 15)} 邀请码已生成 · 24 小时内有效 · 只能使用一次</div>
      <div class="key-plain">${esc(state.newKey.plaintext)}</div>
      <p class="key-warn">把邀请码或申请链接发给项目申请人；对方在申请页换取项目密钥后，邀请码立即作废。</p>
      <div class="key-banner-actions">
        <button type="button" class="btn btn-sm" data-copy="${esc(state.newKey.plaintext)}">${iconSvg('copy', 13)} 复制邀请码</button>
        <button type="button" class="btn btn-sm" data-copy="${esc(applyUrl)}">${iconSvg('copy', 13)} 复制申请链接</button>
        <a class="btn btn-sm" href="${esc(applyUrl)}" target="_blank" rel="noreferrer">打开申请页</a>
        <button type="button" class="btn btn-sm btn-ghost" data-action="key-dismiss">我已保存</button>
      </div>
    </div>`
      : `<div class="key-banner">
      <div class="key-banner-head">${iconSvg('key', 15)} 新密钥已签发 · 明文仅显示一次</div>
      <div class="key-plain">${esc(state.newKey.plaintext)}</div>
      <div class="key-banner-actions">
        <button type="button" class="btn btn-sm" data-copy="${esc(state.newKey.plaintext)}">${iconSvg('copy', 13)} 复制明文</button>
        <button type="button" class="btn btn-sm btn-ghost" data-action="key-dismiss">我已保存</button>
      </div>
      <p class="key-warn">关闭或刷新后无法再次查看明文。请立即写入业务系统配置；数据库中仅保存哈希。${state.newKey.expiresOn ? `有效日期 <strong>${esc(state.newKey.expiresOn)}</strong>（到期日当天仍可用，次日 00:00 起失效）。` : '该密钥永久有效。'}</p>
    </div>`)
    : '';

  const userOptions = users.map((u) => `<option value="${esc(u.id)}">${esc(u.id)} · ${esc(u.name)}</option>`).join('');
  const bizOptions = businesses.map((b) => `<option value="${esc(b.id)}">${esc(b.id)} · ${esc(b.name)}</option>`).join('');
  const scopeOptions = [
    ['project', '用户专用（绑定用户和业务）'],
    ['tenant', '租户共享（本租户内跨业务）'],
    ['global', '平台全局密钥（所有租户 / 所有模型）'],
    ['invite', '自助邀请码（24 小时，一次性）'],
  ].map(([value, label]) => `<option value="${value}">${label}</option>`).join('');
  const keyForm = activeTenant && users.length && businesses.length
    ? `<form class="mini-form" data-form="key">
      <div class="row-2">
        <label class="field"><span>归属用户</span><select class="select" name="userId" required>${userOptions}</select></label>
        <label class="field"><span>默认业务</span><select class="select" name="businessId" required>${bizOptions}</select></label>
      </div>
      <label class="field"><span>配发范围</span><select class="select" name="scope">${scopeOptions}</select></label>
      ${validityFieldsHtml()}
      <input class="input" name="label" placeholder="用途标签（如：生产密钥 / 王工的测试密钥）" />
      <button class="btn btn-sm btn-primary" type="submit">${iconSvg('key', 13)} 签发</button>
      <p class="small dim">临时密钥按「有效日期」判断：选 N 天表示网关当天起 N 天后到期，到期日当天仍可用，次日 00:00 起返回 401 key_expired。永久有效不写有效期。自助邀请码固定 24 小时、一次性，不受此处有效期影响。</p>
      <p class="small dim">租户超级密钥需先在租户上开启「允许超级密钥」；平台全局密钥需先在用户上开启「允许全局密钥」；自助邀请码需先在业务上开启「允许自助申请」。</p>
    </form>`
    : `<p class="small dim mt-12">签发密钥需要该租户下至少一个用户和一个业务。</p>`;

  const keyBody = activeTenant
    ? `${keyBanner}${keyForm}
       <p class="note mt-16">网关只保存密钥哈希与掩码；明文仅在签发时返回一次，丢失后需吊销并重新签发。暂停、吊销与删除都会即时生效，正在进行的请求不会中断。
       前往<a href="#/keys">密钥治理</a>查看已发密钥、统计用量或批量导入配置。
       邀请码可由申请人在 <a href="/apply/" target="_blank" rel="noreferrer">/apply/</a> 页面自助换取项目密钥。</p>`
    : `<div class="mt-16">${emptyState({
        title: '尚未创建租户',
        desc: '三级业务身份从租户开始：创建租户后才能添加用户、业务并签发 API Key。',
        icon: 'key',
      })}</div>`;

  return [
    pageHead({
      title: '租户与配发',
      sub: `<span>三级业务身份：租户 tenant → 用户 user → 业务 business</span><span class="sep">·</span><span class="mono">t001-u003-b007-&lt;secret&gt;</span>`,
      actions: `${activeTenant ? `<span class="head-note">${iconSvg('entities', 13)} 当前租户 ${esc(activeTenant.id)} · ${esc(activeTenant.name)}</span>` : ''}
        <a class="btn btn-sm" href="#/keys">${iconSvg('key', 13)} 密钥治理</a>`,
    }),
    `<div class="entity-grid">
      <div class="entity-col">
        ${entityColumn('租户', '第一级：机构 / 部门', tenantList, tenantForm, `<span class="badge">${tenants.length} 个</span>`)}
      </div>
      <div class="entity-col split">
        ${entityColumn('用户', '第二级：账号或服务账号', userList, userForm, `<span class="badge">${users.length} 个</span>`)}
        ${entityColumn('业务', '第三级：算力归属最小单元', businessList, businessForm, `<span class="badge">${businesses.length} 个</span>`)}
      </div>
      <div class="entity-col keys">
        <section class="card">
          <div class="card-head">
            <div>
              <h2 class="card-title">为所选租户配发密钥</h2>
              <p class="card-hint">管理员按项目需求选择配发范围。</p>
            </div>
          </div>
          ${keyScopeGuide()}${keyBody}
        </section>
      </div>
    </div>`,
  ].join('');
}

async function renderEntities() {
  const key = entitiesKey(state.tenantId);
  await runPage(key, {
    skeleton: () => skeletonPage({ kpis: 0, rows: 8 }),
    load: async () => {
      const tenantPayload = await api('/tenants');
      const tenants = tenantPayload.tenants || [];
      let tenantId = state.tenantId;
      if (!tenantId || !tenants.some((t) => t.id === tenantId)) tenantId = tenants.length ? tenants[0].id : '';
      state.tenantId = tenantId || null;
      if (!tenantId) return { tenants, tenantId: '', users: [], businesses: [], keys: [] };
      const [userPayload, businessPayload] = await Promise.all([
        api(`/users${qs({ tenant_id: tenantId })}`),
        api(`/businesses${qs({ tenant_id: tenantId })}`),
      ]);
      return {
        tenants,
        tenantId,
        users: userPayload.users || [],
        businesses: businessPayload.businesses || [],
      };
    },
    render: (d) => {
      if (d.tenantId) state.tenantId = d.tenantId;
      setMain(entitiesHtml(d));
    },
  });
}

/* ------------------------------ API Key 治理 ------------------------------ */
const KEY_SCOPE_META = {
  project: ['用户专用', 'muted'],
  tenant: ['租户共享', 'warn'],
  global: ['平台全局', 'danger'],
  invite: ['邀请码', 'info'],
};
const KEY_STATUS_META = {
  active: ['活跃', 'success'],
  paused: ['已暂停', 'warn'],
  revoked: ['已吊销', 'muted'],
  deleted: ['已删除', 'muted'],
};

function keyScopeGuide() {
  return `<dl class="key-scope-guide"><dt>用户专用</dt><dd>每位用户按业务单独领用。请求和 Token 记到绑定的用户与业务，可按人核算。</dd>
    <dt>租户共享</dt><dd>管理员可分给同租户多个使用者，调用时可指定本租户业务。流水记录实际业务和密钥的归属用户，多人共用时无法区分实际调用人。</dd></dl>`;
}

function openKeyImport() {
  const { layer } = openModal(`<div class="modal-head"><h2 class="modal-title">从 CSV 批量配发密钥</h2></div>
    <form class="mini-form" data-form="key-import"><div class="modal-body">
      <p>每条配置签发一把新密钥。请填写已有租户、用户和业务的 ID，管理员按项目需求配发。</p>
      <p class="note">scope 填 project 表示用户专用${navScope() === 'tenant' ? '。当前令牌仅可配发本租户的用户专用密钥。' : '，填 tenant 表示租户共享。共享密钥需要先启用租户的超级密钥授权。'}</p>
      <p>label 和 expires_on 可留空。有效日期格式为 YYYY-MM-DD，留空表示永久有效。</p>
      <button class="btn btn-sm" type="button" data-template>下载 CSV 模板</button>
      <label class="field"><span>选择 UTF-8 CSV（最多 100 条，64 KiB）</span>
        <input class="input" type="file" name="csv" accept=".csv,text/csv" required></label>
      <p class="note" role="status">任一条配置有误，整批取消。完成后请保存签发结果中的明文。</p>
    </div><div class="modal-foot"><button class="btn" type="button" data-modal-close>取消</button>
      <button class="btn btn-primary" type="submit">导入并签发</button></div></form>`);
  layer.querySelector('[data-template]').onclick = () => downloadBlob(new Blob([
    '\uFEFFtenant_id,user_id,business_id,scope,label,expires_on\r\nt001,u001,b001,project,示例用途,\r\n',
  ], { type: 'text/csv;charset=utf-8' }), 'key-config.csv');
}

async function submitKeyImport(form) {
  const submit = form.querySelector('[type=submit]');
  if (submit.disabled) return;
  const file = form.elements.csv.files[0];
  const status = form.querySelector('[role=status]');
  if (!file || file.size > 65536) {
    status.textContent = '请选择 64 KiB 以内的 CSV 文件。';
    return;
  }
  const token = state.token;
  submit.disabled = true;
  try {
    const csv = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
    if (!form.isConnected || state.token !== token) return;
    const { keys } = await api('/keys/import', { method: 'POST', body: { csv } });
    if (state.token !== token) return;
    closeModal();
    const { layer } = openModal(`<div class="modal-head"><h2 class="modal-title">已签发 ${keys.length} 把密钥</h2></div>
      <div class="modal-body"><p>下载结果按配置顺序列出归属和明文。请妥善分发，关闭后无法再次下载明文。</p></div>
      <div class="modal-foot"><button class="btn btn-primary" data-save>下载密钥结果（JSON）</button>
      <button class="btn" data-modal-close>关闭</button></div>`);
    layer.querySelector('[data-save]').onclick = () => downloadBlob(new Blob([JSON.stringify(keys, null, 2)],
      { type: 'application/json' }), 'issued-keys.json');
    if (state.route === 'keys') await renderKeys();
  } catch (err) {
    status.textContent = err instanceof TypeError ? '无法按 UTF-8 读取文件。' :
      err.code === 'network' ? '连接中断，请先查看密钥清单确认签发结果，再决定是否重新导入。' : err.message;
  } finally {
    submit.disabled = false;
  }
}

function keyScopePill(scope) {
  const [label, tone] = KEY_SCOPE_META[scope] || KEY_SCOPE_META.project;
  return pill(label, tone);
}

/** 密钥状态：暂停/吊销是生命周期状态，过期是 active 之上叠加的提示 */
function keyStatusPill(key) {
  if (!key) return pill('未知', 'muted');
  if (key.status === 'active' && key.expired) return pill('已过期', 'danger');
  const [label, tone] = KEY_STATUS_META[key.status] || KEY_STATUS_META.active;
  return pill(label, tone);
}

function keyStatusText(key) {
  if (!key) return '未知';
  if (key.status === 'active' && key.expired) return '已过期';
  return (KEY_STATUS_META[key.status] || KEY_STATUS_META.active)[0];
}

function keyOwnerText(key) {
  if (!key) return '—';
  const user = key.userName || key.userId || '';
  const business = key.businessName || key.businessId || '';
  return [user, business].filter(Boolean).join(' · ') || '—';
}

/** 签发密钥的「有效期」预设：永久 / 1 天 / 7 天 / 1 月 / 6 月 / 1 年 / 自定义日期 */
const VALIDITY_OPTIONS = [
  ['perm', '永久有效'],
  ['1', '1 天'],
  ['7', '7 天'],
  ['30', '1 个月（30 天）'],
  ['180', '6 个月（180 天）'],
  ['365', '1 年（365 天）'],
  ['custom', '自定义日期'],
];

function validityFieldsHtml() {
  return `<div class="row-2 validity-row single">
    <select class="select" name="validity" data-action="validity-toggle" title="临时密钥的有效日期">
      ${VALIDITY_OPTIONS.map(([value, label]) => `<option value="${value}">${label}</option>`).join('')}
    </select>
    <input class="input" type="date" name="expiresOn" hidden disabled title="自定义有效日期（含当天）" />
  </div>`;
}

/** 把签发表单的有效期选择转成接口字段：{} | { validForDays } | { expiresOn } */
function validityPayload(form) {
  const fd = new FormData(form);
  const validity = String(fd.get('validity') || 'perm');
  if (validity === 'perm') return { ok: true, payload: {} };
  if (validity === 'custom') {
    const date = String(fd.get('expiresOn') || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { ok: false, message: '请选择自定义有效日期' };
    const today = (state.who && state.who.clock && state.who.clock.today) || '';
    if (today && date < today) return { ok: false, message: `有效日期不能早于网关当天（${today}）` };
    return { ok: true, payload: { expiresOn: date } };
  }
  const days = Number(validity);
  if (!Number.isInteger(days) || days < 1) return { ok: false, message: '有效期不合法' };
  return { ok: true, payload: { validForDays: days } };
}

function syncValidityInput(el) {
  const form = el.closest('form');
  const date = form && form.querySelector('[name="expiresOn"]');
  if (!date) return;
  const custom = el.value === 'custom';
  const row = el.closest('.validity-row');
  if (row) row.classList.toggle('single', !custom);
  date.hidden = !custom;
  date.disabled = !custom;
  if (custom) {
    date.min = (state.who && state.who.clock && state.who.clock.today) || '';
    if (!date.value) date.value = date.min || '';
    date.focus();
  }
}

/** 网关日期（含时钟偏差修正），用于页面提示 */
function clockText(clock) {
  if (!clock || !clock.today) return '';
  const offset = num(clock.offsetMinutes);
  return `<span class="mono">网关日期 ${esc(clock.today)}${offset ? `（偏差 ${offset > 0 ? '+' : ''}${offset} 分钟）` : ''}</span>`;
}

function keyValidityText(key, { short = false } = {}) {
  if (!key) return '—';
  if (key.expiresOn) {
    const rest = key.expired
      ? '已过期'
      : key.remainingDays === null || key.remainingDays === undefined
        ? ''
        : `剩 ${fmtInt(key.remainingDays)} 天`;
    if (short) return `至 ${String(key.expiresOn).slice(5)}${rest ? ` · ${rest}` : ''}`;
    return `有效至 ${key.expiresOn}${rest ? ` · ${rest}` : ''}`;
  }
  if (key.expiresAt) return short ? `至 ${fmtTime(key.expiresAt).slice(5, 16)}` : `到期 ${fmtTime(key.expiresAt)}`;
  return short ? '永久' : '永久有效';
}

/**
 * 行内操作：详情 / 暂停或恢复 / 吊销 / 删除。
 * 用文字按钮承载「暂停、恢复」这类需要被看见的动作，吊销与删除用图标 + 确认框避免误触。
 */
function keyActionButtons(key, { showDetail = true } = {}) {
  const id = esc(key.id);
  const label = esc(key.label || key.maskedKey || key.id);
  const buttons = [];
  if (showDetail) {
    buttons.push(`<button type="button" class="icon-btn" data-action="key-detail" data-key="${id}" title="查看用量详情" aria-label="查看详情">${iconSvg('chart', 14)}</button>`);
  }
  if (key.status === 'active') {
    buttons.push(`<button type="button" class="btn btn-sm" data-action="key-pause" data-key="${id}" data-label="${label}" title="暂停后立即失效，可恢复">${iconSvg('pause', 12)} 暂停</button>`);
  }
  if (key.status === 'paused') {
    buttons.push(`<button type="button" class="btn btn-sm btn-primary" data-action="key-resume" data-key="${id}" data-label="${label}" title="恢复后立即可用">${iconSvg('play', 12)} 恢复</button>`);
  }
  if (key.status === 'active' || key.status === 'paused') {
    buttons.push(`<button type="button" class="icon-btn danger" data-action="key-revoke" data-key="${id}" data-label="${label}" title="吊销（不可恢复）" aria-label="吊销">${iconSvg('alert', 14)}</button>`);
  }
  if (key.status !== 'deleted') {
    buttons.push(`<button type="button" class="icon-btn danger" data-action="key-delete" data-key="${id}" data-label="${label}" data-traffic="${num(key.requestCount)}" title="删除（立即失效）" aria-label="删除">${iconSvg('trash', 14)}</button>`);
  }
  return `<div class="row-actions">${buttons.join('')}</div>`;
}

function keyTableHtml(keys, { showTenant = true } = {}) {
  return `<div class="table-wrap" style="max-height:none">
    <table class="table key-table">
      <thead><tr>
        <th>密钥</th><th>配发范围</th><th>归属用户与业务</th><th>状态</th>
        <th class="num">窗口请求</th><th class="num">Token</th><th class="num">成功率</th>
        <th>最近调用</th><th class="action-col">操作</th>
      </tr></thead>
      <tbody>${keys
        .map((key) => {
          const usage = key.usage || {};
          const requests = num(usage.requests);
          const rate = usage.successRate === null || usage.successRate === undefined ? null : num(usage.successRate);
          return `<tr>
        <td>
          <div class="cell-name">
            <span class="name mono small">${text(key.maskedKey)}</span>
            <span class="cell-sub">${text(key.label)}${key.id ? ` · ${esc(key.id)}` : ''}</span>
          </div>
        </td>
        <td>${keyScopePill(key.scope)}</td>
        <td><div class="cell-name">${showTenant ? `<span class="name">${text(key.tenantName || key.tenantId)}</span>` : ''}
          <span class="cell-sub">${esc(keyOwnerText(key))}</span>${key.scope === 'tenant' ? '<span class="cell-sub">共享调用按归属账号记录</span>' : ''}</div></td>
        <td>
          <div class="cell-name">
            ${keyStatusPill(key)}
            ${key.status === 'paused' && key.pauseReason ? `<span class="cell-sub" title="${esc(key.pauseReason)}">原因：${esc(key.pauseReason)}</span>` : ''}
            <span class="cell-sub${key.expired ? ' warn' : ''}">${esc(keyValidityText(key, { short: true }))}</span>
          </div>
        </td>
        <td class="num">${fmtInt(requests)}</td>
        <td class="num">${usage.totalTokens ? fmtCompact(usage.totalTokens) : '<span class="dim">0</span>'}</td>
        <td class="num">${rate === null ? '<span class="dim">—</span>' : fmtPct(rate)}</td>
        <td class="nowrap small dim">${fmtTime(usage.lastSeenAt || key.lastUsedAt)}</td>
        <td class="action-col">${keyActionButtons(key)}</td>
      </tr>`;
        })
        .join('')}</tbody>
    </table>
  </div>`;
}

function syncKeyFilters(form) {
  if (!form) return;
  const fd = new FormData(form);
  state.keys.tenantId = String(fd.get('tenant_id') || '');
  state.keys.status = String(fd.get('status') || '');
  state.keys.scope = String(fd.get('scope') || '');
  state.keys.search = String(fd.get('q') || '').trim();
}

function keysPageKey() {
  const f = state.keys;
  return `keys:${state.window}:${f.tenantId}:${f.status}:${f.scope}:${f.search}`;
}

/** 读取 hash 里的查询参数，例如 #/keys?key=key_xxx（用于分享某个密钥的详情链接） */
function hashQuery(name) {
  const hash = String(location.hash || '');
  const index = hash.indexOf('?');
  if (index < 0) return '';
  return new URLSearchParams(hash.slice(index + 1)).get(name) || '';
}

function keysSummaryCards(summary) {
  const s = summary || {};
  return `<div class="kpi-grid">
    ${kpiCard({
      label: '密钥总数',
      value: fmtInt(s.total),
      sub: `活跃 ${fmtInt(s.active)} · 暂停 ${fmtInt(s.paused)} · 吊销 ${fmtInt(s.revoked)}${num(s.deleted) ? ` · 删除 ${fmtInt(s.deleted)}` : ''}`,
      tone: 'cyan',
      windowLabel: '全部',
    })}
    ${kpiCard({
      label: '窗口请求',
      value: fmtInt(s.requests),
      sub: `成功率 ${s.successRate === null || s.successRate === undefined ? '—' : fmtPct(s.successRate)}`,
      tone: 'teal',
    })}
    ${kpiCard({
      label: '窗口 Token',
      value: fmtCompact(s.totalTokens),
      sub: `输入 ${fmtCompact(s.inputTokens)} · 输出 ${fmtCompact(s.outputTokens)}`,
      tone: 'green',
    })}
    ${kpiCard({
      label: '待处理',
      value: fmtInt(num(s.expired) + num(s.expiringSoon)),
      sub: `已过期 ${fmtInt(s.expired)} · 7 天内到期 ${fmtInt(s.expiringSoon)}`,
      tone: 'amber',
      windowLabel: '全部',
    })}
  </div>`;
}

function keysHtml(d) {
  const keys = d.keys || [];
  const summary = d.summary || {};
  const win = d.window || localWindowRange(state.window);
  const tenants = d.tenants || [];
  const tenantManager = Boolean(d.scope && d.scope.tenantManager);
  const users = d.users || [];
  const businesses = d.businesses || [];

  const selectField = (label, name, value, items) => `<label class="field"><span>${esc(label)}</span>
    <select class="select" name="${name}" data-action="key-filter">
      ${items.map(([v, textLabel]) => `<option value="${esc(v)}"${String(value) === String(v) ? ' selected' : ''}>${esc(textLabel)}</option>`).join('')}
    </select></label>`;

  const filters = `<form class="filter-bar" data-form="key-filters">
    ${tenantManager ? '' : selectField('租户', 'tenant_id', state.keys.tenantId, [['', '全部租户'], ...tenants.map((t) => [t.id, `${t.name} · ${t.id}`])])}
    ${selectField('状态', 'status', state.keys.status, [['', '全部状态'], ['active', '活跃'], ['expiring', '7 天内到期'], ['expired', '已过期'], ['paused', '已暂停'], ['revoked', '已吊销'], ['deleted', '已删除']])}
    ${selectField('配发范围', 'scope', state.keys.scope, [['', '全部范围'], ...Object.entries(KEY_SCOPE_META).map(([id, [name]]) => [id, name])])}
    <label class="field grow"><span>搜索</span>
      <input class="input" name="q" value="${esc(state.keys.search)}" placeholder="掩码 / 标签 / 租户 / 用户 / 业务" />
    </label>
    <button class="btn" type="submit">${iconSvg('search', 13)} 查询</button>
    <button class="btn btn-ghost" type="button" data-action="key-reset">重置</button>
  </form>`;

  const issuePanel = tenantManager
    ? (users.length && businesses.length
      ? `<section class="card">
        <div class="card-head">
          <div><h2 class="card-title">为本租户签发</h2><p class="card-hint">租户管理者只能签发项目密钥与自助邀请码；租户超级 / 平台全局密钥需平台管理员</p></div>
        </div>
        <form class="mini-form key-issue-form" data-form="key-issue">
          <div class="row-2">
            <select class="select" name="userId" required>${users.map((u) => `<option value="${esc(u.id)}">${esc(u.id)} · ${esc(u.name)}</option>`).join('')}</select>
            <select class="select" name="businessId" required>${businesses.map((b) => `<option value="${esc(b.id)}">${esc(b.id)} · ${esc(b.name)}</option>`).join('')}</select>
          </div>
          <div class="row-2">
            <select class="select" name="scope"><option value="project">用户专用（绑定业务）</option><option value="invite">自助邀请码（24h 一次性）</option></select>
            <input class="input" name="label" placeholder="用途标签（可选）" />
          </div>
          ${validityFieldsHtml()}
          <button class="btn btn-sm btn-primary" type="submit">${iconSvg('key', 13)} 签发</button>
          <p class="small dim">有效日期按网关当天计算；到期日当天仍可用，过期后调用返回 401 key_expired。邀请码固定 24 小时，不受有效期影响。</p>
        </form>
      </section>`
      : `<section class="card"><p class="small dim">本租户还没有用户或业务，请联系平台管理员补全身份信息后再签发密钥。</p></section>`)
    : '';

  return [
    pageHead({
      title: tenantManager ? '本租户 API Key' : 'API Key 治理',
      sub: windowSub(win, `<span>${tenantManager ? `租户 ${esc(d.scope.tenantId)}` : `${fmtInt(summary.total)} 个密钥`} · 当前 ${fmtInt(keys.length)} 条</span>${d.clock ? `<span class="sep">·</span>${clockText(d.clock)}` : ''}`),
      actions: `<button type="button" class="btn" data-action="key-import">CSV 批量配发</button>
        ${tenantManager ? '' : '<a class="btn btn-sm btn-primary" href="#/entities">单条配发</a>'}`,
    }),
    keysSummaryCards(summary),
    filters,
    issuePanel,
    `<section class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title">密钥清单</h2>
          <p class="card-hint">用量按窗口从请求流水聚合；暂停立即失效且可恢复，吊销不可恢复，删除后从列表隐藏</p>
        </div>
        <span class="badge">${fmtInt(keys.length)} 个</span>
      </div>
      ${keys.length
        ? keyTableHtml(keys, { showTenant: !tenantManager })
        : emptyState({
            title: '没有匹配的密钥',
            desc: state.keys.status || state.keys.scope || state.keys.search || state.keys.tenantId
              ? '调整筛选条件后再试；已删除的密钥需要选择「已删除」状态才能看到。'
              : '请管理员为租户、用户和业务配发密钥。',
            icon: 'key',
            actionHtml: tenantManager ? '' : '<a class="btn btn-sm btn-primary" href="#/entities">去签发</a>',
          })}
      ${keyScopeGuide()}
    </section>`,
  ].join('');
}

async function renderKeys() {
  await runPage(keysPageKey(), {
    skeleton: () => skeletonPage({ kpis: 4, rows: 6 }),
    load: async () => {
      const tenantManager = navScope() === 'tenant';
      const query = {
        window: state.window,
        tenant_id: tenantManager ? '' : state.keys.tenantId,
        status: state.keys.status,
        scope: state.keys.scope,
        q: state.keys.search,
      };
      const requests = [api(`/keys${qs(query)}`)];
      if (tenantManager) {
        requests.push(api('/users'), api('/businesses'));
      } else {
        requests.push(api('/tenants'));
      }
      const [keyPayload, extra, extra2] = await Promise.all(requests);
      return {
        ...keyPayload,
        tenants: tenantManager ? [] : extra.tenants || [],
        users: tenantManager ? extra.users || [] : [],
        businesses: tenantManager ? (extra2 ? extra2.businesses || [] : []) : [],
      };
    },
    render: (d) => {
      setMain(keysHtml(d));
      const requested = hashQuery('key');
      if (requested && state.keyDrawer !== requested) {
        state.keyDrawer = requested;
        openKeyDrawer(requested);
      } else if (!requested) {
        state.keyDrawer = null;
      }
    },
  });
}

/* ------------------------------ 密钥详情抽屉 ------------------------------ */

function keyUsageCards(d) {
  const usage = d.usage || {};
  const lifetime = d.lifetime || {};
  const rate = usage.successRate === null || usage.successRate === undefined ? null : num(usage.successRate);
  return `<div class="key-usage-cards">
    <div class="key-usage-card"><span class="k">窗口请求</span><span class="v">${fmtInt(usage.requests)}</span><span class="s">累计 ${fmtInt(lifetime.requests)}</span></div>
    <div class="key-usage-card"><span class="k">成功率</span><span class="v">${rate === null ? '—' : fmtPct(rate)}</span><span class="s">成功 ${fmtInt(usage.successes)} · 失败 ${fmtInt(usage.failures)} · 取消 ${fmtInt(usage.cancelled)}</span></div>
    <div class="key-usage-card"><span class="k">窗口 Token</span><span class="v">${fmtCompact(usage.totalTokens)}</span><span class="s">输入 ${fmtCompact(usage.inputTokens)} · 输出 ${fmtCompact(usage.outputTokens)} · 缓存 ${fmtCompact(usage.cachedTokens)}</span></div>
    <div class="key-usage-card"><span class="k">平均时延</span><span class="v">${fmtMs(usage.avgLatencyMs)}</span><span class="s">最近调用 ${fmtTime(usage.lastSeenAt || d.key?.lastUsedAt)}</span></div>
  </div>`;
}

function keyTrendBars(series, hourBucket) {
  if (!series || series.length === 0) return `<p class="small dim">该窗口没有调用记录。</p>`;
  const max = Math.max(...series.map((s) => num(s.requests)), 1);
  const first = series[0];
  const last = series[series.length - 1];
  return `<div class="key-trend" role="img" aria-label="窗口内请求趋势">
    ${series
      .map((s) => `<i style="height:${Math.max(4, Math.round((num(s.requests) / max) * 100))}%" title="${esc(fmtBucket(s.bucket, hourBucket))} · ${fmtInt(s.requests)} 次 · ${fmtCompact(s.totalTokens)} Token"></i>`)
      .join('')}
  </div>
  <div class="key-trend-axis"><span>${esc(fmtBucket(first.bucket, hourBucket))}</span><span>峰值 ${fmtInt(max)} 次</span><span>${esc(fmtBucket(last.bucket, hourBucket))}</span></div>`;
}

function keyBreakdownHtml(title, rows, label) {
  const list = rows || [];
  if (list.length === 0) return '';
  return `<div class="detail-section">
    <div class="detail-title">${esc(title)}</div>
    <div class="table-wrap" style="max-height:none">
      <table class="table compact">
        <thead><tr><th>${esc(label)}</th><th class="num">请求</th><th class="num">Token</th><th class="num">成功率</th></tr></thead>
        <tbody>${list
          .map((row) => `<tr>
            <td class="mono small">${text(row.name)}</td>
            <td class="num">${fmtInt(row.requests)}</td>
            <td class="num">${fmtCompact(row.totalTokens)}</td>
            <td class="num">${row.successRate === null || row.successRate === undefined ? '—' : fmtPct(row.successRate)}</td>
          </tr>`)
          .join('')}</tbody>
      </table>
    </div>
  </div>`;
}

function keyRecentHtml(rows, total) {
  const list = rows || [];
  if (list.length === 0) return '';
  return `<div class="detail-section">
    <div class="detail-title">最近调用 · 窗口内共 ${fmtInt(total)} 条</div>
    <div class="table-wrap" style="max-height:none">
      <table class="table compact">
        <thead><tr><th>时间</th><th>模型</th><th>状态</th><th class="num">Token</th><th class="num">时延</th></tr></thead>
        <tbody>${list
          .map((row) => `<tr>
            <td class="mono small nowrap">${fmtTime(row.createdAt)}</td>
            <td class="mono small">${text(row.modelId)}</td>
            <td>${statusPill(row.status)}</td>
            <td class="num">${fmtInt(num(row.inputTokens) + num(row.outputTokens))}</td>
            <td class="num">${fmtMs(row.latencyMs)}</td>
          </tr>`)
          .join('')}</tbody>
      </table>
    </div>
  </div>`;
}

function keyDetailHtml(d) {
  const key = d.key || {};
  const win = d.window || {};
  const lifetime = d.lifetime || {};
  // 只有从未调用过的密钥才允许物理删除（有流水时要保留对账依据）
  const canPurge = num(key.requestCount) === 0 && num(lifetime.requests) === 0;
  const lastSeen = lifetime.lastSeenAt || key.lastUsedAt;
  return `
    <div class="row wrap gap-8">
      ${keyStatusPill(key)}
      ${keyScopePill(key.scope)}
      <span class="small dim">${esc(key.tenantName || key.tenantId || '')} · ${esc(keyOwnerText(key))}</span>
    </div>
    <div class="row-actions" style="justify-content:flex-start">
      ${keyActionButtons(key, { showDetail: false })}
      ${canPurge ? `<button type="button" class="btn btn-sm btn-danger" data-action="key-purge" data-key="${esc(key.id)}" data-label="${esc(key.label || key.maskedKey || key.id)}" title="物理删除（仅限从未调用过的密钥）">${iconSvg('trash', 13)} 彻底删除</button>` : ''}
    </div>
    <div class="detail-section">
      <div class="detail-title">标识与归属</div>
      <div class="detail-grid">
        ${detailItem('密钥 ID', text(key.id), true)}
        ${detailItem('掩码', `${text(key.maskedKey)} <button type="button" class="copy-btn" data-copy="${esc(key.maskedKey)}" title="复制掩码">${iconSvg('copy', 12)}</button>`, true)}
        ${detailItem('用途标签', text(key.label))}
        ${detailItem('所属租户', `${text(key.tenantName)} <span class="dim">${esc(key.tenantId || '')}</span>`)}
        ${detailItem('用户 / 业务', `${text(key.userName || key.userId)} / ${text(key.businessName || key.businessId)}`)}
        ${detailItem('创建时间', fmtTime(key.createdAt), true)}
        ${detailItem('有效日期', keyValidityText(key), true)}
        ${key.expiresOn ? detailItem('剩余天数', key.expired ? '已过期' : `${fmtInt(key.remainingDays)} 天（到期日当天仍可用）`, true) : detailItem('有效期类型', '永久有效', true)}
        ${key.expiresAt ? detailItem('精确到期时间', `${fmtTime(key.expiresAt)}${key.expired ? ' · 已过期' : ''}`, true) : ''}
        ${detailItem('网关当天（判断基准）', esc((d.clock || {}).today || '—'), true)}
        ${detailItem('最近使用', fmtTime(lastSeen), true)}
        ${key.pausedAt ? detailItem('暂停时间', `${fmtTime(key.pausedAt)}${key.pauseReason ? ` · ${esc(key.pauseReason)}` : ''}`, true) : ''}
        ${key.revokedAt ? detailItem('吊销时间', fmtTime(key.revokedAt), true) : ''}
        ${key.deletedAt ? detailItem('删除时间', fmtTime(key.deletedAt), true) : ''}
      </div>
    </div>
    <div class="detail-section">
      <div class="detail-title">用量 · ${fmtTime(win.from)} → ${fmtTime(win.to)}</div>
      ${keyUsageCards(d)}
      ${keyTrendBars(d.series, (d.window || {}).bucket === 'day')}
    </div>
    ${keyBreakdownHtml('按模型', d.models, '模型')}
    ${keyBreakdownHtml('按结果状态', d.statuses, '状态')}
    ${keyBreakdownHtml('按端点', d.endpoints, '端点')}
    ${keyRecentHtml(d.recent, d.recentTotal)}
  `;
}

async function openKeyDrawer(keyId) {
  openDrawer({
    title: 'API Key 详情',
    sub: keyId,
    body: '<div class="sk line w60"></div><div class="sk line w40"></div><div class="sk line w60"></div>',
  });
  try {
    const data = await api(`/keys/${encodeURIComponent(keyId)}/usage${qs({ window: state.window })}`);
    updateDrawerBody(keyDetailHtml(data));
  } catch (err) {
    if (err.status === 401) return;
    updateDrawerBody(errorCard(err.message));
    toast(err.message, 'error');
  }
}

/** 密钥动作完成后：关掉抽屉并刷新当前页面数据 */
async function refreshAfterKeyMutation() {
  closeDrawer();
  if (PAGES[state.route] && PAGES[state.route].render) await PAGES[state.route].render();
}

function showIssuedKeyModal(created) {
  const plaintext = created.plaintext || created.apiKey || '';
  const invite = created.scope === 'invite';
  const applyUrl = created.applyUrl || `${location.origin}/apply/`;
  openModal(
    `<div class="modal-head">
      <div><div class="modal-title">${invite ? '邀请码已生成' : '密钥已签发'}</div></div>
      <button type="button" class="icon-btn" data-modal-close aria-label="关闭">${iconSvg('close')}</button>
    </div>
    <div class="modal-body">
      <div class="key-banner">
        <div class="key-banner-head">${iconSvg('key', 15)} ${invite ? '邀请码 24 小时内有效且只能使用一次' : '明文仅显示一次，关闭后无法再次查看'}</div>
        <div class="key-plain">${esc(plaintext)}</div>
        <div class="key-banner-actions">
          <button type="button" class="btn btn-sm" data-copy="${esc(plaintext)}">${iconSvg('copy', 13)} 复制${invite ? '邀请码' : '明文'}</button>
          ${invite ? `<button type="button" class="btn btn-sm" data-copy="${esc(applyUrl)}">${iconSvg('copy', 13)} 复制申请链接</button>` : ''}
        </div>
        <p class="key-warn">${invite
          ? '把邀请码发给申请人，由其在本网关 /apply/ 页面自助换取项目密钥；兑换后邀请码立即作废。'
          : created.expiresOn
            ? `请立即写入业务系统配置；数据库中只保存哈希与掩码。有效日期 <strong>${esc(created.expiresOn)}</strong>（到期日当天仍可用，次日 00:00 起失效）。`
            : '请立即写入业务系统配置；数据库中只保存哈希与掩码。该密钥永久有效。'}</p>
      </div>
    </div>
    <div class="modal-foot"><button type="button" class="btn btn-primary" data-modal-close>我已保存</button></div>`,
    { narrow: true },
  );
}

/* ------------------------------ 体验分析 ------------------------------ */
/* ------------------------------ 体验分析 ------------------------------ */

const EXPERIENCE_GROUPS = [
  ['server', '服务器'],
  ['user', '用户'],
  ['model', '模型'],
  ['service', '服务'],
  ['business', '业务'],
  ['tenant', '租户'],
  ['deployment', '接入方式'],
];

const DEPLOY_LABEL = { baremetal: '裸金属', loadbalancer: '负载均衡', k8s: 'Kubernetes', cloud: '云服务', unknown: '未标注' };
const SERVER_KIND_LABEL = { baremetal: '裸金属', vm: '虚拟机', k8s: 'K8s', cloud: '云', unknown: '未知' };

/** 维度对比图可切换的指标 */
const EXPERIENCE_METRICS = [
  ['ttft', 'TTFT P95', (row) => row.ttft?.p95, (value) => fmtMs(value)],
  ['itl', 'ITL P95', (row) => row.itl?.p95, (value) => fmtMs(value)],
  ['e2e', '端到端 P95', (row) => row.e2e?.p95, (value) => fmtMs(value)],
  ['requests', '请求量', (row) => row.requests, (value) => fmtInt(value)],
];

function dataSourceLabel(info, sources) {
  if (!info || !info.id) return '默认数据源';
  const matched = (sources || []).find((item) => item.id === info.id);
  return (matched && matched.label) || info.label || info.id;
}

function dataSourceChip(info, sources) {
  if (!info) return '';
  const tone = info.degraded ? 'warn' : info.type === 'remote' ? 'info' : 'success';
  const kind = info.type === 'remote' ? '远端端口' : '本机 SQLite';
  const latency = info.latencyMs === null || info.latencyMs === undefined ? '' : ` · ${info.latencyMs}ms`;
  return `<span class="pill pill-${tone}" title="${esc(`${info.target || ''}${info.reason ? ` — ${info.reason}` : ''}`)}">${iconSvg(info.type === 'remote' ? 'link' : 'box', 12)} ${esc(dataSourceLabel(info, sources))} · ${kind}${latency}</span>`;
}

/** 数据不可用 / 为空 / 部分缺失时的说明条：把"拿不到数据"讲清楚，而不是显示 0 */
function dataNotice(d, { retryLabel = '重试' } = {}) {
  const info = d.dataSourceInfo || {};
  if (d.dataState === 'unavailable') {
    return `<div class="data-state warn">
      <span class="data-state-icon">${iconSvg('alert', 18)}</span>
      <div class="flex-1">
        <strong>该数据源当前不可用，页面没有拿到任何数据</strong>
        <p>${esc(info.reason || '数据源未返回原因')}</p>
        <p class="small dim">数据源：${esc(dataSourceLabel(info, d.sources))}${info.target ? ` · ${esc(info.target)}` : ''}${info.stale ? ' · 展示的是上次成功取数的快照' : ''}</p>
      </div>
      <button type="button" class="btn btn-sm" data-action="retry">${esc(retryLabel)}</button>
    </div>`;
  }
  if (d.dataState === 'empty') {
    return `<div class="data-state empty">
      <span class="data-state-icon">${iconSvg('chart', 18)}</span>
      <div class="flex-1">
        <strong>这个筛选组合在当前窗口内没有调用记录</strong>
        <p>可能是筛选条件太窄（用户 / 模型 / 服务）或时间窗口太短。放宽条件或换一个窗口再看。</p>
      </div>
    </div>`;
  }
  const parts = [];
  const coverage = d.coverage || {};
  if (coverage.ttft === 0) parts.push('TTFT 无样本');
  if (coverage.itl === 0) parts.push('ITL 无样本（窗口内没有流式响应）');
  if (coverage.ttfb === 0) parts.push('上游 TTFB 无样本（历史流水未采集）');
  if (coverage.clientTtfb === 0) parts.push('客户端时延无样本（需要 curl / SDK 上报 x-timing-*）');
  if (parts.length === 0) return '';
  return `<div class="data-state info">
    <span class="data-state-icon">${iconSvg('info', 18)}</span>
    <div class="flex-1"><strong>部分指标拿不到数据</strong><p>${esc(parts.join('；'))}。表格里对应单元格会显示「无样本」，不会用 0 冒充。</p></div>
  </div>`;
}

const EXPERIENCE_BUCKETS = ['1m', '5m', '15m', '30m', '1h', '6h', '1d'];

function bucketText(bucket) {
  if (!bucket) return '自动';
  const matched = /^(\d+)([mhd])$/.exec(bucket);
  if (!matched) return bucket;
  const unit = { m: '分钟', h: '小时', d: '天' }[matched[2]];
  return `每 ${matched[1]} ${unit}`;
}

/** 用户联想：输入姓名或 ID 的任意片段都能命中 */
function matchUsers(query) {
  const users = (state.last.experience && state.last.experience.options && state.last.experience.options.users)
    || (state.options && state.options.users)
    || [];
  const keyword = String(query || '').trim().toLowerCase();
  const list = keyword
    ? users.filter((user) => user.id.toLowerCase().includes(keyword) || String(user.name || '').toLowerCase().includes(keyword))
    : users;
  return { total: users.length, matches: list.slice(0, 8) };
}

function experienceUserInputHtml(f, options) {
  const matched = (options.users || []).find((user) => user.id === f.userId);
  const value = f.userQuery !== '' && f.userQuery !== undefined ? f.userQuery : matched ? matched.name : '';
  const hint = f.userId
    ? matched
      ? `已匹配：${esc(matched.name)}（${esc(matched.id)}）`
      : `未在用户表中找到，按 ID「${esc(f.userId)}」精确过滤`
    : '输入姓名或 ID 可联想，留空表示全部用户';
  return `<label class="field grow user-field"><span>用户</span>
    <div class="combo">
      <input class="input" type="text" name="user_id" value="${esc(value)}" autocomplete="off" spellcheck="false"
        placeholder="输入用户 ID 或姓名，支持关键词" data-action="exp-user-input" aria-autocomplete="list" />
      <div id="exp-user-suggest" class="combo-list" hidden></div>
    </div>
    <span class="hint" id="exp-user-hint">${hint}</span>
  </label>`;
}

function experienceFilterBar(d, sources) {
  const options = d.options || {};
  const f = state.experience;
  const field = (label, name, value, items, placeholder) => `<label class="field"><span>${esc(label)}</span>
    <select class="select" name="${esc(name)}" data-action="exp-filter">
      <option value="">${esc(placeholder)}</option>
      ${(items || []).map((item) => `<option value="${esc(item.id)}"${value === item.id ? ' selected' : ''}>${esc(item.name || item.id)}</option>`).join('')}
    </select>
  </label>`;
  const effectiveBucket = (d.window && d.window.bucket) || '1h';

  return `<form class="filter-bar exp-filters" data-form="experience-filters">
    ${experienceUserInputHtml(f, options)}
    ${field('模型', 'model_id', f.modelId, options.models, '全部模型')}
    ${field('服务', 'service_id', f.serviceId, options.services, '全部服务')}
    ${field('业务', 'business_id', f.businessId, options.businesses, '全部业务')}
    ${field('服务器', 'server_id', f.serverId, options.servers, '全部服务器')}
    <label class="field"><span>时间粒度</span>
      <button type="button" class="btn btn-sm bucket-btn" data-action="exp-bucket-open" title="点击自定义时间粒度">
        ${iconSvg('clock', 13)} ${esc(f.bucket ? bucketText(f.bucket) : `自动 · ${effectiveBucket}`)} <span class="caret">▾</span>
      </button>
    </label>
    <label class="field"><span>数据源</span>
      <select class="select" name="source" data-action="exp-filter">
        <option value="">默认（${esc(dataSourceLabel((sources || []).find((item) => item.default) || {}, sources))}）</option>
        ${(sources || []).map((item) => `<option value="${esc(item.id)}"${state.dataSourceId === item.id ? ' selected' : ''}>${esc(item.label)}（${item.type === 'remote' ? '远端' : '本机'}${item.reachable === false ? ' · 不可用' : ''}）</option>`).join('')}
      </select>
    </label>
    <div class="row gap-8">
      <button type="submit" class="btn btn-sm btn-primary">${iconSvg('search', 13)} 查询</button>
      <button type="button" class="btn btn-sm btn-ghost" data-action="exp-reset">重置</button>
    </div>
  </form>`;
}

/* ------------------------------ 时间粒度弹窗 ------------------------------ */

/**
 * 时间粒度弹窗：体验分析与用量分析共用同一套交互（同一份后端解析逻辑），
 * 只把"作用在哪个页面"作为参数，避免复制两份弹窗代码。
 */
function openBucketModal(page = 'experience') {
  const isUsage = page === 'usage';
  const target = isUsage ? state.usage : state.experience;
  const last = isUsage ? state.last.usage : state.last.experience;
  const current = target.bucket || '';
  const effective = (last && last.window && last.window.bucket) || '1h';
  const action = (name) => (isUsage ? `usage-bucket-${name}` : `exp-bucket-${name}`);
  const { layer } = openModal(
    `<div class="modal-head">
      <div><div class="modal-title">时间粒度</div><div class="modal-sub">每条曲线点覆盖多长时间</div></div>
      <button type="button" class="icon-btn" data-modal-close aria-label="关闭">${iconSvg('close')}</button>
    </div>
    <div class="modal-body">
      <p class="note">自动模式按窗口跨度选择（当前有效值 <span class="mono">${esc(effective)}</span>）。排查短时抖动时把它调细，看长期趋势时调粗。</p>
      <label class="field"><span>自定义粒度</span>
        <input id="bucket-input" class="input mono" value="${esc(current)}" placeholder="5m / 30m / 2h / 1d" autocomplete="off" />
        <span class="hint">支持 m（分钟）/ h（小时）/ d（天），范围 1m ~ 30d</span>
      </label>
      <div class="bucket-presets">
        ${EXPERIENCE_BUCKETS.map((value) => `<button type="button" class="chip${current === value ? ' active' : ''}" data-action="${action('set')}" data-bucket="${value}">${bucketText(value)}</button>`).join('')}
      </div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn" data-action="${action('auto')}">自动</button>
      <button type="button" class="btn" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" data-action="${action('apply')}">应用</button>
    </div>`,
    { narrow: true },
  );
  const input = layer.querySelector('#bucket-input');
  if (input) {
    input.focus();
    input.select();
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        applyBucketValue(input.value, page);
      }
    });
  }
  return layer;
}

function applyBucketValue(raw, page = 'experience') {
  const isUsage = page === 'usage';
  const target = isUsage ? state.usage : state.experience;
  const rerender = () => (isUsage ? renderUsage() : renderExperience());
  const value = String(raw || '').trim().toLowerCase();
  if (value === '') {
    target.bucket = '';
    closeModal();
    rerender();
    return;
  }
  if (!/^(\d+)\s*[mhd]$/.test(value)) {
    toast('粒度格式不正确，示例：5m / 30m / 1h / 1d', 'error');
    return;
  }
  const amount = Number.parseInt(value, 10);
  if (amount < 1) {
    toast('粒度至少为 1m', 'error');
    return;
  }
  target.bucket = `${amount}${value.slice(-1)}`;
  closeModal();
  rerender();
}

function metricCell(metric, formatter = fmtMs) {
  if (!metric || metric.n === 0 || metric.p95 === null || metric.p95 === undefined) {
    return '<span class="dim" title="该指标在此分组内没有任何样本">无样本</span>';
  }
  return `${formatter(metric.p95)}<span class="cell-sub">n=${fmtInt(metric.n)}</span>`;
}

function experienceTable(rows, dimension, { filtered = false } = {}) {
  if (!rows || rows.length === 0) {
    return emptyState({
      title: filtered ? '选择的对象在当前窗口没有数据' : '该维度没有数据',
      desc: filtered
        ? '这些对象可能已经下线，或者在这个时间窗口内没有调用。点「选择对象」重新挑几个。'
        : '换个维度或放宽筛选条件。如果所有维度都是空的，说明这个窗口内确实没有调用。',
      icon: 'chart',
      actionHtml: filtered ? '<button type="button" class="btn btn-sm" data-action="exp-pick-clear">清空选择</button>' : '',
    });
  }
  const kindBadge = (row) => {
    if (dimension === 'server') {
      const kind = row.serverKind || 'unknown';
      return pill(SERVER_KIND_LABEL[kind] || kind, kind === 'baremetal' ? 'success' : 'warn');
    }
    if (dimension === 'deployment') return pill(DEPLOY_LABEL[row.key] || row.key, 'muted');
    return '';
  };
  return `<div class="table-wrap">
    <table class="table">
      <thead><tr>
        <th>${esc(EXPERIENCE_GROUPS.find(([key]) => key === dimension)?.[1] || '维度')}</th>
        <th>${dimension === 'server' || dimension === 'deployment' ? '类型' : '标识'}</th>
        <th class="num">请求</th><th class="num">成功率</th>
        <th class="num">TTFT P50</th><th class="num">TTFT P95</th>
        <th class="num">ITL P95</th><th class="num">端到端 P95</th>
        <th class="num">客户端 TTFB P95</th><th class="num">输出 Token</th>
      </tr></thead>
      <tbody>${rows.map((row) => `<tr>
        <td><div class="cell-name"><span class="name">${esc(row.name || row.key)}</span>${row.name !== row.key ? `<span class="cell-sub mono">${esc(row.key)}</span>` : ''}</div></td>
        <td>${kindBadge(row) || `<span class="small dim mono">${esc(row.key)}</span>`}</td>
        <td class="num">${fmtInt(row.requests)}</td>
        <td class="num">${row.successRate === null ? '—' : fmtPct(row.successRate)}</td>
        <td class="num">${row.ttft?.p50 === null || row.ttft?.p50 === undefined ? '<span class="dim">—</span>' : fmtMs(row.ttft.p50)}</td>
        <td class="num">${metricCell(row.ttft)}</td>
        <td class="num">${metricCell(row.itl)}</td>
        <td class="num">${metricCell(row.e2e)}</td>
        <td class="num">${metricCell(row.clientTtfb)}</td>
        <td class="num">${fmtCompact(row.outputTokens)}</td>
      </tr>`).join('')}</tbody>
    </table>
  </div>`;
}

function experienceKpis(d) {
  const summary = d.summary || {};
  const coverage = d.coverage || {};
  const sample = (key) => (coverage[key] ? `样本 ${fmtInt(coverage[key])}` : '无样本');
  return `<div class="kpi-grid exp-kpis">
    <div class="kpi" data-tone="cyan"><div class="kpi-top"><span class="kpi-label">窗口请求</span></div>
      <div class="kpi-value">${fmtInt(summary.requests)}</div>
      <div class="kpi-sub">成功 ${fmtInt(summary.successes)} · 失败 ${fmtInt(summary.failures)} · 取消 ${fmtInt(summary.cancelled)}</div></div>
    <div class="kpi" data-tone="green"><div class="kpi-top"><span class="kpi-label">成功率</span></div>
      <div class="kpi-value">${summary.successRate === null ? '—' : fmtPct(summary.successRate)}</div>
      <div class="kpi-sub">按请求数加权</div></div>
    <div class="kpi" data-tone="teal"><div class="kpi-top"><span class="kpi-label">TTFT P95</span></div>
      <div class="kpi-value">${summary.ttft?.p95 === null || summary.ttft?.p95 === undefined ? '—' : fmtMs(summary.ttft.p95)}</div>
      <div class="kpi-sub">P50 ${summary.ttft?.p50 === null || summary.ttft?.p50 === undefined ? '—' : fmtMs(summary.ttft.p50)} · ${sample('ttft')}</div></div>
    <div class="kpi" data-tone="amber"><div class="kpi-top"><span class="kpi-label">ITL P95</span></div>
      <div class="kpi-value">${summary.itl?.p95 === null || summary.itl?.p95 === undefined ? '—' : fmtMs(summary.itl.p95)}</div>
      <div class="kpi-sub">相邻 chunk 间隔 · ${sample('itl')}</div></div>
    <div class="kpi" data-tone="cyan"><div class="kpi-top"><span class="kpi-label">端到端 P95</span></div>
      <div class="kpi-value">${summary.e2e?.p95 === null || summary.e2e?.p95 === undefined ? '—' : fmtMs(summary.e2e.p95)}</div>
      <div class="kpi-sub">P50 ${summary.e2e?.p50 === null || summary.e2e?.p50 === undefined ? '—' : fmtMs(summary.e2e.p50)} · ${sample('e2e')}</div></div>
    <div class="kpi" data-tone="violet"><div class="kpi-top"><span class="kpi-label">客户端 TTFB P95</span></div>
      <div class="kpi-value">${summary.clientTtfb?.p95 === null || summary.clientTtfb?.p95 === undefined ? '—' : fmtMs(summary.clientTtfb.p95)}</div>
      <div class="kpi-sub">curl / SDK 上报 · ${sample('clientTtfb')}</div></div>
  </div>`;
}

/** 坐标轴标签：秒级/分钟级桶显示 HH:MM，跨天显示 MM-DD HH:MM，天桶显示 MM-DD */
function bucketAxisLabel(bucket, bucketSeconds, spanMs) {
  const raw = String(bucket || '');
  const iso = raw.length === 10 ? `${raw}T00:00:00Z` : raw;
  const parts = partsOf(iso);
  if (!parts) return raw;
  if (Number(bucketSeconds) >= 86_400) return `${parts.month}-${parts.day}`;
  if (Number(spanMs) > 86_400_000) return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
  return `${parts.hour}:${parts.minute}`;
}

function experienceHtml(d) {
  const sources = d.sources || state.sources || [];
  const f = state.experience;
  const dimension = f.dimension || 'model';
  const allRows = (d.breakdowns && d.breakdowns[dimension]) || [];
  const pickedKeys = (f.picked && f.picked[dimension]) || [];
  const pickedSet = new Set(pickedKeys);
  const rows = pickedKeys.length > 0 ? allRows.filter((row) => pickedSet.has(row.key)) : allRows;
  const series = d.series || [];
  const bucketSeconds = (d.window && d.window.bucketSeconds) || 3600;
  const metric = EXPERIENCE_METRICS.find(([key]) => key === f.metric) || EXPERIENCE_METRICS[0];
  const hasSeries = series.length > 0;
  const dimensionLabel = (EXPERIENCE_GROUPS.find(([key]) => key === dimension) || ['', '维度'])[1];

  const dimensionTabs = `<div class="seg-tabs" role="tablist">${EXPERIENCE_GROUPS.filter(([key]) => key !== 'deployment').map(
    ([key, label]) => `<button type="button" class="seg-tab${key === dimension ? ' active' : ''}" data-action="exp-group" data-group="${key}" role="tab">${label}</button>`,
  ).join('')}</div>`;

  const metricSelect = `<label class="field compact"><span>对比指标</span>
    <select class="select" name="metric" data-action="exp-metric">
      ${EXPERIENCE_METRICS.map(([key, label]) => `<option value="${key}"${key === metric[0] ? ' selected' : ''}>${label}</option>`).join('')}
    </select>
  </label>`;

  const pickButton = `<button type="button" class="btn btn-sm" data-action="exp-pick-open">${iconSvg('filter', 13)} 选择对象 · 已选 ${pickedKeys.length}/${allRows.length}</button>`;

  const chips = pickedKeys.length > 0
    ? `<div class="chips">${rows.map((row) => `<span class="chip">${text(row.name || row.key)}<button type="button" class="chip-x" data-action="exp-unpick" data-key="${esc(row.key)}" aria-label="移除">×</button></span>`).join('')}
        <button type="button" class="btn btn-ghost btn-sm" data-action="exp-pick-clear">清空选择</button></div>`
    : '';

  return [
    pageHead({
      title: '体验分析',
      sub: windowSub(d.window, `<span>${esc(dataSourceLabel(d.dataSourceInfo, sources))}</span><span class="sep">·</span><span>粒度 ${esc(bucketText(d.window && d.window.bucket))}</span>`),
      actions: `<button type="button" class="btn btn-sm" data-action="exp-export">${iconSvg('download', 13)} 导出当前视图 CSV</button>`,
    }),
    experienceFilterBar(d, sources),
    dataNotice(d),
    d.dataState === 'unavailable' ? '' : experienceKpis(d),
    d.dataState === 'unavailable'
      ? ''
      : chartCard({
          title: '请求量趋势',
          hint: `按「${esc(bucketText(d.window && d.window.bucket))}」聚合 · 与下方明细同一窗口`,
          bodyId: 'exp-requests',
          actions: chartActions('exp-requests'),
        }),
    d.dataState === 'unavailable'
      ? ''
      : `<section class="card chart-card">
          <div class="card-head">
            <div><h2 class="card-title">时延趋势（P95）</h2><p class="card-hint">全部来自网关逐请求计时；缺失的点断开而不是补 0。纵轴按 P90 取值，极端长尾不会把其余点压成直线。</p></div>
            <div class="row gap-8">${chartActions('exp-latency')}</div>
          </div>
          <div class="chart-row">
            <div class="chart-block">
              <div class="chart-sub">首字时延 TTFT / 端到端 <span class="dim">（ms）</span></div>
              <div id="exp-latency" class="chart-wrap"></div>
            </div>
            <div class="chart-block narrow">
              <div class="chart-sub">字间间隔 ITL <span class="dim">（ms）</span><span class="chart-sub-actions">${chartActions('exp-itl')}</span></div>
              <div id="exp-itl" class="chart-wrap"></div>
            </div>
          </div>
        </section>`,
    `<section class="card">
      <div class="card-head">
        <div><h2 class="card-title">维度对比</h2><p class="card-hint">按「${esc(dimensionLabel)}」拆开：先看谁慢，再用「选择对象」只留下要对比的几个</p></div>
        <div class="row gap-8">${pickButton}${metricSelect}<button type="button" class="btn btn-ghost btn-sm" data-action="chart-png" data-chart="exp-dim">${iconSvg('download', 13)} 下载图片</button><button type="button" class="btn btn-ghost btn-sm" data-action="chart-csv" data-chart="exp-dim">${iconSvg('download', 13)} 导出 CSV</button></div>
      </div>
      ${dimensionTabs}
      ${chips}
      <div id="exp-dim" class="chart-wrap"></div>
      ${experienceTable(rows, dimension, { filtered: pickedKeys.length > 0 })}
      <p class="note mt-16">TTFT：网关收到请求到首个生成内容；ITL：相邻 chunk 到达间隔（网关逐 chunk 计时）；端到端：请求到响应结束；客户端 TTFB：curl / SDK 通过 <code>x-timing-*</code> 上报。单元格里的 n 是该指标的样本数，n=0 显示「无样本」。</p>
    </section>`,
    hasSeries ? '' : `<p class="note">当前窗口没有可绘制的时间曲线（可能所有调用都发生在同一个时间桶内）。</p>`,
  ].join('');
}

/* ------------------------------ 对象选择弹窗 ------------------------------ */

function openPickModal() {
  const d = state.last.experience;
  const dimension = state.experience.dimension || 'model';
  const rows = (d && d.breakdowns && d.breakdowns[dimension]) || [];
  const picked = new Set((state.experience.picked && state.experience.picked[dimension]) || []);
  const dimensionLabel = (EXPERIENCE_GROUPS.find(([key]) => key === dimension) || ['', '维度'])[1];
  if (rows.length === 0) {
    toast('当前维度没有可对比的对象', 'error');
    return;
  }
  const { layer } = openModal(
    `<div class="modal-head">
      <div><div class="modal-title">选择对比对象</div><div class="modal-sub">维度：${esc(dimensionLabel)} · 共 ${rows.length} 个</div></div>
      <button type="button" class="icon-btn" data-modal-close aria-label="关闭">${iconSvg('close')}</button>
    </div>
    <div class="modal-body">
      <div class="row gap-8 pick-toolbar">
        <button type="button" class="btn btn-sm" data-action="exp-pick-all">全选</button>
        <button type="button" class="btn btn-sm" data-action="exp-pick-none">清空</button>
        <span class="small dim">不选表示展示全部 Top ${rows.length}</span>
      </div>
      <div class="pick-list">
        ${rows.map((row) => `<button type="button" class="pick-row" data-action="exp-pick-toggle" data-key="${esc(row.key)}" aria-pressed="${picked.has(row.key) ? 'true' : 'false'}">
          <span class="pick-check" aria-hidden="true"></span>
          <span class="pick-name">${text(row.name || row.key)}</span>
          <span class="pick-meta mono">${fmtInt(row.requests)} 次 · P95 ${row.ttft && row.ttft.p95 !== null ? fmtMs(row.ttft.p95) : '—'}</span>
        </button>`).join('')}
      </div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" data-action="exp-pick-apply">应用到图表</button>
    </div>`,
    { narrow: true },
  );
  return layer;
}

function togglePickRow(button) {
  const pressed = button.getAttribute('aria-pressed') === 'true';
  button.setAttribute('aria-pressed', pressed ? 'false' : 'true');
}

function setAllPickRows(value) {
  for (const button of document.querySelectorAll('.pick-row[data-key]')) {
    button.setAttribute('aria-pressed', value ? 'true' : 'false');
  }
}

function applyPickedRows() {
  const dimension = state.experience.dimension || 'model';
  const keys = [...document.querySelectorAll('.pick-row[data-key]')]
    .filter((button) => button.getAttribute('aria-pressed') === 'true')
    .map((button) => button.dataset.key);
  state.experience.picked = { ...(state.experience.picked || {}), [dimension]: keys };
  closeModal();
  redrawExperience();
}

/** 用上一次的响应重画（选择对象/取消选择不需要重新取数） */
function redrawExperience() {
  const data = state.last.experience;
  if (!data) {
    renderExperience();
    return;
  }
  setMain(experienceHtml(data));
  drawExperienceCharts(data);
}

function drawExperienceCharts(d) {
  const series = d.series || [];
  const bucketSeconds = (d.window && d.window.bucketSeconds) || 3600;
  const spanMs = (d.window && d.window.from && d.window.to)
    ? Math.max(0, Date.parse(d.window.to) - Date.parse(d.window.from))
    : 0;
  const labels = series.map((row) => bucketAxisLabel(row.bucket, bucketSeconds, spanMs));
  const measure = (element) => Math.max(360, Math.round(element.clientWidth || 900));
  state.last.experience = d;

  const reqBox = document.getElementById('exp-requests');
  if (reqBox) {
    if (!series.length) {
      reqBox.innerHTML = `<div class="chart-empty">${iconSvg('chart', 22)}<span>该窗口没有请求</span></div>`;
    } else {
      reqBox.innerHTML = chartBox(columnChartSvg({
        items: series.map((row, index) => ({ label: labels[index], value: row.requests })),
        width: measure(reqBox),
        height: 200,
        valueFormat: (value) => fmtCompact(value),
        aria: '请求量趋势',
      }));
      bindChartHover(reqBox, labels, (index) => {
        const row = series[index];
        return `<div class="tip-row"><span>请求</span><b>${fmtInt(row.requests)}</b></div>
          <div class="tip-row"><span>成功率</span><b>${row.successRate === null ? '—' : fmtPct(row.successRate)}</b></div>
          <div class="tip-row"><span>失败</span><b>${fmtInt(row.failures)}</b></div>`;
      });
    }
  }

  const latencyBox = document.getElementById('exp-latency');
  if (latencyBox) {
    if (!series.length) {
      latencyBox.innerHTML = `<div class="chart-empty">${iconSvg('chart', 22)}<span>该窗口没有时延样本</span></div>`;
    } else {
      const p95 = (key) => series.map((row) => (row[key] && row[key].n ? row[key].p95 : null));
      latencyBox.innerHTML = chartBox(lineChartSvg({
        series: [
          { name: 'TTFT P95', color: CHART_COLORS.cyan, values: p95('ttft') },
          { name: '端到端 P95', color: CHART_COLORS.violet, values: p95('e2e') },
        ],
        labels,
        width: measure(latencyBox),
        height: 230,
        yFormat: (value) => (value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`),
        aria: '首字与端到端 P95 趋势',
      }));
      bindChartHover(latencyBox, labels, (index) => {
        const row = series[index];
        const line = (name, metric, color) => `<div class="tip-row"><span><i style="background:${color}"></i>${name}</span><b>${metric && metric.n ? fmtMs(metric.p95) : '无样本'}</b></div>`;
        return line('TTFT P95', row.ttft, CHART_COLORS.cyan)
          + line('端到端 P95', row.e2e, CHART_COLORS.violet)
          + `<div class="tip-row"><span>请求</span><b>${fmtInt(row.requests)}</b></div>`;
      });
    }
  }

  // ITL 与 TTFT 差两个数量级，单独一张图，否则会被压成一条贴底的直线
  const itlBox = document.getElementById('exp-itl');
  if (itlBox) {
    if (!series.length) {
      itlBox.innerHTML = `<div class="chart-empty">${iconSvg('chart', 22)}<span>没有 ITL 样本</span></div>`;
    } else {
      itlBox.innerHTML = chartBox(lineChartSvg({
        series: [{ name: 'ITL P95', color: CHART_COLORS.amber, values: series.map((row) => (row.itl && row.itl.n ? row.itl.p95 : null)) }],
        labels,
        width: measure(itlBox),
        height: 200,
        yFormat: (value) => `${Math.round(value)}ms`,
        aria: 'ITL P95 趋势',
      }));
      bindChartHover(itlBox, labels, (index) => {
        const row = series[index];
        return `<div class="tip-row"><span><i style="background:${CHART_COLORS.amber}"></i>ITL P95</span><b>${row.itl && row.itl.n ? fmtMs(row.itl.p95) : '无样本'}</b></div>`
          + `<div class="tip-row"><span>样本</span><b>${fmtInt(row.itl?.n || 0)}</b></div>`;
      });
    }
  }

  const dimBox = document.getElementById('exp-dim');
  if (dimBox) {
    const dimension = state.experience.dimension || 'model';
    const allRows = (d.breakdowns || {})[dimension] || [];
    const picked = (state.experience.picked && state.experience.picked[dimension]) || [];
    const pickedSet = new Set(picked);
    const rows = picked.length > 0 ? allRows.filter((row) => pickedSet.has(row.key)) : allRows;
    const metric = EXPERIENCE_METRICS.find(([key]) => key === state.experience.metric) || EXPERIENCE_METRICS[0];
    const items = rows
      .slice(0, 12)
      .map((row) => ({ label: row.name || row.key, value: metric[2](row) }))
      .filter((item) => item.value !== null && item.value !== undefined && Number.isFinite(Number(item.value)));
    dimBox.innerHTML = items.length
      ? chartBox(barChartSvg({ items, width: measure(dimBox), valueFormat: metric[3], aria: `${dimension} 维度对比` }))
      : `<div class="chart-empty">${iconSvg('chart', 22)}<span>该维度没有可对比的数据</span></div>`;
  }
}

async function renderExperience() {
  const f = state.experience;
  const key = [
    'experience', state.window, state.dataSourceId || 'default', f.userId, f.businessId,
    f.modelId, f.serviceId, f.serverId, f.bucket, f.dimension, f.metric,
  ].join(':');
  await runPage(key, {
    skeleton: () => skeletonPage({ kpis: 6, chart: true, rows: 6 }),
    load: async () => {
      const query = {
        window: state.window,
        source: state.dataSourceId || undefined,
        user_id: f.userId,
        business_id: f.businessId,
        model_id: f.modelId,
        service_id: f.serviceId,
        server_id: f.serverId,
        bucket: f.bucket || undefined,
        dimensions: 'model,service,server,business,user',
        limit: 30,
      };
      const [detail, options, sources] = await Promise.all([
        api(`/experience/detail${qs(query)}`),
        api(`/data/options${qs({ source: state.dataSourceId || undefined })}`).catch(() => ({})),
        loadSources().catch(() => []),
      ]);
      return { ...detail, options: (detail.options && detail.options.users) ? detail.options : options, sources };
    },
    render: (data) => {
      state.options = data.options || state.options;
      setMain(experienceHtml(data));
      drawExperienceCharts(data);
    },
  });
}

/* ------------------------------ SLA ------------------------------ */
function slaHtml(d) {
  const evaluation = d.evaluation || [];
  const win = d.window || {};
  const metCount = evaluation.filter((e) => e.status === 'met').length;
  const breachedCount = evaluation.filter((e) => e.status === 'breached').length;
  const noDataCount = evaluation.filter((e) => e.status !== 'met' && e.status !== 'breached').length;
  const rows = evaluation
    .map((item) => {
      const status = item.status === 'met' ? 'met' : item.status === 'breached' ? 'breached' : 'no_data';
      const statusText = status === 'met' ? '达标' : status === 'breached' ? '未达标' : '无数据';
      return `<tr>
      <td><div class="cell-name"><span class="name">${text(item.name)}</span><span class="cell-sub">${esc(item.id || '')}</span></div></td>
      <td><span class="mono small">${esc(item.scopeType || 'global')} · ${esc(item.scopeId || '*')}</span></td>
      <td><span class="pill pill-${status === 'no_data' ? 'no_data' : status}">${statusText}</span></td>
      <td class="num">${fmtInt(item.requests)}</td>
      <td class="num">${fmtPct(item.successRate)} <span class="dim">/ ${fmtPct(item.targetSuccessRate)}</span></td>
      <td class="num">${fmtMs(item.p95TtftMs)} <span class="dim">/ ${fmtMs(item.targetTtftP95Ms)}</span></td>
      <td class="num">${
        item.targetTpotP95Ms === null || item.targetTpotP95Ms === undefined
          ? `<span class="dim">${fmtMs(item.p95TpotMs)} / 未设目标</span>`
          : `${fmtMs(item.p95TpotMs)} <span class="dim">/ ${fmtMs(item.targetTpotP95Ms)}</span>`
      }</td>
      <td class="num"><button type="button" class="btn btn-sm btn-danger" data-action="sla-delete" data-sla="${esc(item.id)}" data-name="${esc(item.name || '')}">删除</button></td>
    </tr>`;
    })
    .join('');

  const table = evaluation.length
    ? `<div class="table-wrap" style="max-height:none">
      <table class="table">
        <thead><tr>
          <th>策略</th><th>范围</th><th>状态</th><th class="num">请求</th>
          <th class="num">成功率 实际 / 目标</th><th class="num">P95 TTFT 实际 / 目标</th><th class="num">P95 TPOT 实际 / 目标</th><th></th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`
    : emptyState({ title: '还没有 SLA 策略', desc: '用下方表单创建全局或业务级目标，评估结果会随窗口实时计算。', icon: 'sla' });

  return [
    pageHead({
      title: 'SLA 服务目标',
      sub: windowSub(win, `<span>评估基于已记录的 L3 服务层指标</span>`),
      actions: `<span class="head-note">${iconSvg('info', 13)} 达标 ≠ 回答质量达标，仅反映可用性与时延</span>`,
    }),
    `<div class="kpi-grid">
      ${kpiCard({
        label: 'SLA 策略',
        value: fmtInt(evaluation.length),
        tone: 'cyan',
        windowLabel: win.label || state.window,
        sub: `<span>启用 <b>${fmtInt(evaluation.length)}</b> 条</span><span>覆盖全局 / 租户 / 业务</span>`,
      })}
      ${kpiCard({
        label: '达标',
        value: fmtInt(metCount),
        tone: 'green',
        windowLabel: win.label || state.window,
        sub: `<span>窗口内所有已设目标均满足</span>`,
      })}
      ${kpiCard({
        label: '未达标',
        value: fmtInt(breachedCount),
        tone: 'red',
        windowLabel: win.label || state.window,
        sub: `<span>至少一项指标越过目标线</span>`,
      })}
      ${kpiCard({
        label: '无数据',
        value: fmtInt(noDataCount),
        tone: 'amber',
        windowLabel: win.label || state.window,
        sub: `<span>窗口内无请求，不做判定</span>`,
      })}
    </div>`,
    `<section class="card">
      <div class="card-head"><div><h2 class="card-title">评估结果</h2><p class="card-hint">met 达标 / breached 未达标 / no_data 无数据</p></div></div>
      ${table}
    </section>`,
    `<div class="grid grid-2">
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">新增 / 覆盖策略</h2><p class="card-hint">同一 scope 重复提交会覆盖原策略</p></div></div>
        <form data-form="sla">
          <div class="form-grid">
            <label class="field"><span>策略名称</span><input class="input" name="name" placeholder="全局默认 SLA" required /></label>
            <label class="field"><span>作用域类型</span>
              <select class="select" name="scopeType" data-action="sla-scope">
                <option value="global">global（全局）</option>
                <option value="tenant">tenant（租户）</option>
                <option value="business">business（业务）</option>
              </select>
            </label>
            <label class="field"><span>作用域 ID</span><input class="input" name="scopeId" value="*" placeholder="global 用 *；租户 t001；业务 b007" /></label>
            <label class="field"><span>成功率目标（0–1）</span><input class="input" name="targetSuccessRate" type="number" min="0" max="1" step="0.001" value="0.99" /></label>
            <label class="field"><span>P95 TTFT 目标（ms）</span><input class="input" name="targetTtftP95Ms" type="number" min="0" step="1" value="2000" /></label>
            <label class="field"><span>P95 TPOT 目标（ms，可留空）</span><input class="input" name="targetTpotP95Ms" type="number" min="0" step="0.1" placeholder="留空表示不校验" /></label>
          </div>
          <div class="form-actions mt-16"><button class="btn btn-primary" type="submit">保存策略</button><span class="small dim">保存在 SQLite 元数据中，随窗口重新评估</span></div>
        </form>
      </section>
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">评估口径</h2><p class="card-hint">met / breached / no_data 的判定方式</p></div></div>
        <ul class="bullets">
          <li><b>成功率</b>：窗口内 success 请求数 ÷ 总请求数，取消与失败都会拉低该值。</li>
          <li><b>P95 TTFT / TPOT</b>：取自请求级 ttft_ms / tpot_ms，缺少该指标的请求不参与计算。</li>
          <li><b>no_data</b>：窗口内没有请求时不做判定，避免空窗口被误报为达标或违约。</li>
          <li><b>作用域</b>：global 使用 <code>*</code>；tenant 填 t001；business 填 b007。同一作用域只保留一条策略。</li>
          <li><b>边界</b>：SLA 只反映可用性与时延，不代表回答质量；Token 消耗也不等于物理算力消耗。</li>
        </ul>
      </section>
    </div>`,
  ].join('');
}

async function renderSla() {
  const key = `sla:${state.window}`;
  await runPage(key, {
    skeleton: () => skeletonPage({ kpis: 0, rows: 7 }),
    load: () => api(`/sla${qs({ window: state.window })}`),
    render: (d) => setMain(slaHtml(d)),
  });
}

/* ------------------------------ 系统状态 ------------------------------ */
function layerRow(code, name, desc, ok, sideHtml) {
  return `<div class="layer${ok ? '' : ' dim'}">
    <div class="layer-badge">${esc(code)}</div>
    <div class="layer-main">
      <div class="layer-name">${esc(name)}</div>
      <div class="layer-desc">${esc(desc)}</div>
    </div>
    <div class="layer-side">${sideHtml}</div>
  </div>`;
}

function targetHash(target) {
  const m = /#\/([A-Za-z0-9_-]+)/.exec(String(target || ''));
  const key = m ? m[1] : '';
  const map = { tenants: 'entities', users: 'entities', businesses: 'entities', keys: 'entities', requests: 'logs', models: 'models', sla: 'sla' };
  return `#/${map[key] || 'overview'}`;
}

function statusHtml(d) {
  const s = d.status || {};
  const stats = s.storage || {};
  const metering = s.metering || {};
  const queue = metering.queue || {};
  const obs = s.observability || {};
  const engine = obs.engineMetrics || {};
  const npu = obs.npuExporter || {};
  const models = s.models || [];
  const onboarding = s.onboarding || [];
  const auditRows = d.audit || [];
  const counts = s.counts || {};
  const endpointCount = models.reduce((sum, m) => sum + (m.endpoints || []).length, 0);
  const checked = onboarding.filter((o) => o.done).length;
  const queueText = metering.queue
    ? `入队 ${fmtInt(queue.enqueued)} · 写入 ${fmtInt(queue.written)} · 失败 ${fmtInt(queue.errors)}`
    : '—';

  const runtime = `<div class="runtime-grid">
    <div class="rt"><span class="rt-label">版本</span><span class="rt-value">V${esc(s.version || state.version || '0.1.0')}</span></div>
    <div class="rt"><span class="rt-label">运行时长</span><span class="rt-value">${fmtUptime(s.uptimeSeconds)}</span></div>
    <div class="rt"><span class="rt-label">交付版本</span><span class="rt-value">${esc(s.profile || state.profile || '—')}</span></div>
    <div class="rt"><span class="rt-label">服务时间</span><span class="rt-value">${fmtTime(s.serverTime)}</span></div>
    <div class="rt"><span class="rt-label">数据库大小</span><span class="rt-value">${fmtBytes(stats.sizeBytes)}</span></div>
    <div class="rt"><span class="rt-label">日志模式</span><span class="rt-value">${esc(stats.wal || '—')}</span></div>
    <div class="rt" style="grid-column:span 2"><span class="rt-label">存储路径</span><span class="rt-value small">${text(stats.path)}</span></div>
    <div class="rt"><span class="rt-label">保存正文</span><span class="rt-value">${stats.storeContent ? '是' : '否'}</span></div>
    <div class="rt"><span class="rt-label">计量队列</span><span class="rt-value small">${queueText}</span></div>
    <div class="rt"><span class="rt-label">实体数量</span><span class="rt-value">${fmtInt(counts.tenants)} 租户 · ${fmtInt(counts.models)} 模型 · ${fmtInt(counts.keys)} 密钥</span></div>
    <div class="rt"><span class="rt-label">端点数量</span><span class="rt-value">${fmtInt(endpointCount)} 个</span></div>
  </div>`;

  const endpointList = models.length
    ? models
        .map(
          (m) => `<div class="detail-section">
        <div class="detail-title">${esc(m.id)} <span class="dim">· ${esc(m.backendModel || '')}</span></div>
        ${(m.endpoints || [])
          .map(
            (ep) => `<div class="test-row">
            <span class="mono">${text(ep.id)}</span>
            ${healthPill(ep.health)}
            <span class="dim">${esc(ep.protocol || '—')}</span>
            <span class="dim">检查于 ${fmtTime(ep.lastCheckedAt)}</span>
            ${ep.lastError ? `<span class="test-err">${esc(ep.lastError)}</span>` : ''}
            ${ep.enabled === false ? pill('已禁用', 'muted') : ''}
          </div>`,
          )
          .join('')}
      </div>`,
        )
        .join('')
    : emptyState({
        title: '尚未注册模型',
        desc: '登记逻辑模型并绑定端点后，这里会显示健康状态与最近探测结果。',
        actionHtml: '<a class="btn btn-sm btn-primary" href="#/models">去登记模型</a>',
        icon: 'models',
      });

  const layers = `<div class="layer-list">
    ${layerRow('L4', '业务层 · 网关自采', '按租户 / 用户 / 业务记录 Token 与调用量，数据来自网关自身计量', true,
      `${pill('已接入', 'success')}<span class="small dim">${fmtInt(counts.logs)} 条流水</span>`)}
    ${layerRow('L3', '服务层 · 请求观测', 'TTFT / TPOT / 成功率 / 时延，逐请求采集', true,
      `${pill('已接入', 'success')}<span class="small dim">请求级指标实时采集</span>`)}
    ${layerRow('L2', '推理引擎层 · vLLM / MindIE', '引擎侧排队、KV Cache、吞吐等内部指标（可选接入）', !!engine.enabled,
      `${engine.enabled ? pill('已接入', 'success') : pill('未接入', 'muted')}
       <span class="small dim">${engine.enabled ? `间隔 ${fmtMs(engine.intervalMs)}` : '需在配置中启用 engineMetrics 并填写 metricsEndpoint'}</span>
       <button type="button" class="btn btn-sm" data-action="scrape">${iconSvg('refresh', 12)} 手动抓取</button>`)}
    ${layerRow('L1', '硬件层 · NPU Exporter', 'NPU 利用率、显存、温度、功耗（可选接入）', !!npu.enabled,
      `${npu.enabled ? pill('已接入', 'success') : pill('未接入', 'muted')}
       <span class="small dim mono ellipsis" title="${esc(npu.endpoint || '')}">${npu.endpoint ? esc(npu.endpoint) : '未配置 endpoint'}</span>`)}
  </div>
  <p class="note mt-12"><strong>口径说明：</strong>Token 消耗 ≠ 物理算力消耗；服务性能 ≠ 回答质量。L4/L3 数据由网关自采，L2/L1 需额外接入，未接入时不影响计量与 SLA 评估。</p>`;

  const checklist = onboarding.length
    ? `<div class="checklist">${onboarding
        .map(
          (item) => `<a class="check-item${item.done ? ' done' : ''}" href="${esc(targetHash(item.target))}">
        <span class="check-mark">${item.done ? iconSvg('check', 12) : ''}</span>
        <span class="check-label">${esc(item.label)}</span>
        <span class="check-count">${item.count ? fmtInt(item.count) : ''}</span>
        <span class="check-link${item.done ? ' is-done' : ''}">${item.done ? '已完成' : '去处理'}</span>
      </a>`,
        )
        .join('')}</div>`
    : `<p class="small dim">暂无初始化清单。</p>`;

  const auditTable = auditRows.length
    ? `<div class="table-wrap audit-table" style="max-height:360px">
      <table class="table compact">
        <thead><tr><th>时间</th><th>操作人</th><th>动作</th><th>对象</th><th>详情</th><th>来源 IP</th></tr></thead>
        <tbody>${auditRows
          .map(
            (a) => `<tr>
          <td class="nowrap mono small">${fmtTime(a.createdAt)}</td>
          <td class="small">${text(a.actor)}</td>
          <td><span class="mono small">${text(a.action)}</span></td>
          <td class="mono small nowrap">${text(a.targetType)}${a.targetId ? ` · ${esc(a.targetId)}` : ''}</td>
          <td class="detail-cell"><span class="mono ellipsis" title="${esc(a.detail || '')}">${text(a.detail)}</span></td>
          <td class="mono small dim nowrap">${text(a.clientIp)}</td>
        </tr>`,
          )
          .join('')}</tbody>
      </table>
    </div>`
    : `<p class="small dim">暂无审计记录。</p>`;

  return [
    pageHead({
      title: '系统状态',
      sub: `<span>运行时信息、端点健康与四层监控接入情况</span>`,
      actions: `<span class="head-note">${iconSvg('check', 13)} 初始化 ${checked}/${onboarding.length} 项完成</span>`,
    }),
    `<section class="card">
      <div class="card-head"><div><h2 class="card-title">运行时</h2><p class="card-hint">元数据存储于本局点 SQLite，不产生外部依赖</p></div><span class="badge">${endpointCount} 个端点</span></div>
      ${runtime}
    </section>`,
    `<div class="grid grid-2-even">
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">端点健康</h2><p class="card-hint">最近一次探测结果</p></div></div>
        ${endpointList}
      </section>
      <section class="card">
        <div class="card-head"><div><h2 class="card-title">初始化清单</h2><p class="card-hint">从实体、模型到 SLA 的最小闭环</p></div><span class="badge">${checked}/${onboarding.length}</span></div>
        ${checklist}
      </section>
    </div>`,
    `<section class="card">
      <div class="card-head"><div><h2 class="card-title">四层监控矩阵</h2><p class="card-hint">L4 / L3 已接入；L2 / L1 为可选增强</p></div><span class="badge">${obs.samples ? `${fmtInt(obs.samples)} 样本` : '未采样'}</span></div>
      ${layers}
    </section>`,
    `<section class="card">
      <div class="card-head"><div><h2 class="card-title">审计日志（最近 20 条）</h2><p class="card-hint">所有写操作都会落审计</p></div></div>
      ${auditTable}
    </section>`,
  ].join('');
}

async function renderStatus() {
  await runPage('status', {
    skeleton: () => skeletonPage({ kpis: 0, rows: 8 }),
    load: async () => {
      const [status, audit] = await Promise.all([api('/status'), api('/audit?limit=20')]);
      return { status, audit: audit.rows || [] };
    },
    render: (d) => setMain(statusHtml(d)),
  });
}

/* ------------------------------ 设置 ------------------------------ */
function kvRow(key, value) {
  return `<dt>${esc(key)}</dt><dd>${value}</dd>`;
}

function boolText(value) {
  return value ? '<span style="color:#8bf3c9">启用</span>' : '<span class="dim">关闭</span>';
}

/* ------------------------------ 应急密钥（Break-glass） ------------------------------ */

const EMERGENCY_ROLE_META = {
  admin: { label: '平台管理员', tone: 'danger' },
  key_user: { label: '关键用户', tone: 'info' },
  oncall: { label: '值班', tone: 'warn' },
};

const EMERGENCY_STATUS_META = {
  pending: ['待投递', 'warn'],
  delegated: ['已委派', 'info'],
  sending: ['投递中', 'info'],
  sent: ['已发送', 'success'],
  partial: ['部分成功', 'warn'],
  failed: ['失败', 'danger'],
  suppressed: ['已抑制', 'muted'],
  acked: ['已确认', 'success'],
  network_unavailable: ['无外网', 'danger'],
};

function emergencyRolePill(role) {
  const meta = EMERGENCY_ROLE_META[role] || { label: role || '—', tone: 'muted' };
  return pill(meta.label, meta.tone);
}

function emergencyEventPill(status) {
  const meta = EMERGENCY_STATUS_META[status] || [status || '—', 'muted'];
  return pill(meta[0], meta[1]);
}

function emergencySourceBadge(source) {
  if (source === 'env') return '<span class="em-src">由 .env 提供</span>';
  if (source === 'db') return '<span class="em-src">看板配置</span>';
  return '';
}

function emergencyChips(em) {
  const chips = [];
  chips.push(em.enabled ? pill('已启用', 'success') : pill('未启用', 'muted'));
  const network = em.network;
  if (!network) chips.push(pill('联网状态未探测', 'muted'));
  else if (network.online) {
    chips.push(pill(`联网就绪 · ${network.via === 'smtp' ? 'SMTP' : 'HTTP'}${network.latencyMs !== null && network.latencyMs !== undefined ? ` ${network.latencyMs}ms` : ''}`, 'success'));
  } else {
    chips.push(pill('本机离线', 'danger'));
  }
  const leader = em.cluster && em.cluster.leader;
  if (leader) {
    chips.push(pill(leader.nodeId === em.nodeId ? '本节点发信' : `发信节点 ${leader.nodeId}`, leader.nodeId === em.nodeId ? 'info' : 'warn'));
  } else {
    chips.push(pill('未选主', 'muted'));
  }
  if (em.configured && em.configured.recipients > 0) {
    chips.push(pill(`收件人 ${em.configured.recipients}`, 'info'));
  } else {
    chips.push(pill('无收件人', 'danger'));
  }
  if (em.baremetal && em.baremetal.keySet) chips.push(pill('密钥已配置', 'success'));
  else chips.push(pill('密钥未配置', 'warn'));
  return `<div class="chips em-chips">${chips.join('')}</div>`;
}

function emergencyConfigForm(em) {
  const mail = em.mail || {};
  const smtp = em.smtp || {};
  const bm = em.baremetal || {};
  const policy = em.policy || {};
  const envHint = emergencySourceBadge;
  return `<form class="mini-form em-form" data-form="emergency-config">
    <div class="em-section-title">${iconSvg('link', 13)} HTTP 邮件 API（主通道）</div>
    <div class="form-grid">
      <label class="field"><span>供应商 ${envHint(mail.providerSource)}</span>
        <select class="select" name="mail_provider">
          ${['custom', 'resend', 'sendgrid'].map((item) => `<option value="${item}"${(mail.provider || 'custom') === item ? ' selected' : ''}>${item}${item === 'custom' ? '（通用 JSON 信封 / 自定义模板）' : ''}</option>`).join('')}
        </select>
      </label>
      <label class="field"><span>邮件 API 地址 ${envHint(mail.urlSource)}</span>
        <input class="input mono" name="mail_url" value="${esc(mail.url || '')}" placeholder="https://api.resend.com/emails" />
      </label>
      <label class="field"><span>发件人 ${envHint(mail.fromSource)}</span>
        <input class="input mono" name="mail_from" value="${esc(mail.from || '')}" placeholder="gateway@example.com" />
      </label>
      <label class="field"><span>发件人显示名</span>
        <input class="input" name="mail_from_name" value="${esc(mail.fromName || '')}" placeholder="昇腾智能网关应急通道" />
      </label>
      <label class="field"><span>认证头</span>
        <input class="input mono" name="mail_auth_header" value="${esc(mail.authHeader || 'Authorization')}" placeholder="Authorization / x-api-key" />
      </label>
      <label class="field"><span>API Key ${mail.apiKeySet ? `<span class="em-key-mask mono">${esc(mail.apiKeyMasked)}</span>` : '<span class="dim">未配置</span>'}</span>
        <input class="input mono" type="password" name="mail_api_key" autocomplete="new-password" placeholder="${mail.apiKeySet ? '留空表示不修改' : '填写邮件服务的 API Key'}" />
      </label>
      <label class="field"><span>超时（毫秒）</span>
        <input class="input" type="number" name="mail_timeout_ms" min="500" max="120000" step="500" value="${esc(mail.timeoutMs)}" />
      </label>
      <label class="field"><span>重试次数</span>
        <input class="input" type="number" name="mail_retries" min="0" max="4" step="1" value="${esc(mail.retries)}" />
      </label>
    </div>

    <div class="em-section-title">${iconSvg('layers', 13)} SMTP 兜底（内网中继，可选）</div>
    <div class="form-grid">
      <label class="field"><span>SMTP 服务器 ${envHint(smtp.hostSource)}</span>
        <input class="input mono" name="smtp_host" value="${esc(smtp.host || '')}" placeholder="smtp.example.com（留空则只用 HTTP）" />
      </label>
      <label class="field"><span>端口</span>
        <input class="input" type="number" name="smtp_port" min="1" max="65535" value="${esc(smtp.port)}" />
      </label>
      <label class="field"><span>用户名</span>
        <input class="input mono" name="smtp_user" value="${esc(smtp.user || '')}" placeholder="内网中继可留空" />
      </label>
      <label class="field"><span>口令 ${smtp.passSet ? `<span class="em-key-mask mono">${esc(smtp.passMasked)}</span>` : ''}</span>
        <input class="input mono" type="password" name="smtp_pass" autocomplete="new-password" placeholder="${smtp.passSet ? '留空表示不修改' : 'SMTP 口令'}" />
      </label>
      <label class="field full"><span>SMTP 发件人（留空沿用 HTTP 发件人）</span>
        <input class="input mono" name="smtp_from" value="${esc(smtp.from || '')}" placeholder="gateway@example.com" />
      </label>
    </div>

    <div class="em-section-title">${iconSvg('key', 13)} 要交付的裸金属平台 API Key</div>
    <div class="form-grid">
      <label class="field"><span>名称</span>
        <input class="input" name="baremetal_label" value="${esc(bm.label || '')}" placeholder="裸金属平台 API Key" />
      </label>
      <label class="field"><span>密钥 ${bm.keySet ? `<span class="em-key-mask mono">${esc(bm.keyMasked)}</span>` : '<span class="dim">未配置</span>'}</span>
        <input class="input mono" type="password" name="baremetal_key" autocomplete="new-password" placeholder="${bm.keySet ? '留空表示不修改' : 'bm-sk-…（落库自动加密）'}" />
      </label>
      <p class="small dim full">${bm.keySet ? `指纹 ${esc(bm.fingerprint || '—')} · 来源 ${esc(bm.source || 'default')} · 环境变量 ${esc(bm.envName || '')}` : '也可以只放在 .env：SMART_GATE_BAREMETAL_API_KEY=…'}</p>
    </div>

    <div class="em-section-title">${iconSvg('sla', 13)} 策略</div>
    <div class="form-grid">
      <label class="field"><span>冷却期（分钟，同一故障只提醒一次）</span>
        <input class="input" type="number" name="policy_cooldown_minutes" min="0" max="10080" step="1" value="${esc(policy.cooldownMinutes)}" />
      </label>
      <label class="field"><span>连续失败几次触发（自检）</span>
        <input class="input" type="number" name="policy_unhealthy_failures" min="1" max="50" step="1" value="${esc(policy.unhealthyFailures)}" />
      </label>
      <label class="field"><span>失败率阈值（0–1）</span>
        <input class="input" type="number" name="policy_error_rate_threshold" min="0" max="1" step="0.05" value="${esc(policy.errorRateThreshold)}" />
      </label>
      <label class="field"><span>最小样本量（低于此值不判失败率）</span>
        <input class="input" type="number" name="policy_min_samples" min="1" max="1000000" step="1" value="${esc(policy.minSamples)}" />
      </label>
      <label class="field full"><span>Python / 依赖服务健康检查地址（可选，留空则只看网关自身指标）</span>
        <input class="input mono" name="policy_probe_url" value="${esc(policy.probeUrl || '')}" placeholder="http://127.0.0.1:8000/health" />
      </label>
      <label class="check"><input type="checkbox" name="policy_include_key" ${policy.includeKey ? 'checked' : ''} /> 告警邮件附带真实密钥</label>
      <label class="check"><input type="checkbox" name="policy_require_network" ${policy.requireNetwork ? 'checked' : ''} /> 保存/启用前必须验证联网</label>
      <label class="check"><input type="checkbox" name="policy_notify_recovery" ${policy.notifyRecovery ? 'checked' : ''} /> 恢复后补发通知</label>
      <label class="check"><input type="checkbox" name="enabled" ${em.enabled ? 'checked' : ''} /> 启用应急通道</label>
    </div>

    <div class="row wrap gap-8 em-form-actions">
      <button class="btn btn-sm btn-primary" type="submit">${iconSvg('check', 13)} 保存应急配置</button>
      <button class="btn btn-sm" type="button" data-action="emergency-probe">${iconSvg('refresh', 13)} 检测联网</button>
      <button class="btn btn-sm" type="button" data-action="emergency-test">${iconSvg('play', 13)} 发送测试告警</button>
      <button class="btn btn-sm btn-danger" type="button" data-action="emergency-trigger">${iconSvg('alert', 13)} 演练（真实发信）</button>
      <button class="btn btn-sm btn-ghost" type="button" data-action="emergency-clear-key">${iconSvg('trash', 13)} 清空已存密钥</button>
    </div>
    <p class="small dim">说明：环境变量优先于本页；密钥字段留空表示保持原值。保存与启用前会先探测联网，集群内只要有可联网节点也可通过。</p>
  </form>`;
}

function emergencyContactsTable(em) {
  const contacts = (em.contacts && em.contacts.items) || [];
  if (contacts.length === 0) {
    return `<p class="em-empty">还没有应急联系人。点「新增联系人」逐个添加，或下载 CSV 模板批量导入。</p>`;
  }
  return `<div class="table-wrap em-table-wrap">
    <table class="table compact em-table">
      <thead><tr><th>联系人</th><th>角色</th><th>归属</th><th>关联</th><th>状态</th><th class="action-col">操作</th></tr></thead>
      <tbody>${contacts.map((contact) => {
        const flag = (em.contacts.effective || []).find((item) => item.email && contact.email && item.email.toLowerCase() === contact.email.toLowerCase());
        return `<tr>
          <td><div class="cell-name"><span class="name">${text(contact.name)}</span><span class="cell-sub">${esc(contact.email)}${contact.source === 'csv' ? ' · CSV' : ''}</span></div></td>
          <td>${emergencyRolePill(contact.role)}</td>
          <td class="small dim">${esc(contact.tenantId || '全局')}</td>
          <td class="small dim">${esc(contact.userId || contact.businessId || '—')}</td>
          <td><div class="cell-name">${contact.enabled ? pill('启用', 'success') : pill('停用', 'muted')}${flag && flag.getsKey ? '<span class="cell-sub">会收到密钥</span>' : ''}</div></td>
          <td class="action-col">
            <button class="icon-btn" type="button" title="编辑" data-action="emergency-contact-edit" data-id="${esc(contact.id)}">${iconSvg('edit', 14)}</button>
            <button class="icon-btn" type="button" title="${contact.enabled ? '停用' : '启用'}" data-action="emergency-contact-toggle" data-id="${esc(contact.id)}" data-enabled="${contact.enabled ? '1' : '0'}">${contact.enabled ? iconSvg('pause', 14) : iconSvg('play', 14)}</button>
            <button class="icon-btn danger" type="button" title="删除" data-action="emergency-contact-delete" data-id="${esc(contact.id)}" data-name="${esc(contact.name)}">${iconSvg('trash', 14)}</button>
          </td>
        </tr>`;
      }).join('')}</tbody>
    </table>
  </div>`;
}

function emergencyEventsTable(em) {
  const events = em.events || [];
  if (events.length === 0) return `<p class="em-empty">暂无应急事件。可以用「演练」验证链路。</p>`;
  return `<div class="table-wrap em-table-wrap">
    <table class="table compact em-table">
      <thead><tr><th>时间</th><th>类型</th><th>摘要</th><th>状态</th><th class="num">投递</th><th class="action-col">操作</th></tr></thead>
      <tbody>${events.map((event) => `<tr>
        <td class="nowrap small dim">${fmtTime(event.startedAt)}</td>
        <td class="nowrap small">${esc(event.kind)}${event.triggerSource ? `<span class="cell-sub">${esc(event.triggerSource)}</span>` : ''}</td>
        <td><div class="cell-name"><span class="name">${text(event.summary || '—')}</span><span class="cell-sub mono">${esc(event.id)}</span></div></td>
        <td>${emergencyEventPill(event.status)}</td>
        <td class="num">${fmtInt(event.delivered)}/${fmtInt(event.recipients)}${event.failed ? `<span class="em-failed">失败 ${fmtInt(event.failed)}</span>` : ''}</td>
        <td class="action-col">${event.status === 'acked' ? '<span class="small dim">已确认</span>' : `<button class="btn btn-sm btn-ghost" type="button" data-action="emergency-ack" data-id="${esc(event.id)}">${iconSvg('check', 12)} 确认</button>`}</td>
      </tr>`).join('')}</tbody>
    </table>
  </div>`;
}

function emergencyHtml(em) {
  // 租户管理者看不到平台级应急通道：静默隐藏，而不是渲染一张 403 错误卡
  if (em && em.forbidden) return '';
  if (!em) {
    return `<section class="card em-card"><div class="card-head"><div><h2 class="card-title">应急密钥（Break-glass）</h2><p class="card-hint">网关不可用时，自动把裸金属平台 API Key 发给管理员与关键用户</p></div></div>
      <p class="note">应急通道未初始化。请确认使用 node src/main.mjs 启动（脚本/测试环境可能没有挂载该服务）。</p></section>`;
  }
  if (em.error) {
    return `<section class="card em-card"><div class="card-head"><div><h2 class="card-title">应急密钥（Break-glass）</h2><p class="card-hint">网关不可用时，自动把裸金属平台 API Key 发给管理员与关键用户</p></div></div>
      <p class="note">应急通道加载失败：${esc(em.error)}</p></section>`;
  }
  const network = em.network;
  const lastEvent = em.lastEvent;
  const watch = em.watch || {};
  const cluster = em.cluster || {};
  return `<section class="card em-card">
    <div class="card-head">
      <div>
        <h2 class="card-title">${iconSvg('key', 15)} 应急密钥（Break-glass）</h2>
        <p class="card-hint">业务进程崩溃、网关不可用时，自动通过 HTTP 邮件 API（SMTP 兜底）把裸金属平台 API Key 发给平台管理员与策略指定的关键用户</p>
      </div>
      <div class="card-actions">
        ${emergencyChips(em)}
      </div>
    </div>

    <div class="detail-grid em-overview">
      ${detailItem('邮件通道', em.mail && em.mail.url ? `<span class="mono">${esc(em.mail.url)}</span>` : '<span class="dim">未配置 HTTP 邮件 API</span>')}
      ${detailItem('SMTP 兜底', em.smtp && em.smtp.host ? `<span class="mono">${esc(em.smtp.host)}:${esc(em.smtp.port)}${em.smtp.secure ? ' · TLS' : ''}</span>` : '<span class="dim">未配置</span>')}
      ${detailItem('收件人', `${fmtInt(em.contacts.total)} 个（管理员 ${fmtInt(em.contacts.admins)} · 关键用户 ${fmtInt(em.contacts.keyUsers)}${em.contacts.oncall ? ` · 值班 ${fmtInt(em.contacts.oncall)}` : ''}）`)}
      ${detailItem('裸金属密钥', em.baremetal.keySet ? `<span class="mono">${esc(em.baremetal.keyMasked)}</span> <span class="dim">指纹 ${esc(em.baremetal.fingerprint || '—')}</span>` : '<span class="dim">未配置</span>')}
      ${detailItem('主密钥', em.secrets.masterKeySource === 'none' ? '<span class="dim">未初始化（首次保存密钥时自动生成）</span>' : `${esc(em.secrets.masterKeySource)} · ${esc(em.secrets.masterKeyFingerprint || '—')}${em.secrets.masterKeyFile ? `<span class="dim"> （${esc(em.secrets.masterKeyFile)}）</span>` : ''}`)}
      ${detailItem('联网探测', network ? `${network.online ? '<span style="color:#8bf3c9">可达</span>' : '<span style="color:#ffb3b6">不可达</span>'} <span class="dim">${esc(network.target || '')}${network.latencyMs !== null ? ` · ${fmtInt(network.latencyMs)}ms` : ''}</span>${network.error ? `<span class="dim"> · ${esc(network.error)}</span>` : ''}` : '<span class="dim">未探测</span>')}
      ${detailItem('集群', `节点 ${esc(em.nodeId)} · 集群 ${esc(em.clusterId)}${cluster.leader ? ` · 发信节点 ${esc(cluster.leader.nodeId)}` : ' · 未选主'}${cluster.onlinePeers && cluster.onlinePeers.length ? ` · 可联网同伴 ${cluster.onlinePeers.length}` : ''}`)}
      ${detailItem('自检', watch.lastCheckAt ? `${watch.lastResult && watch.lastResult.ok ? '<span style="color:#8bf3c9">健康</span>' : '<span style="color:#ffb3b6">异常</span>'} ${fmtTime(watch.lastCheckAt)} <span class="dim">连续失败 ${fmtInt(watch.consecutiveFailures)} 次</span>` : '<span class="dim">尚未运行（间隔 ' + Math.round((watch.intervalMs || 30000) / 1000) + 's）</span>')}
    </div>

    ${lastEvent ? `<p class="small dim em-last-event">最近事件：${emergencyEventPill(lastEvent.status)} <span class="mono">${esc(lastEvent.id)}</span> · ${fmtTime(lastEvent.startedAt)} · ${esc(lastEvent.summary || '')}${em.cooldownRemainingSeconds > 0 ? ` · 冷却期剩余 ${Math.ceil(em.cooldownRemainingSeconds / 60)} 分钟` : ''}</p>` : ''}

    ${emergencyConfigForm(em)}

    <div class="em-block">
      <div class="em-block-head">
        <div>
          <h3 class="em-block-title">${iconSvg('entities', 14)} 应急联系人（特殊用户）</h3>
          <p class="card-hint">平台管理员与策略指定的关键用户。支持逐条弹窗维护，也可下载 CSV 模板、线下填好后上传。</p>
        </div>
        <div class="row wrap gap-8">
          <button class="btn btn-sm" type="button" data-action="emergency-contact-new">${iconSvg('plus', 13)} 新增联系人</button>
          <button class="btn btn-sm" type="button" data-action="emergency-open-import">${iconSvg('download', 13)} 上传 CSV</button>
          <button class="btn btn-sm btn-ghost" type="button" data-action="emergency-export">${iconSvg('download', 13)} 导出 CSV</button>
          <button class="btn btn-sm btn-ghost" type="button" data-action="emergency-template">${iconSvg('download', 13)} 下载模板</button>
        </div>
      </div>
      ${emergencyContactsTable(em)}
    </div>

    <div class="em-block">
      <div class="em-block-head">
        <div>
          <h3 class="em-block-title">${iconSvg('logs', 14)} 最近应急事件</h3>
          <p class="card-hint">每次触发、抑制、委派与确认都会落库，可作为应急演练与合规审计的证据。</p>
        </div>
      </div>
      ${emergencyEventsTable(em)}
    </div>

    <p class="note em-note">
      <strong>外部看门狗：</strong>网关进程本身崩溃时，进程内自检无法发信，需要在能出网的节点上常驻
      <code>node scripts/emergency-watch.mjs --profile ${esc(state.profile || 'blank')} --once</code>（cron / systemd timer），
      它会直接读数据库并调用同一套应急通道。<br />
      <strong>联网要求：</strong>保存/启用前必须验证联网；集群里只要有一台能出网即可，其它节点会把事件委派给它。
      纯内网环境可取消勾选「保存/启用前必须验证联网」。<br />
      <strong>密钥安全：</strong>裸金属密钥与邮件 API Key 落库前用 AES-256-GCM 加密，主密钥来自
      <code>SMART_GATE_EMERGENCY_SECRET</code> 或 data 目录下的 <code>emergency.key</code>，请随数据库一起备份。
    </p>
  </section>`;
}

function emergencyById(list, id) {
  return (list || []).find((item) => item.id === id) || null;
}

function openEmergencyContactModal(id) {
  const em = (CACHE.settings && CACHE.settings.emergency) || {};
  const contacts = (em.contacts && em.contacts.items) || [];
  const contact = id ? emergencyById(contacts, id) : null;
  const editing = Boolean(contact);
  const body = `<form data-form="emergency-contact" data-id="${esc(editing ? contact.id : '')}">
    <div class="modal-head">
      <div><div class="modal-title">${editing ? '编辑应急联系人' : '新增应急联系人'}</div>
      <div class="modal-sub">平台管理员与关键用户都会收到应急告警；<b>告警邮件里是否附带密钥</b>由策略的 key_roles 决定</div></div>
      <button type="button" class="icon-btn" data-modal-close aria-label="关闭">${iconSvg('close')}</button>
    </div>
    <div class="modal-body">
      <div class="form-grid">
        <label class="field"><span>姓名</span>
          <input class="input" name="name" value="${esc(contact ? contact.name : '')}" placeholder="张运维" />
        </label>
        <label class="field"><span>邮箱（必填）</span>
          <input class="input mono" name="email" type="email" value="${esc(contact ? contact.email : '')}" placeholder="ops@example.com" required />
        </label>
        <label class="field"><span>角色</span>
          <select class="select" name="role">
            ${['admin', 'key_user', 'oncall'].map((role) => `<option value="${role}"${(contact ? contact.role : 'key_user') === role ? ' selected' : ''}>${EMERGENCY_ROLE_META[role].label}</option>`).join('')}
          </select>
        </label>
        <label class="field"><span>状态</span>
          <select class="select" name="enabled">
            <option value="1"${!contact || contact.enabled ? ' selected' : ''}>启用</option>
            <option value="0"${contact && !contact.enabled ? ' selected' : ''}>停用</option>
          </select>
        </label>
        <label class="field"><span>租户 ID（可选）</span>
          <input class="input mono" name="tenantId" value="${esc(contact && contact.tenantId ? contact.tenantId : '')}" placeholder="t001" />
        </label>
        <label class="field"><span>用户 ID（可选）</span>
          <input class="input mono" name="userId" value="${esc(contact && contact.userId ? contact.userId : '')}" placeholder="u001" />
        </label>
        <label class="field"><span>业务 ID（可选）</span>
          <input class="input mono" name="businessId" value="${esc(contact && contact.businessId ? contact.businessId : '')}" placeholder="b001" />
        </label>
        <label class="field full"><span>备注</span>
          <input class="input" name="note" value="${esc(contact && contact.note ? contact.note : '')}" placeholder="值班室 / 平台负责人 / 备份联系方式" />
        </label>
      </div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn" data-modal-close>取消</button>
      <button type="submit" class="btn btn-primary">${editing ? '保存修改' : '添加联系人'}</button>
    </div>
  </form>`;
  openModal(body);
}

function emergencyImportReportHtml(report) {
  if (!report) return '';
  const errors = report.errors || [];
  return `<div class="em-report">
    <div class="em-report-counters">
      <span>解析 ${fmtInt(report.parsed)} 行</span>
      <span class="ok">新增 ${fmtInt(report.created)}</span>
      <span class="warn">更新 ${fmtInt(report.updated)}</span>
      <span class="dim">未变 ${fmtInt(report.unchanged)}</span>
      ${report.mode === 'replace' ? `<span class="danger">删除 ${fmtInt(report.removed)}</span>` : ''}
      <span class="${errors.length ? 'danger' : 'dim'}">错误 ${fmtInt(errors.length)}</span>
      ${report.dryRun ? '<span class="pill pill-info no-dot">预览（未落库）</span>' : ''}
    </div>
    ${errors.length ? `<div class="em-report-errors">${errors.slice(0, 50).map((item) => `<div>第 ${fmtInt(item.line)} 行${item.email ? `（${esc(item.email)}）` : ''}：${esc(item.message)}</div>`).join('')}${errors.length > 50 ? `<div class="dim">还有 ${errors.length - 50} 条错误未展示</div>` : ''}</div>` : ''}
  </div>`;
}

function openEmergencyImportModal() {
  const body = `<div class="modal-head">
      <div><div class="modal-title">上传应急联系人 CSV</div>
      <div class="modal-sub">先「预览校验」确认无错误，再「确认导入」；表头支持中文（姓名/邮箱/角色/租户/用户/业务/启用/备注）</div></div>
      <button type="button" class="icon-btn" data-modal-close aria-label="关闭">${iconSvg('close')}</button>
    </div>
    <div class="modal-body">
      <div class="field"><span>选择 CSV 文件</span>
        <input class="input" type="file" id="em-csv-file" accept=".csv,text/csv" />
      </div>
      <div class="field"><span>CSV 内容（可粘贴或由文件自动填入）</span>
        <textarea class="textarea mono em-csv-text" id="em-csv-text" rows="8" placeholder="name,email,role,tenant_id,user_id,business_id,enabled,note&#10;张运维,ops@example.com,admin,,,,true,值班 A&#10;李关键,li@example.com,key_user,t001,u001,b001,true,业务负责人"></textarea>
      </div>
      <div class="row wrap gap-8">
        <label class="field compact"><span>导入方式</span>
          <select class="select" id="em-csv-mode">
            <option value="merge">合并（保留未出现的联系人）</option>
            <option value="replace">替换（先清空再导入）</option>
          </select>
        </label>
        <button class="btn btn-sm" type="button" data-action="emergency-csv-preview">${iconSvg('search', 13)} 预览校验</button>
        <button class="btn btn-sm btn-ghost" type="button" data-action="emergency-template">${iconSvg('download', 13)} 下载模板</button>
      </div>
      <div id="em-import-report">${emergencyImportReportHtml(null)}</div>
      <p class="small dim">校验规则：邮箱必填且格式正确；角色只接受 admin / key_user / oncall（或中文「管理员 / 关键用户 / 值班」）；同一文件内邮箱不能重复；任何一行出错都不影响其它行导入。</p>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn" data-modal-close>取消</button>
      <button type="button" class="btn btn-primary" data-action="emergency-csv-apply">确认导入</button>
    </div>`;
  openModal(body);
}

async function downloadEmergencyCsv(template = false) {
  try {
    const res = await fetch(`${API_BASE}/emergency/contacts.csv${template ? '?template=1' : ''}`, {
      headers: { 'x-admin-token': state.token || '' },
    });
    if (res.status === 401) {
      handleUnauthorized();
      return;
    }
    if (!res.ok) {
      let message = `下载失败（HTTP ${res.status}）`;
      try {
        const payload = await res.json();
        if (payload && payload.error && payload.error.message) message = payload.error.message;
      } catch {
        /* ignore */
      }
      throw new ApiError(message, res.status, 'download_failed');
    }
    const blob = await res.blob();
    const name = template ? 'emergency-contacts-template.csv' : `emergency-contacts-${dayStamp()}.csv`;
    downloadBlob(blob, name);
    toast(template ? '模板已开始下载' : '联系人 CSV 已开始下载', 'ok');
  } catch (err) {
    if (err.status !== 401) toast(err.message || '下载失败', 'error');
  }
}

function emergencyCsvPayload() {
  const area = document.getElementById('em-csv-text');
  const modeSelect = document.getElementById('em-csv-mode');
  const csv = area ? String(area.value || '') : '';
  if (!csv.trim()) {
    toast('请先选择 CSV 文件或粘贴内容', 'error');
    return null;
  }
  return { csv, mode: modeSelect && modeSelect.value === 'replace' ? 'replace' : 'merge' };
}

async function submitEmergencyConfig(form) {
  const fd = new FormData(form);
  const patch = {
    enabled: fd.get('enabled') === 'on' ? '1' : '0',
    'mail.provider': String(fd.get('mail_provider') || 'custom'),
    'mail.url': String(fd.get('mail_url') || '').trim(),
    'mail.from': String(fd.get('mail_from') || '').trim(),
    'mail.from_name': String(fd.get('mail_from_name') || '').trim(),
    'mail.auth_header': String(fd.get('mail_auth_header') || '').trim(),
    'mail.timeout_ms': Number(fd.get('mail_timeout_ms')) || 10000,
    'mail.retries': Number(fd.get('mail_retries')) || 0,
    'smtp.host': String(fd.get('smtp_host') || '').trim(),
    'smtp.port': Number(fd.get('smtp_port')) || 465,
    'smtp.user': String(fd.get('smtp_user') || '').trim(),
    'smtp.from': String(fd.get('smtp_from') || '').trim(),
    'baremetal.label': String(fd.get('baremetal_label') || '').trim() || '裸金属平台 API Key',
    'policy.cooldown_minutes': Number(fd.get('policy_cooldown_minutes')),
    'policy.unhealthy_failures': Number(fd.get('policy_unhealthy_failures')),
    'policy.error_rate_threshold': Number(fd.get('policy_error_rate_threshold')),
    'policy.min_samples': Number(fd.get('policy_min_samples')),
    'policy.probe_url': String(fd.get('policy_probe_url') || '').trim(),
    'policy.include_key': fd.get('policy_include_key') === 'on' ? '1' : '0',
    'policy.require_network': fd.get('policy_require_network') === 'on' ? '1' : '0',
    'policy.notify_recovery': fd.get('policy_notify_recovery') === 'on' ? '1' : '0',
  };
  const apiKey = String(fd.get('mail_api_key') || '').trim();
  if (apiKey) patch['mail.api_key'] = apiKey;
  const smtpPass = String(fd.get('smtp_pass') || '').trim();
  if (smtpPass) patch['smtp.pass'] = smtpPass;
  const baremetalKey = String(fd.get('baremetal_key') || '').trim();
  if (baremetalKey) patch['baremetal.key'] = baremetalKey;

  try {
    const result = await api('/emergency', { method: 'PATCH', body: patch });
    const status = result.status || {};
    toast(status.enabled ? '应急配置已保存并启用' : '应急配置已保存（未启用）', 'ok');
    if (status.network === null) toast('提示：本机尚未探测到联网状态，可点「检测联网」复查', 'ok');
    await renderSettings();
  } catch (err) {
    if (err.status === 401) return;
    if (err.code === 'emergency_offline') {
      toast('保存被拒绝：本机无法访问邮件通道，且集群内没有可联网节点', 'error');
      return;
    }
    toast(err.message, 'error');
  }
}

async function submitEmergencyContact(form) {
  const fd = new FormData(form);
  const id = String(form.dataset.id || '').trim();
  const payload = {
    name: String(fd.get('name') || '').trim(),
    email: String(fd.get('email') || '').trim(),
    role: String(fd.get('role') || 'key_user'),
    enabled: String(fd.get('enabled') || '1') === '1',
    tenantId: String(fd.get('tenantId') || '').trim() || null,
    userId: String(fd.get('userId') || '').trim() || null,
    businessId: String(fd.get('businessId') || '').trim() || null,
    note: String(fd.get('note') || '').trim() || null,
  };
  try {
    if (id) await api(`/emergency/contacts/${encodeURIComponent(id)}`, { method: 'PATCH', body: payload });
    else await api('/emergency/contacts', { method: 'POST', body: payload });
    closeModal();
    toast(id ? '联系人已更新' : '联系人已添加', 'ok');
    await renderSettings();
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'error');
  }
}

async function runEmergencyAction(action, el) {
  const data = el.dataset || {};
  try {
    if (action === 'emergency-probe') {
      el.disabled = true;
      const result = await api('/emergency/probe', { method: 'POST' });
      const network = result.network || {};
      toast(network.online ? `联网就绪：${network.via === 'smtp' ? 'SMTP' : 'HTTP'}${network.latencyMs !== null ? ` · ${network.latencyMs}ms` : ''}` : `本机无法访问邮件通道：${network.error || '未知原因'}`, network.online ? 'ok' : 'error');
      await renderSettings();
      return;
    }
    if (action === 'emergency-test') {
      el.disabled = true;
      const result = await api('/emergency/test', { method: 'POST', body: {} });
      toast(result.delivered ? `测试邮件已发送（成功 ${result.delivered}，失败 ${result.failed}）` : `测试邮件未送达：${(result.event && result.event.status) || '未知'}`, result.delivered ? 'ok' : 'error');
      await renderSettings();
      return;
    }
    if (action === 'emergency-trigger') {
      const ok = await confirmDialog({
        title: '演练：真实发送应急告警',
        message: '将按当前策略向所有应急联系人真实发送邮件，并按 include_key 决定是否附带裸金属 API Key。确认演练？',
        confirmText: '开始演练',
      });
      if (!ok) return;
      el.disabled = true;
      const result = await api('/emergency/trigger', { method: 'POST', body: { includeKey: true } });
      toast(result.suppressed ? `演练被冷却期抑制（${result.cooldownRemainingSeconds || 0}s 后可再试）` : `演练完成：成功 ${result.delivered || 0}，失败 ${result.failed || 0}${result.delegated ? `，已委派 ${result.node}` : ''}`, 'ok');
      await renderSettings();
      return;
    }
    if (action === 'emergency-clear-key') {
      const ok = await confirmDialog({
        title: '清空已存密钥',
        message: '将清空数据库中的裸金属平台 API Key、邮件 API Key 与 SMTP 口令（.env 中的值不受影响）。确认清空？',
        confirmText: '清空',
      });
      if (!ok) return;
      await api('/emergency', { method: 'PATCH', body: { 'baremetal.key': '', 'mail.api_key': '', 'smtp.pass': '' } });
      toast('已清空数据库中的密钥', 'ok');
      await renderSettings();
      return;
    }
    if (action === 'emergency-contact-new') {
      openEmergencyContactModal(null);
      return;
    }
    if (action === 'emergency-contact-edit') {
      openEmergencyContactModal(data.id);
      return;
    }
    if (action === 'emergency-contact-toggle') {
      const enabled = data.enabled === '1';
      const em = (CACHE.settings && CACHE.settings.emergency) || {};
      const contact = emergencyById((em.contacts && em.contacts.items) || [], data.id);
      if (!contact) return;
      await api(`/emergency/contacts/${encodeURIComponent(data.id)}`, {
        method: 'PATCH',
        body: { enabled: !enabled },
      });
      toast(enabled ? '联系人已停用' : '联系人已启用', 'ok');
      await renderSettings();
      return;
    }
    if (action === 'emergency-contact-delete') {
      const ok = await confirmDialog({
        title: '删除应急联系人',
        message: `删除「${data.name || data.id}」后不会再收到应急告警。确认删除？`,
        confirmText: '删除',
      });
      if (!ok) return;
      await api(`/emergency/contacts/${encodeURIComponent(data.id)}`, { method: 'DELETE' });
      toast('联系人已删除', 'ok');
      await renderSettings();
      return;
    }
    if (action === 'emergency-open-import') {
      openEmergencyImportModal();
      return;
    }
    if (action === 'emergency-template') {
      await downloadEmergencyCsv(true);
      return;
    }
    if (action === 'emergency-export') {
      await downloadEmergencyCsv(false);
      return;
    }
    if (action === 'emergency-csv-preview') {
      const payload = emergencyCsvPayload();
      if (!payload) return;
      const result = await api('/emergency/contacts/import', {
        method: 'POST',
        body: { csv: payload.csv, mode: payload.mode, dryRun: true },
      });
      const box = document.getElementById('em-import-report');
      if (box) box.innerHTML = emergencyImportReportHtml(result.report);
      const errors = (result.report.errors || []).length;
      toast(errors ? `校验完成：${result.report.created} 条可新增，${errors} 条错误` : `校验通过：可新增 ${result.report.created} 条、更新 ${result.report.updated} 条`, errors ? 'error' : 'ok');
      return;
    }
    if (action === 'emergency-csv-apply') {
      const payload = emergencyCsvPayload();
      if (!payload) return;
      if (payload.mode === 'replace') {
        const ok = await confirmDialog({
          title: '替换全部联系人',
          message: '替换模式会先删除现有全部应急联系人，再按 CSV 重建。确认导入？',
          confirmText: '替换导入',
        });
        if (!ok) return;
      }
      const result = await api('/emergency/contacts/import', {
        method: 'POST',
        body: { csv: payload.csv, mode: payload.mode, dryRun: false },
      });
      closeModal();
      const report = result.report || {};
      toast(`导入完成：新增 ${report.created || 0}、更新 ${report.updated || 0}、删除 ${report.removed || 0}、错误 ${(report.errors || []).length}`, (report.errors || []).length ? 'error' : 'ok');
      await renderSettings();
      return;
    }
    if (action === 'emergency-ack') {
      await api(`/emergency/events/${encodeURIComponent(data.id)}/ack`, { method: 'POST' });
      toast('事件已确认', 'ok');
      await renderSettings();
    }
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'error');
  } finally {
    if (el && el.disabled && ['emergency-probe', 'emergency-test', 'emergency-trigger'].includes(action)) {
      el.disabled = false;
    }
  }
}

function settingsHtml(d) {
  const cfg = d.config || {};
  const server = cfg.server || {};
  const storage = cfg.storage || {};
  const metering = cfg.metering || {};
  const aggregation = cfg.aggregation || {};
  const observability = cfg.observability || {};
  const upstream = cfg.upstream || {};
  const engine = observability.engineMetrics || {};
  const npu = observability.npuExporter || {};
  const warnings = cfg.warnings || [];
  const settings = d.settings || {};
  const clock = d.clock || {};
  const emergency = d.emergency || null;
  const offset = num(clock.offsetMinutes);

  return [
    pageHead({
      title: '设置',
      sub: '<span>以下为进程启动时解析出的生效配置，只读展示；时钟偏差可在「时钟与有效期」卡片内修改，应急通道可在「应急密钥」卡片内配置，其余修改请编辑配置文件并重启网关</span>',
      actions: `<a class="btn btn-sm" href="/metrics" target="_blank" rel="noopener">${iconSvg('link', 13)} /metrics</a>
        <a class="btn btn-sm" href="/healthz" target="_blank" rel="noopener">${iconSvg('status', 13)} /healthz</a>`,
    }),
    `<section class="card clock-card">
      <div class="card-head">
        <div>
          <h2 class="card-title">时钟与密钥有效期</h2>
          <p class="card-hint">密钥有效期按「网关当天日期」判断；服务器时钟不准或离线局点无法校时时，用偏差修正</p>
        </div>
        ${pill(offset ? `已修正 ${offset > 0 ? '+' : ''}${offset} 分钟` : '未修正', offset ? 'warn' : 'success')}
      </div>
      <div class="detail-grid clock-grid">
        ${detailItem('网关当天（Asia/Shanghai）', esc(clock.today || '—'), true)}
        ${detailItem('修正后的当前时间', fmtTime(clock.now), true)}
        ${detailItem('服务器真实时间', fmtTime(new Date().toISOString()), true)}
        ${detailItem('当前偏差', `${esc(offset)} 分钟${offset ? `（约 ${(offset / 1440).toFixed(1)} 天）` : ''}`, true)}
      </div>
      <form class="mini-form" data-form="clock">
        <div class="row wrap gap-8 clock-row">
          <input class="input clock-input" type="number" name="offset_minutes" step="1" min="-527040" max="527040" value="${esc(offset)}" placeholder="偏差分钟数，可为负" />
          <button class="btn btn-sm btn-primary" type="submit">${iconSvg('check', 13)} 保存偏差</button>
        </div>
        <div class="row wrap gap-8">
          ${[[0, '不修正'], [60, '+1 小时'], [-60, '-1 小时'], [1440, '+1 天'], [-1440, '-1 天'], [43200, '+30 天'], [-43200, '-30 天']]
            .map(([value, label]) => `<button type="button" class="btn btn-sm btn-ghost" data-action="clock-offset" data-value="${value}">${label}</button>`)
            .join('')}
        </div>
        <p class="small dim">规则：网关当天 &gt; 密钥有效日期才失效，到期日当天仍可用；自助邀请码仍按精确 24 小时。偏差只影响有效期判断与展示，不改写流水时间戳。</p>
      </form>
    </section>`,
    emergencyHtml(emergency),
    warnings.length
      ? `<section class="card"><div class="card-head"><div><h2 class="card-title">配置告警</h2><p class="card-hint">启动时检测到的风险项</p></div></div>
        <div class="warn-list">${warnings.map((w) => `<div class="warn-item">${iconSvg('alert', 15)}<span>${esc(w)}</span></div>`).join('')}</div></section>`
      : `<section class="card"><div class="card-head"><div><h2 class="card-title">配置告警</h2><p class="card-hint">启动时检测到的风险项</p></div>${pill('无告警', 'success')}</div>
        <p class="note">当前配置未检测到明显风险。生产环境建议启用 HTTPS 反向代理，并定期轮换管理令牌。</p></section>`,
    `<div class="config-grid">
      <section class="config-group">
        <h3>${iconSvg('status', 14)} 服务器</h3>
        <dl class="kv">
          ${kvRow('profile', esc(cfg.profile || state.profile || '—'))}
          ${kvRow('host', text(server.host))}
          ${kvRow('port', server.port === undefined ? '—' : esc(server.port))}
          ${kvRow('publicUrl', text(server.publicUrl))}
          ${kvRow('adminPath', text(server.adminPath))}
          ${kvRow('configFile', text(cfg.configFile))}
        </dl>
      </section>
      <section class="config-group">
        <h3>${iconSvg('layers', 14)} 存储</h3>
        <dl class="kv">
          ${kvRow('driver', text(storage.driver))}
          ${kvRow('path', text(storage.path))}
          ${kvRow('storeContent', storage.storeContent ? '开启（保存正文）' : '关闭（不存正文）')}
          ${kvRow('logRetentionDays', storage.logRetentionDays === undefined ? '—' : esc(storage.logRetentionDays))}
          ${kvRow('aggregation.incremental', aggregation.incremental === undefined ? '—' : (aggregation.incremental ? '增量聚合' : '关闭'))}
          ${kvRow('aggregation.retentionDays', aggregation.retentionDays === undefined ? '—' : esc(aggregation.retentionDays))}
        </dl>
      </section>
      <section class="config-group">
        <h3>${iconSvg('usage', 14)} 计量</h3>
        <dl class="kv">
          ${kvRow('injectStreamUsage', boolText(metering.injectStreamUsage))}
          ${kvRow('estimateTokens', boolText(metering.estimateTokens))}
          ${kvRow('slowRequestMs', metering.slowRequestMs === undefined ? '—' : `${esc(metering.slowRequestMs)} ms`)}
          ${kvRow('recordUserAgent', boolText(metering.recordUserAgent))}
        </dl>
      </section>
      <section class="config-group">
        <h3>${iconSvg('models', 14)} 上游</h3>
        <dl class="kv">
          ${kvRow('timeoutMs', upstream.timeoutMs === undefined ? '—' : `${esc(upstream.timeoutMs)} ms`)}
          ${kvRow('userAgent', text(upstream.userAgent))}
          ${kvRow('sessionHeader', text(upstream.sessionHeader))}
        </dl>
      </section>
      <section class="config-group">
        <h3>${iconSvg('chart', 14)} 可观测性</h3>
        <dl class="kv">
          ${kvRow('engineMetrics.enabled', boolText(engine.enabled))}
          ${kvRow('engineMetrics.intervalMs', engine.intervalMs === undefined ? '—' : `${esc(engine.intervalMs)} ms`)}
          ${kvRow('npuExporter.enabled', boolText(npu.enabled))}
          ${kvRow('npuExporter.endpoint', text(npu.endpoint))}
          ${kvRow('npuExporter.intervalMs', npu.intervalMs === undefined ? '—' : `${esc(npu.intervalMs)} ms`)}
        </dl>
      </section>
      <section class="config-group">
        <h3>${iconSvg('key', 14)} 已存设置</h3>
        ${
          Object.keys(settings).length
            ? `<dl class="kv">${Object.entries(settings).map(([k, v]) => kvRow(k, esc(typeof v === 'object' ? JSON.stringify(v) : v))).join('')}</dl>`
            : '<p class="small dim">暂无键值设置。</p>'
        }
      </section>
    </div>`,
    `<section class="card">
      <div class="card-head"><div><h2 class="card-title">数据说明</h2><p class="card-hint">关于留存与隐私的边界</p></div></div>
      <p class="note">
        <strong>不存正文：</strong>${storage.storeContent ? '当前已开启 storeContent，会保留请求/响应正文，请确认合规要求。' : '默认不保存请求与响应正文（storeContent=false），仅记录 Token、时延、状态等元数据。'}<br />
        <strong>保留天数：</strong>${aggregation.retentionDays === undefined ? '—' : `${esc(aggregation.retentionDays)} 天`}（由 aggregation.retentionDays 控制），超期流水会被清理。<br />
        <strong>成本口径：</strong>Go 订阅制下上游可能返回 costUsd=0，此时看板显示 “—”，属正常现象。<br />
        <strong>监控边界：</strong>L4/L3 由网关自采；L2/L1 需配置 engineMetrics 与 NPU Exporter 后才有数据。
      </p>
    </section>`,
  ].join('');
}

async function renderSettings() {
  await runPage('settings', {
    skeleton: () => skeletonPage({ kpis: 0, rows: 8 }),
    load: async () => {
      const data = await api('/settings');
      let emergency = null;
      try {
        emergency = await api('/emergency');
      } catch (err) {
        // 应急通道故障不应该让整个设置页打不开；租户管理者则直接隐藏该卡片
        if (err.status === 401) throw err;
        emergency = err.status === 403 ? { forbidden: true } : { error: err.message };
      }
      return { ...data, emergency };
    },
    render: (d) => setMain(settingsHtml(d)),
  });
}

/* ------------------------------ 模态框 / 抽屉 ------------------------------ */
let activeModal = null;

function openModal(html, { narrow = false, onClose = null } = {}) {
  modalRoot.innerHTML = `<div class="modal-layer"><div class="modal${narrow ? ' narrow' : ''}">${html}</div></div>`;
  const layer = modalRoot.firstElementChild;
  const onKey = (event) => {
    if (event.key === 'Escape') close();
  };
  const close = () => {
    if (!activeModal) return;
    modalRoot.innerHTML = '';
    document.removeEventListener('keydown', onKey);
    activeModal = null;
    if (onClose) onClose();
  };
  activeModal = { close, onKey };
  document.addEventListener('keydown', onKey);
  layer.addEventListener('click', (event) => {
    if (event.target === layer || event.target.closest('[data-modal-close]')) close();
  });
  return { close, layer };
}

function closeModal() {
  if (activeModal) activeModal.close();
  else modalRoot.innerHTML = '';
}

function confirmDialog({ title, message, confirmText = '确认', danger = true }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const { close, layer } = openModal(
      `<div class="modal-head">
        <div><div class="modal-title">${esc(title)}</div></div>
        <button type="button" class="icon-btn" data-modal-close aria-label="关闭">${iconSvg('close')}</button>
      </div>
      <div class="modal-body"><p class="note">${esc(message)}</p></div>
      <div class="modal-foot">
        <button type="button" class="btn" data-confirm="no">取消</button>
        <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-confirm="yes">${esc(confirmText)}</button>
      </div>`,
      { narrow: true, onClose: () => finish(false) },
    );
    layer.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-confirm]');
      if (!btn) return;
      finish(btn.dataset.confirm === 'yes');
      close();
    });
  });
}

function openDrawer({ title, sub = '', body }) {
  drawerRoot.innerHTML = `<div class="drawer-layer open">
    <aside class="drawer" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="drawer-head">
        <div><div class="drawer-title">${esc(title)}</div><div class="drawer-sub">${esc(sub)}</div></div>
        <button type="button" class="icon-btn" data-drawer-close aria-label="关闭抽屉">${iconSvg('close')}</button>
      </div>
      <div class="drawer-body">${body}</div>
    </aside>
  </div>`;
  const layer = drawerRoot.firstElementChild;
  layer.addEventListener('click', (event) => {
    if (event.target === layer || event.target.closest('[data-drawer-close]')) closeDrawer();
  });
  document.body.style.overflow = 'hidden';
}

function updateDrawerBody(html) {
  const box = drawerRoot.querySelector('.drawer-body');
  if (box) box.innerHTML = html;
}

function closeDrawer() {
  drawerRoot.innerHTML = '';
  document.body.style.overflow = '';
}

/* =============================================================================
 * 调测沙盒（V0.14）
 *
 * 这个页面刻意不做"写死表单"：左侧的身份、模型、场景、参数全部来自后端
 * /admin/api/debug/catalog 的场景声明；右侧结果按 resultKind 选择渲染器。
 *
 * 因此后续新增能力（业务分流策略、自动 Batch 调度、灰度路由……）时：
 *   1. 后端注册新场景（src/debug/scenarios/*.mjs）；
 *   2. 若沿用已有 resultKind（chat / route / batch / probe / convert），前端零改动；
 *   3. 只有全新的结果形态才需要在 DEBUG_RESULT_RENDERERS 里补一个函数。
 * ========================================================================== */

let debugAbort = null;

/** 结果渲染器注册表：key = 后端场景声明里的 resultKind */
const DEBUG_RESULT_RENDERERS = {
  chat: debugChatResult,
  route: debugRouteResult,
  batch: debugBatchResult,
  probe: debugProbeResult,
  convert: debugConvertResult,
  generic: debugGenericResult,
};

function dbgState() {
  return state.debug;
}

function debugCatalog() {
  return dbgState().catalog;
}

function debugScenario(id) {
  const catalog = debugCatalog();
  if (!catalog || !catalog.scenarios.length) return null;
  const wanted = id === undefined ? dbgState().scenarioId : id;
  return catalog.scenarios.find((item) => item.id === wanted) || catalog.scenarios[0];
}

/** 场景参数默认值（布尔一律给 false，数字允许为空） */
function debugScenarioDefaults(scenario) {
  const params = {};
  for (const field of (scenario && scenario.params) || []) {
    if (field.type === 'boolean') params[field.name] = field.default === true;
    else if (field.default === undefined || field.default === null) params[field.name] = '';
    else params[field.name] = field.default;
  }
  return params;
}

function debugEndpoints() {
  const catalog = debugCatalog();
  const model = ((catalog && catalog.options.models) || []).find((item) => item.id === dbgState().modelId);
  return model ? model.endpoints || [] : [];
}

function debugUsersOfTenant(tenantId) {
  const catalog = debugCatalog();
  return ((catalog && catalog.options.users) || [])
    .filter((user) => user.tenantId === tenantId && user.status === 'active');
}

function debugBusinessesOfTenant(tenantId) {
  const catalog = debugCatalog();
  return ((catalog && catalog.options.businesses) || [])
    .filter((business) => business.tenantId === tenantId && business.status === 'active');
}

/** 把本地选择对齐到目录：失效的身份/模型/端点回落到默认值，场景参数补默认值 */
function applyDebugDefaults(catalog) {
  const d = dbgState();
  if (!catalog.scenarios.length) {
    d.scenarioId = '';
    d.params = {};
    return;
  }
  const scenario = catalog.scenarios.find((item) => item.id === d.scenarioId)
    || catalog.scenarios.find((item) => item.id === catalog.defaults.scenarioId)
    || catalog.scenarios[0];
  if (scenario.id !== d.scenarioId || !d.params || Object.keys(d.params).length === 0) {
    d.params = debugScenarioDefaults(scenario);
  }
  d.scenarioId = scenario.id;

  const tenants = catalog.options.tenants;
  if (!tenants.some((tenant) => tenant.id === d.identity.tenantId)) {
    d.identity.tenantId = catalog.defaults.tenantId || (tenants[0] && tenants[0].id) || '';
  }
  const users = debugUsersOfTenant(d.identity.tenantId);
  if (!users.some((user) => user.id === d.identity.userId)) {
    d.identity.userId = users.some((user) => user.id === catalog.defaults.userId)
      ? catalog.defaults.userId
      : (users[0] && users[0].id) || '';
  }
  const businesses = debugBusinessesOfTenant(d.identity.tenantId);
  if (!businesses.some((business) => business.id === d.identity.businessId)) {
    d.identity.businessId = businesses.some((business) => business.id === catalog.defaults.businessId)
      ? catalog.defaults.businessId
      : (businesses[0] && businesses[0].id) || '';
  }
  const models = catalog.options.models.filter((model) => model.enabled);
  if (!models.some((model) => model.id === d.modelId)) {
    d.modelId = models.some((model) => model.id === catalog.defaults.modelId)
      ? catalog.defaults.modelId
      : (models[0] && models[0].id) || '';
  }
  if (d.endpointId && !debugEndpoints().some((endpoint) => endpoint.id === d.endpointId)) {
    d.endpointId = '';
  }
}

async function ensureDebugCatalog(force = false) {
  const d = dbgState();
  if (d.catalog && !force) return d.catalog;
  const [catalog, history] = await Promise.all([
    api('/debug/catalog'),
    api('/debug/runs?limit=10').catch(() => ({ runs: [], total: 0 })),
  ]);
  d.catalog = catalog;
  d.history = history.runs || [];
  d.historyTotal = history.total || 0;
  applyDebugDefaults(catalog);
  return catalog;
}

async function refreshDebugHistory() {
  const payload = await api('/debug/runs?limit=10').catch(() => null);
  if (!payload) return;
  dbgState().history = payload.runs || [];
  dbgState().historyTotal = payload.total || 0;
}

/* ------------------------------ 页面骨架 ------------------------------ */

async function renderDebug({ force = false } = {}) {
  const d = dbgState();
  if (!d.catalog) setMain(skeletonPage({ kpis: 0, rows: 8 }));
  let catalog;
  try {
    catalog = await ensureDebugCatalog(force);
  } catch (err) {
    if (err.status === 401) return;
    setMain(debugUnavailableHtml(err));
    return;
  }
  if (state.route !== 'debug') return;
  setMain(debugPageHtml(catalog));
}

function debugUnavailableHtml(err) {
  const code = err && err.code;
  const hint = code === 'debug_disabled'
    ? '调测沙盒在配置里被关闭了（debug.enabled=false）。改配置文件后重启网关即可，不需要清库。'
    : code === 'debug_not_authorized'
      ? '当前 API Key 未被授权调测。请平台（或本租户）管理员在「调测沙盒 → 授权用户」里打开该 Key 的调测权限。'
      : code === 'debug_scope_denied'
        ? '当前令牌没有这个范围的调测权限（租户管理者只能模拟本租户）。'
        : (err && err.message) || '调测沙盒不可用';
  return `${pageHead({ title: '调测沙盒', sub: '模拟任意身份 · 选模型 · 看结果与性能' })}
    <div class="card error-card">
      <span class="err-icon">${iconSvg('alert', 20)}</span>
      <div class="flex-1">
        <strong>无法打开调测沙盒</strong>
        <p>${esc(hint)}</p>
        ${code ? `<p class="small dim">错误码：<code>${esc(code)}</code></p>` : ''}
      </div>
      <button type="button" class="btn btn-sm" data-action="retry">重试</button>
    </div>`;
}

function debugActorLabel(actor) {
  if (!actor) return '—';
  if (actor.role === 'admin') return '平台管理员';
  if (actor.role === 'tenant_admin') return `租户管理者 · ${actor.tenantId || ''}`;
  return `授权用户 · ${actor.tenantId || ''}`;
}

function debugPageHtml(catalog) {
  const d = dbgState();
  const scenario = debugScenario();
  const banners = [];
  if (!catalog.capabilities.canSimulateAnyTenant) {
    banners.push(`<div class="inline-note">${iconSvg('info', 14)}<span>当前身份 <b>${esc(debugActorLabel(catalog.actor))}</b> 只能模拟本租户（${esc(catalog.actor.tenantId || '—')}）内的用户与业务。</span></div>`);
  }
  if (catalog.limits.storeContent === false) {
    banners.push(`<div class="inline-note">${iconSvg('info', 14)}<span>debug.store_content=false：调测历史只保留性能与用量，不保留 Prompt 与回答正文。</span></div>`);
  }
  return `${pageHead({
    title: '调测沙盒',
    sub: `${esc(catalog.profile)} · ${esc(debugActorLabel(catalog.actor))} · ${catalog.scenarios.length} 个场景`,
    actions: `<button type="button" class="btn btn-sm" data-action="debug-refresh">${iconSvg('refresh', 13)} 刷新目录</button>`,
    note: `<span class="head-note">${iconSvg('flask', 13)} 真实链路 · 不写业务流水</span>`,
  })}
  ${banners.join('')}
  <div class="debug-layout">
    <div class="debug-side">
      ${debugIdentityCard(catalog)}
      ${debugScenarioCard(catalog, scenario)}
    </div>
    <div class="debug-main">
      ${debugResultCard(scenario)}
      ${debugHistoryCard()}
      ${debugAuthCard(catalog)}
    </div>
  </div>`;
}

function debugIdentityCard(catalog) {
  const d = dbgState();
  const tenants = catalog.options.tenants;
  const users = debugUsersOfTenant(d.identity.tenantId);
  const businesses = debugBusinessesOfTenant(d.identity.tenantId);
  const models = catalog.options.models.filter((model) => model.enabled);
  const endpoints = debugEndpoints();
  const tenantLocked = !catalog.capabilities.canSimulateAnyTenant;
  const option = (value, label, selected) => `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(label)}</option>`;
  return `<div class="card">
    <div class="card-head">
      <div>
        <div class="card-title">模拟身份与模型</div>
        <div class="card-hint">调测不需要真实 API Key，但权限判定仍按所选身份执行</div>
      </div>
    </div>
    <div class="form-grid">
      <label class="field"><span>租户${tenantLocked ? '（已锁定）' : ''}</span>
        <select class="select" data-action="debug-identity" data-field="tenantId"${tenantLocked ? ' disabled' : ''}>
          ${tenants.map((tenant) => option(tenant.id, `${tenant.name} · ${tenant.id}`, tenant.id === d.identity.tenantId)).join('')}
        </select>
      </label>
      <label class="field"><span>用户</span>
        <select class="select" data-action="debug-identity" data-field="userId">
          ${users.length ? users.map((user) => option(user.id, `${user.name} · ${user.id}`, user.id === d.identity.userId)).join('') : '<option value="">（本租户没有可用用户）</option>'}
        </select>
      </label>
      <label class="field"><span>业务</span>
        <select class="select" data-action="debug-identity" data-field="businessId">
          ${businesses.length ? businesses.map((business) => option(business.id, `${business.name} · ${business.id}`, business.id === d.identity.businessId)).join('') : '<option value="">（本租户没有可用业务）</option>'}
        </select>
      </label>
      <label class="field"><span>逻辑模型</span>
        <select class="select" data-action="debug-model">
          ${models.length ? models.map((model) => option(model.id, `${model.id} · ${model.endpoints.length} 端点`, model.id === d.modelId)).join('') : '<option value="">（还没有可用模型）</option>'}
        </select>
      </label>
      <label class="field full"><span>指定端点（可选）</span>
        <select class="select" data-action="debug-endpoint">
          <option value=""${d.endpointId ? '' : ' selected'}>自动：按权重轮询 + 健康度决定</option>
          ${endpoints.map((endpoint) => option(endpoint.id, `${endpoint.id} · ${endpoint.protocol} · ${endpoint.health}${endpoint.enabled ? '' : ' · 已停用'}`, endpoint.id === d.endpointId)).join('')}
        </select>
      </label>
    </div>
    <p class="small dim">身份决定模型可见性与计量归属；指定端点用于复现「必须命中某个后端」的问题。</p>
  </div>`;
}

function debugScenarioCard(catalog, scenario) {
  const d = dbgState();
  if (!scenario) {
    return `<div class="card">${emptyState({ title: '没有已注册的调测场景', desc: '检查 src/debug/scenarios/ 是否注册成功。', icon: 'flask' })}</div>`;
  }
  const grouped = catalog.groups.map((group) => {
    const items = catalog.scenarios.filter((item) => item.group === group);
    return `<div class="debug-group">
      <div class="debug-group-title">${esc(group)}</div>
      <div class="debug-scenario-grid">
        ${items.map((item) => `<button type="button" class="debug-scenario${item.id === scenario.id ? ' active' : ''}" data-action="debug-scenario" data-scenario="${esc(item.id)}">
          <span class="ds-title">${esc(item.title)}</span>
          <span class="ds-sub">${esc(item.description)}</span>
        </button>`).join('')}
      </div>
    </div>`;
  }).join('');
  return `<div class="card">
    <div class="card-head">
      <div><div class="card-title">调测场景</div><div class="card-hint">${esc(scenario.description)}</div></div>
      <div class="card-actions">
        ${pill(scenario.resultKind, 'info')}
        ${scenario.supportsStream ? pill('流式', 'success') : ''}
      </div>
    </div>
    ${grouped}
    <form class="mini-form" data-form="debug-run" autocomplete="off">
      <div class="form-grid">
        ${scenario.params.map((field) => debugField(field, catalog)).join('')}
      </div>
      ${scenario.notes && scenario.notes.length ? `<ul class="bullets debug-notes">${scenario.notes.map((note) => `<li>${esc(note)}</li>`).join('')}</ul>` : ''}
      <div class="form-actions">
        <button class="btn btn-primary" type="submit"${d.running ? ' disabled' : ''}>${iconSvg('play', 14)} ${d.running ? '执行中…' : '执行调测'}</button>
        ${d.running ? '<button class="btn btn-danger" type="button" data-action="debug-cancel">停止</button>' : ''}
        <span class="spacer"></span>
        <span class="small dim">超时上限 ${fmtInt(catalog.limits.timeoutMs)} ms · 结果不写入业务流水</span>
      </div>
    </form>
  </div>`;
}

/** 参数控件：新增字段类型时在这里补一个 case（后端 PARAM_TYPES 同步） */
function debugField(field, catalog) {
  const d = dbgState();
  const value = d.params[field.name];
  const full = field.full || field.type === 'textarea' || field.type === 'json' ? ' full' : '';
  const hint = field.hint ? `<span class="hint">${esc(field.hint)}</span>` : '';
  const required = field.required ? ' <b class="dbg-req">*</b>' : '';
  const name = esc(field.name);
  const label = esc(field.label);
  switch (field.type) {
    case 'textarea':
      return `<label class="field${full}"><span>${label}${required}</span>
        <textarea class="textarea" name="${name}" rows="${field.rows || 4}" placeholder="${esc(field.placeholder || '')}">${esc(value == null ? '' : value)}</textarea>${hint}</label>`;
    case 'json':
      return `<label class="field${full}"><span>${label}${required}</span>
        <textarea class="textarea mono" name="${name}" rows="${field.rows || 6}" placeholder="${esc(field.placeholder || '{ }')}">${esc(typeof value === 'string' ? value : JSON.stringify(value == null ? {} : value, null, 2))}</textarea>${hint}</label>`;
    case 'number':
      return `<label class="field"><span>${label}${required}</span>
        <input class="input" type="number" name="${name}" value="${value === '' || value == null ? '' : esc(value)}"
          ${field.min === undefined ? '' : `min="${field.min}"`} ${field.max === undefined ? '' : `max="${field.max}"`} step="${field.step || 1}"
          placeholder="${esc(field.placeholder || '')}" />${hint}</label>`;
    case 'boolean':
      return `<label class="check${full}"><input type="checkbox" name="${name}"${value ? ' checked' : ''} /> <span>${label}</span>${hint}</label>`;
    case 'select':
      return `<label class="field${full}"><span>${label}${required}</span>
        <select class="select" name="${name}">
          ${(field.options || []).map((option) => `<option value="${esc(option.value)}"${String(value) === String(option.value) ? ' selected' : ''}>${esc(option.label)}</option>`).join('')}
        </select>${hint}</label>`;
    case 'endpoint': {
      const endpoints = debugEndpoints();
      return `<label class="field${full}"><span>${label}${required}</span>
        <select class="select" name="${name}">
          <option value=""${d.endpointId ? '' : ' selected'}>自动（按权重轮询）</option>
          ${endpoints.map((endpoint) => `<option value="${esc(endpoint.id)}"${endpoint.id === d.endpointId ? ' selected' : ''}>${esc(endpoint.id)} · ${esc(endpoint.health)}</option>`).join('')}
        </select>${hint}</label>`;
    }
    case 'service': {
      const services = (catalog.options.services || []);
      return `<label class="field${full}"><span>${label}${required}</span>
        <select class="select" name="${name}">
          <option value=""${value ? '' : ' selected'}>全部服务</option>
          ${services.map((service) => `<option value="${esc(service.id)}"${service.id === value ? ' selected' : ''}>${esc(service.name || service.id)} · ${esc(service.id)}</option>`).join('')}
        </select>${hint}</label>`;
    }
    case 'model': {
      const models = catalog.options.models.filter((model) => model.enabled);
      return `<label class="field${full}"><span>${label}${required}</span>
        <select class="select" name="${name}">
          ${models.map((model) => `<option value="${esc(model.id)}"${model.id === value ? ' selected' : ''}>${esc(model.id)}</option>`).join('')}
        </select>${hint}</label>`;
    }
    default:
      return `<label class="field${full}"><span>${label}${required}</span>
        <input class="input" type="text" name="${name}" value="${esc(value == null ? '' : value)}" placeholder="${esc(field.placeholder || '')}" />${hint}</label>`;
  }
}

/* ------------------------------ 结果区 ------------------------------ */

function debugRunStatusPill(run) {
  if (!run) return '';
  const map = { success: ['成功', 'success'], error: ['失败', 'danger'] };
  const hit = map[run.status] || [run.status || '—', 'muted'];
  return pill(hit[0], hit[1]);
}

function debugResultCard(scenario) {
  const d = dbgState();
  const sub = d.result
    ? `${esc(d.result.run.scenarioTitle)} · ${esc(d.result.run.id)} · ${fmtTime(d.result.run.createdAt)}`
    : d.running ? '请求已发出，等待上游…' : '执行后在这里查看回答、性能与轨迹';
  const actions = d.running
    ? `${pill('执行中', 'warn')}<button type="button" class="btn btn-sm btn-danger" data-action="debug-cancel">${iconSvg('close', 13)} 停止</button>`
    : d.result ? debugRunStatusPill(d.result.run) : '';
  const head = `<div class="card-head">
      <div><div class="card-title">调测结果</div><div class="card-hint">${sub}</div></div>
      <div class="card-actions">${actions}</div>
    </div>`;
  if (d.running) return `<div class="card">${head}${debugLiveHtml()}</div>`;
  if (d.error && !d.result) {
    return `<div class="card">${head}
      <div class="error-card">
        <span class="err-icon">${iconSvg('alert', 18)}</span>
        <div class="flex-1"><strong>调测失败</strong><p>${esc(d.error.message || '未知错误')}</p>
        ${d.error.code ? `<p class="small dim">错误码：<code>${esc(d.error.code)}</code></p>` : ''}</div>
      </div>
    </div>`;
  }
  if (!d.result) {
    return `<div class="card">${head}${emptyState({
      title: '还没有运行结果',
      desc: '左侧选择场景与身份，点「执行调测」。流式场景会逐字出现在这里。',
      icon: 'flask',
      actionHtml: `<span class="small dim">也可以直接用脚本调测：node scripts/debug.mjs --scenario chat</span>`,
    })}</div>`;
  }
  return `<div class="card">${head}${debugTabsHtml()}${debugResultBody(scenario)}</div>`;
}

function debugTabsHtml() {
  const d = dbgState();
  const tabs = [
    ['result', '结果'],
    ['perf', '性能'],
    ['trace', '轨迹'],
    ['raw', '原始报文'],
  ];
  return `<div class="seg-tabs">
    ${tabs.map(([key, label]) => `<button type="button" class="seg-tab${d.tab === key ? ' active' : ''}" data-action="debug-tab" data-tab="${key}">${label}</button>`).join('')}
  </div>`;
}

function debugResultBody(scenario) {
  const d = dbgState();
  const payload = (d.result && d.result.result) || {};
  if (d.tab === 'perf') return debugPerfHtml(payload, d.result);
  if (d.tab === 'trace') return debugTraceHtml(payload.trace || []);
  if (d.tab === 'raw') return debugRawHtml(payload.raw || {});
  const kind = (scenario && scenario.resultKind) || 'generic';
  const render = DEBUG_RESULT_RENDERERS[kind] || DEBUG_RESULT_RENDERERS.generic;
  return render(payload, d.result);
}

function debugLiveHtml() {
  const d = dbgState();
  return `<div class="debug-live-head">
      <span class="dbg-live-dot"></span>
      <span id="dbg-live-status">${d.liveText ? '正在生成…' : '等待首个事件…'}</span>
      <span class="small dim" id="dbg-live-ttft">${d.liveTtft == null ? '' : `首字 ${fmtMs(d.liveTtft)}`}</span>
      <span class="spacer"></span>
      <span class="small dim" id="dbg-live-chars">${fmtInt(d.liveText.length)} 字符</span>
    </div>
    <div class="debug-live" id="dbg-live-content">${esc(d.liveText)}</div>
    <div class="debug-trace" id="dbg-trace-live">
      ${(d.liveStages || []).map((entry) => debugTraceRow(entry)).join('')}
    </div>`;
}

function debugTraceRow(entry) {
  const detail = entry.detail ? clip(JSON.stringify(entry.detail), 220) : '';
  return `<div class="debug-trace-row">
    <span class="mono dim">+${fmtNum(entry.at, 1)}ms</span>
    <span class="debug-trace-name">${esc(entry.name)}</span>
    <span class="debug-trace-detail mono">${esc(detail)}</span>
  </div>`;
}

function clip(value, max) {
  const text = value === null || value === undefined ? '' : String(value);
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function debugKpi(label, value, sub = '') {
  return `<div class="debug-kpi">
    <span class="debug-kpi-label">${esc(label)}</span>
    <span class="debug-kpi-value">${value}</span>
    ${sub ? `<span class="debug-kpi-sub">${esc(sub)}</span>` : ''}
  </div>`;
}

function debugPerfHtml(payload, result) {
  const perf = payload.perf || {};
  const meta = (result && result.meta) || {};
  const kpis = [
    debugKpi('TTFT 首字', fmtMs(perf.ttftMs), '用户真正感知到的等待'),
    debugKpi('TTFB 响应头', fmtMs(perf.ttfbMs), '含连接与排队'),
    debugKpi('端到端', fmtMs(perf.latencyMs), perf.stream ? '流式' : '非流式'),
    debugKpi('生成阶段', fmtMs(perf.generationMs), '首字之后的时间'),
    debugKpi('输出速率', perf.tokensPerSecond == null ? '—' : `${fmtNum(perf.tokensPerSecond, 2)} tok/s`, '按生成阶段折算'),
    debugKpi('输入 / 输出', `${fmtInt(perf.inputTokens)} / ${fmtInt(perf.outputTokens)}`, `用量来源 ${perf.usageSource || '—'}`),
    debugKpi('流式事件', perf.chunks == null ? '—' : fmtInt(perf.chunks), '上游 chunk 数'),
    debugKpi('运行总时长', fmtMs(meta.durationMs), '含网关侧开销'),
  ];
  const bars = debugStageBars(payload.trace || []);
  return `<div class="debug-kpis">${kpis.join('')}</div>
    ${perf.note ? `<p class="small dim">${esc(perf.note)}</p>` : ''}
    ${bars}
    <p class="small dim">口径：TTFT 指首个内容 token 到达浏览器侧；TTFB 指上游响应头返回。两者之差包含上游排队与 prefill。</p>`;
}

function debugStageBars(trace) {
  if (!trace || trace.length < 2) return '';
  const rows = [];
  let max = 0;
  for (let i = 1; i < trace.length; i += 1) {
    const gap = Number(trace[i].at) - Number(trace[i - 1].at);
    if (!Number.isFinite(gap) || gap < 0) continue;
    max = Math.max(max, gap);
    rows.push({ name: trace[i].name, gap, from: trace[i - 1].name });
  }
  if (!rows.length) return '';
  return `<div class="debug-bars">
    <div class="debug-bars-title">阶段耗时</div>
    ${rows.map((row) => `<div class="debug-bar-row">
      <span class="debug-bar-label">${esc(row.name)}</span>
      <span class="debug-bar-track"><i style="width:${max > 0 ? Math.max(2, (row.gap / max) * 100) : 2}%"></i></span>
      <span class="mono dim">${fmtMs(row.gap)}</span>
    </div>`).join('')}
  </div>`;
}

function debugTraceHtml(trace) {
  if (!trace || !trace.length) return emptyState({ title: '没有轨迹记录', desc: '该场景可能没有产生阶段事件。', icon: 'layers' });
  return `<div class="debug-trace debug-trace-full">
    ${trace.map((entry) => debugTraceRow(entry)).join('')}
  </div>`;
}

function debugRawHtml(raw) {
  if (!raw || (!raw.request && !raw.response)) {
    return emptyState({ title: '没有原始报文', desc: '预演类场景不发起上游请求，因此没有报文可看。', icon: 'box' });
  }
  const block = (title, value) => `<div class="debug-raw-block">
    <div class="debug-raw-title">${esc(title)}</div>
    <pre class="debug-pre">${esc(JSON.stringify(value, null, 2))}</pre>
  </div>`;
  return `<div class="debug-raw-grid">
    ${block('上游请求', raw.request || {})}
    ${block('上游响应', raw.response || {})}
    ${raw.events ? block('流式事件样本', raw.events) : ''}
  </div>`;
}

/* 结果渲染器（按 resultKind） */

function debugChatResult(payload) {
  const out = payload.output || {};
  const usage = out.usage || {};
  const chips = [
    pill(`finish: ${out.finishReason || '—'}`, 'muted'),
    pill(`usage: ${usage.usageSource || '—'}`, 'info'),
    pill(`输入 ${fmtInt(usage.inputTokens)} / 输出 ${fmtInt(usage.outputTokens)}`, 'muted'),
    usage.cachedTokens ? pill(`缓存命中 ${fmtInt(usage.cachedTokens)}`, 'success') : '',
  ].filter(Boolean);
  const aggregated = out.aggregated ? debugAggregateHtml(out.aggregated, '重复采样汇总') : '';
  const samples = out.samples && out.samples.length ? debugSamplesTable(out.samples) : '';
  return `<div class="chips">${chips.join('')}</div>
    <div class="debug-answer">${out.content ? esc(out.content) : '<span class="dim">（空回答）</span>'}</div>
    ${aggregated}${samples}`;
}

function debugAggregateHtml(aggregate, title) {
  if (!aggregate) return '';
  const ttft = aggregate.ttft || {};
  const latency = aggregate.latency || {};
  return `<div class="debug-aggregate">
    <div class="debug-bars-title">${esc(title)}</div>
    <div class="debug-kpis">
      ${debugKpi('请求 / 成功', `${fmtInt(aggregate.requests)} / ${fmtInt(aggregate.successes)}`, `成功率 ${aggregate.successRate == null ? '—' : fmtPct(aggregate.successRate, 1)}`)}
      ${debugKpi('TTFT p50 / p95', ttft.p50 == null ? '仅流式统计' : `${fmtMs(ttft.p50)} / ${fmtMs(ttft.p95)}`, '首字时延分位')}
      ${debugKpi('端到端 p50 / p95', `${fmtMs(latency.p50)} / ${fmtMs(latency.p95)}`, '总耗时分位')}
      ${debugKpi('吞吐', aggregate.requestsPerSecond == null ? '—' : `${fmtNum(aggregate.requestsPerSecond, 2)} req/s`, aggregate.tokensPerSecond == null ? '' : `${fmtNum(aggregate.tokensPerSecond, 2)} tok/s`)}
    </div>
  </div>`;
}

function debugSamplesTable(samples) {
  return `<div class="table-wrap debug-table">
    <table class="table">
      <thead><tr><th>#</th><th>状态</th><th>TTFT</th><th>端到端</th><th>输出 Token</th><th>速率</th><th>说明</th></tr></thead>
      <tbody>
        ${samples.map((sample) => `<tr>
          <td class="mono">${esc(sample.index ?? sample.slot ?? '')}</td>
          <td>${sample.ok === false ? pill('失败', 'danger') : pill('成功', 'success')}</td>
          <td class="mono">${fmtMs(sample.perf && sample.perf.ttftMs)}</td>
          <td class="mono">${fmtMs(sample.perf && sample.perf.latencyMs)}</td>
          <td class="mono">${fmtInt(sample.perf && sample.perf.outputTokens)}</td>
          <td class="mono">${sample.perf && sample.perf.tokensPerSecond != null ? `${fmtNum(sample.perf.tokensPerSecond, 1)} tok/s` : '—'}</td>
          <td class="small dim ellipsis">${esc((sample.error && (sample.error.message || sample.error.code)) || clip(sample.content || '', 80) || '—')}</td>
        </tr>`).join('')}
      </tbody>
    </table>
  </div>`;
}

function debugRouteResult(payload) {
  const out = payload.output || {};
  const decision = out.decision || {};
  const candidates = out.candidates || [];
  const visibility = out.visibility || {};
  const request = out.request || {};
  const candidateRows = candidates.map((item) => `<tr>
    <td class="mono">${esc(item.id)}${item.selected ? ` ${pill('命中', 'success')}` : ''}</td>
    <td>${esc(item.protocol || '—')}</td>
    <td class="mono">${fmtInt(item.weight)}</td>
    <td>${item.health === 'healthy' ? pill('healthy', 'success') : item.health === 'down' ? pill('down', 'danger') : pill(item.health || 'unknown', 'warn')}</td>
    <td>${item.enabled ? '<span class="dim">启用</span>' : '<span class="dim">停用</span>'}</td>
    <td class="small dim ellipsis">${esc(item.baseUrl || '')}</td>
  </tr>`).join('');
  return `<div class="debug-kpis">
    ${debugKpi('命中端点', esc(decision.endpointId || '—'), decision.endpointBaseUrl || '')}
    ${debugKpi('协议', esc(decision.clientProtocol || '—') + ' → ' + esc(decision.upstreamProtocol || '—'), '客户端 → 上游')}
    ${debugKpi('候选端点', fmtInt(visibility.modelCount == null ? candidates.length : candidates.length), decision.reason || '')}
    ${debugKpi('会话 ID', `<span class="mono small">${esc(decision.sessionId || '—')}</span>`, '会话亲和 / 前缀缓存依据')}
  </div>
  <div class="inline-note">${iconSvg('info', 14)}<span>${esc(visibility.note || '')}</span></div>
  <div class="debug-bars-title">候选端点</div>
  <div class="table-wrap debug-table">
    <table class="table">
      <thead><tr><th>端点</th><th>协议</th><th>权重</th><th>健康</th><th>状态</th><th>地址</th></tr></thead>
      <tbody>${candidateRows}</tbody>
    </table>
  </div>
  <div class="debug-raw-block">
    <div class="debug-raw-title">将发往上游的请求（${esc(request.method || 'POST')} ${esc(request.url || '')}）</div>
    <pre class="debug-pre">${esc(JSON.stringify({ headers: request.headers || {}, body: request.body || {} }, null, 2))}</pre>
  </div>`;
}

function debugBatchResult(payload) {
  const out = payload.output || {};
  const aggregate = out.aggregate || {};
  const samples = (out.samples || []).map((sample) => ({
    index: sample.slot,
    ok: sample.ok,
    perf: sample,
    error: sample.error,
  }));
  return `${debugAggregateHtml(aggregate, '批聚合结果')}
    <div class="debug-kpis">
      ${debugKpi('批数 / 批大小', `${fmtInt(aggregate.batches)} / ${fmtInt(aggregate.batchSize)}`, `窗口 ${fmtInt(aggregate.windowMs)} ms`)}
      ${debugKpi('有效批大小', fmtNum(aggregate.effectiveBatchSize, 2), '平均每批实际条数')}
      ${debugKpi('墙钟耗时', fmtMs(aggregate.wallMs), '从首条到末条完成')}
      ${debugKpi('逐条吞吐', aggregate.tokensPerSecond == null ? '—' : `${fmtNum(aggregate.tokensPerSecond, 2)} tok/s`, aggregate.note || '')}
    </div>
    ${samples.length ? debugSamplesTable(samples) : ''}
    ${(out.failures || []).length ? `<div class="warn-list">${out.failures.map((failure) => `<div class="warn-item">${iconSvg('alert', 13)}<span>${esc(failure.message || failure.code)}</span></div>`).join('')}</div>` : ''}`;
}

function debugProbeResult(payload) {
  const out = payload.output || {};
  const probes = out.probes || [];
  const aggregate = out.aggregate || {};
  const rows = probes.map((probe) => `<tr>
    <td class="mono">${esc(probe.endpointId || probe.serviceId || '—')}</td>
    <td class="small dim ellipsis">${esc(probe.baseUrl || '')}${probe.path ? esc(probe.path) : ''}</td>
    <td>${probe.ok ? pill('可达', 'success') : pill(probe.allowed === false ? '被白名单拒绝' : '不可达', 'danger')}</td>
    <td class="mono">${probe.status ? esc(probe.status) : '—'}</td>
    <td class="mono">${fmtMs(probe.latencyMs)}</td>
    <td class="small dim ellipsis">${esc(probe.error || probe.preview || '')}</td>
  </tr>`).join('');
  return `<div class="debug-kpis">
    ${debugKpi('探测目标', fmtInt(aggregate.endpoints == null ? aggregate.services : aggregate.endpoints), `可达 ${fmtInt(aggregate.reachable)}`)}
    ${debugKpi('平均延迟', fmtMs(aggregate.avgLatencyMs), aggregate.maxLatencyMs == null ? '' : `最大 ${fmtMs(aggregate.maxLatencyMs)}`)}
    ${debugKpi('最小对话', out.ping ? (out.ping.ok ? '成功' : '失败') : '未执行', out.ping ? `TTFB ${fmtMs(out.ping.ttfbMs)}` : 'endpoint-probe 的 chatPing 参数')}
  </div>
  <div class="table-wrap debug-table">
    <table class="table">
      <thead><tr><th>目标</th><th>地址</th><th>结果</th><th>状态码</th><th>延迟</th><th>说明</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
  ${out.ping && out.ping.content ? `<div class="debug-raw-block"><div class="debug-raw-title">最小对话回答</div><pre class="debug-pre">${esc(out.ping.content)}</pre></div>` : ''}`;
}

function debugConvertResult(payload) {
  const out = payload.output || {};
  const request = out.request || {};
  const direction = out.direction || {};
  return `<div class="chips">
    ${pill(`${direction.from || '?'} → ${direction.to || '?'}`, 'info')}
    ${out.response ? pill('已真实调用上游', 'success') : pill('仅转换', 'muted')}
  </div>
  <div class="debug-raw-grid">
    <div class="debug-raw-block">
      <div class="debug-raw-title">源请求（${esc(direction.from || '?')}）</div>
      <pre class="debug-pre">${esc(JSON.stringify(request.source || {}, null, 2))}</pre>
    </div>
    <div class="debug-raw-block">
      <div class="debug-raw-title">转换后（${esc(direction.to || '?')}）</div>
      <pre class="debug-pre">${esc(JSON.stringify(request.converted || {}, null, 2))}</pre>
    </div>
  </div>
  ${out.content ? `<div class="debug-raw-block"><div class="debug-raw-title">回答</div><div class="debug-answer">${esc(out.content)}</div></div>` : ''}
  ${out.response ? `<div class="debug-raw-block"><div class="debug-raw-title">响应元信息</div><pre class="debug-pre">${esc(JSON.stringify(out.response, null, 2))}</pre></div>` : ''}`;
}

function debugGenericResult(payload) {
  return `<pre class="debug-pre">${esc(JSON.stringify(payload.output == null ? payload : payload.output, null, 2))}</pre>`;
}

/* ------------------------------ 历史与授权 ------------------------------ */

function debugHistoryCard() {
  const d = dbgState();
  const rows = d.history.map((item) => `<tr>
    <td class="nowrap">${esc(item.scenarioTitle || item.scenarioId)}<span class="cell-sub mono">${esc(item.id)}</span></td>
    <td>${item.status === 'success' ? pill('成功', 'success') : pill('失败', 'danger')}</td>
    <td class="small nowrap">${esc(`${item.tenantId || '—'} / ${item.userId || '—'} / ${item.businessId || '—'}`)}</td>
    <td class="mono nowrap">${esc(item.modelId || '—')}</td>
    <td class="mono nowrap">${fmtMs(item.ttftMs)}</td>
    <td class="mono nowrap">${fmtMs(item.latencyMs)}</td>
    <td class="small dim nowrap">${fmtTime(item.createdAt)}</td>
    <td class="right nowrap">
      <button type="button" class="icon-btn" data-action="debug-run-open" data-run="${esc(item.id)}" title="查看详情" aria-label="查看详情">${iconSvg('search', 14)}</button>
      <button type="button" class="icon-btn danger" data-action="debug-run-delete" data-run="${esc(item.id)}" title="删除记录" aria-label="删除记录">${iconSvg('trash', 14)}</button>
    </td>
  </tr>`).join('');
  return `<div class="card">
    <div class="card-head">
      <div><div class="card-title">调测历史</div><div class="card-hint">显示 ${fmtInt(d.history.length)} / ${fmtInt(d.historyTotal)} 条 · 仅管理员与授权用户可见 · 不进业务流水</div></div>
      <div class="card-actions">
        <button type="button" class="btn btn-sm btn-ghost" data-action="debug-history-refresh">${iconSvg('refresh', 13)} 刷新</button>
        <button type="button" class="btn btn-sm btn-ghost" data-action="debug-history-clear">${iconSvg('trash', 13)} 清空</button>
      </div>
    </div>
    ${d.history.length
      ? `<div class="table-wrap"><table class="table debug-history-table">
          <thead><tr><th>场景</th><th>状态</th><th>身份</th><th>模型</th><th>TTFT</th><th>端到端</th><th>时间</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>`
      : emptyState({ title: '还没有调测记录', desc: '每次执行都会留下一条记录，可用于复现与前后对比。', icon: 'flask' })}
  </div>`;
}

function debugAuthCard(catalog) {
  if (!catalog.capabilities.canGrantDebugKeys || catalog.actor.role === 'debug_user') return '';
  const keys = catalog.options.keys || [];
  const rows = keys.map((key) => `<tr>
    <td class="mono small">${esc(key.id)}</td>
    <td class="small">${esc(key.tenantName || key.tenantId)} / ${esc(key.userId)} / ${esc(key.businessId)}</td>
    <td class="small dim">${esc(key.maskedKey)}${key.label ? ` · ${esc(key.label)}` : ''}</td>
    <td>${key.status === 'active' ? pill('active', 'success') : pill(key.status, 'warn')}</td>
    <td>${key.debugEnabled ? pill('已授权调测', 'success') : pill('未授权', 'muted')}</td>
    <td class="right nowrap">
      <button type="button" class="btn btn-sm ${key.debugEnabled ? 'btn-ghost' : 'btn-primary'}"
        data-action="debug-grant" data-key="${esc(key.id)}" data-enabled="${key.debugEnabled ? '0' : '1'}"
        ${key.status !== 'active' && !key.debugEnabled ? 'disabled' : ''}>
        ${key.debugEnabled ? '取消授权' : '授权调测'}
      </button>
    </td>
  </tr>`).join('');
  return `<div class="card">
    <div class="card-head">
      <div><div class="card-title">授权用户</div><div class="card-hint">被授权的 API Key 可以调用调测接口，但只能模拟自己所属租户</div></div>
      <div class="card-actions">${pill(`已授权 ${keys.filter((key) => key.debugEnabled).length}`, 'info')}</div>
    </div>
    ${keys.length
      ? `<div class="table-wrap"><table class="table debug-history-table">
          <thead><tr><th>Key</th><th>归属</th><th>标识</th><th>状态</th><th>调测权限</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>`
      : emptyState({ title: '还没有 API Key', desc: '先在「租户与配发」中签发用户专用密钥。', icon: 'key' })}
  </div>`;
}

async function openDebugRunDrawer(id) {
  try {
    const detail = await api(`/debug/runs/${encodeURIComponent(id)}`);
    const perf = detail.perf || {};
    const out = detail.output || {};
    openDrawer({
      title: '调测记录',
      sub: `${detail.scenarioTitle || detail.scenarioId} · ${fmtTime(detail.createdAt)}`,
      body: `<div class="detail-section">
        <div class="detail-title">运行信息</div>
        <div class="detail-grid">
          <div class="detail-item"><span class="detail-label">记录 ID</span><span class="detail-value mono">${esc(detail.id)}</span></div>
          <div class="detail-item"><span class="detail-label">状态</span><span class="detail-value">${detail.status === 'success' ? pill('成功', 'success') : pill('失败', 'danger')}</span></div>
          <div class="detail-item"><span class="detail-label">身份</span><span class="detail-value mono">${esc(`${detail.tenantId || '—'} / ${detail.userId || '—'} / ${detail.businessId || '—'}`)}</span></div>
          <div class="detail-item"><span class="detail-label">模型 / 端点</span><span class="detail-value mono">${esc(detail.modelId || '—')} / ${esc(detail.endpointId || '—')}</span></div>
          <div class="detail-item"><span class="detail-label">TTFT</span><span class="detail-value mono">${fmtMs(perf.ttftMs)}</span></div>
          <div class="detail-item"><span class="detail-label">端到端</span><span class="detail-value mono">${fmtMs(perf.latencyMs)}</span></div>
          <div class="detail-item"><span class="detail-label">Token 输入 / 输出</span><span class="detail-value mono">${fmtInt(perf.inputTokens)} / ${fmtInt(perf.outputTokens)}</span></div>
          <div class="detail-item"><span class="detail-label">执行者</span><span class="detail-value">${esc(detail.actor || '—')}（${esc(detail.actorRole || '—')}）</span></div>
          ${detail.errorCode ? `<div class="detail-item wide"><span class="detail-label">错误</span><span class="detail-value">${esc(detail.errorCode)} · ${esc(detail.errorMessage || '')}</span></div>` : ''}
        </div>
      </div>
      <div class="detail-section">
        <div class="detail-title">入参</div>
        <pre class="debug-pre">${esc(JSON.stringify(detail.params || {}, null, 2))}</pre>
      </div>
      <div class="detail-section">
        <div class="detail-title">结果</div>
        ${typeof out.content === 'string' && out.content
          ? `<div class="debug-answer">${esc(out.content)}</div>`
          : `<pre class="debug-pre">${esc(JSON.stringify(out, null, 2))}</pre>`}
      </div>
      <div class="detail-section">
        <div class="detail-title">轨迹</div>
        <div class="debug-trace">${(detail.trace || []).map((entry) => debugTraceRow(entry)).join('') || '<span class="dim small">无</span>'}</div>
      </div>`,
    });
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'error');
  }
}

/* ------------------------------ 执行与流式 ------------------------------ */

/** 表单 → 参数对象：按场景声明逐字段取，绝不把无关字段塞给后端 */
function readDebugParams(form, scenario) {
  const fd = new FormData(form);
  const params = {};
  for (const field of scenario.params) {
    if (field.type === 'boolean') {
      params[field.name] = fd.get(field.name) !== null;
      continue;
    }
    const raw = fd.get(field.name);
    if (field.type === 'number') {
      params[field.name] = raw === null || String(raw).trim() === '' ? null : Number(raw);
      continue;
    }
    if (field.type === 'json') {
      const text = raw === null ? '' : String(raw).trim();
      if (!text) {
        params[field.name] = undefined;
        continue;
      }
      try {
        params[field.name] = JSON.parse(text);
      } catch (e) {
        throw new ApiError(`参数「${field.label}」不是合法 JSON：${e.message}`, 400, 'invalid_param');
      }
      continue;
    }
    params[field.name] = raw === null ? '' : String(raw);
  }
  return params;
}

/** 把当前表单里的值收进 state.params（重绘前调用，避免用户输入被冲掉） */
function captureDebugForm() {
  const form = mainEl.querySelector('form[data-form="debug-run"]');
  const scenario = debugScenario();
  if (!form || !scenario) return;
  try {
    dbgState().params = readDebugParams(form, scenario);
  } catch {
    // JSON 暂时不合法时不覆盖，等用户改好再提交
  }
}

async function submitDebugRun(form) {
  const d = dbgState();
  if (d.running) return;
  const scenario = debugScenario();
  if (!scenario) return;
  try {
    d.params = readDebugParams(form, scenario);
  } catch (err) {
    toast(err.message, 'error');
    return;
  }
  const endpointParam = d.params.endpointId;
  if (typeof endpointParam === 'string') d.endpointId = endpointParam;
  await startDebugRun();
}

async function startDebugRun() {
  const d = dbgState();
  if (d.running) return;
  d.running = true;
  d.liveText = '';
  d.liveStages = [];
  d.liveTtft = null;
  d.result = null;
  d.error = null;
  d.done = null;
  d.tab = 'result';
  await renderDebug();
  // 用户可能在等待期间切走：请求继续跑，结果进历史，回来后仍可查看
  debugAbort = new AbortController();
  const stream = d.params.stream === true;
  try {
    const response = await fetch(`${API_BASE}/debug/run/stream`, {
      method: 'POST',
      headers: { 'x-admin-token': state.token || '', 'content-type': 'application/json' },
      body: JSON.stringify({
        scenarioId: d.scenarioId,
        params: d.params,
        identity: d.identity,
        modelId: d.modelId,
        endpointId: d.endpointId || undefined,
        stream,
      }),
      signal: debugAbort.signal,
      cache: 'no-store',
    });
    if (response.status === 401) {
      handleUnauthorized();
      return;
    }
    if (!response.ok) {
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        /* 非 JSON 错误体 */
      }
      throw new ApiError(
        (payload && payload.error && payload.error.message) || `调测请求失败（HTTP ${response.status}）`,
        response.status,
        (payload && payload.error && payload.error.code) || '',
      );
    }
    await consumeDebugStream(response.body);
  } catch (err) {
    if (err.name === 'AbortError') {
      d.error = { code: 'cancelled', message: '已停止本次调测（上游连接已中断）' };
    } else if (err.status !== 401) {
      d.error = { code: err.code || '', message: err.message || '调测失败' };
      toast(d.error.message, 'error');
    }
  } finally {
    d.running = false;
    debugAbort = null;
    await refreshDebugHistory().catch(() => {});
    if (state.route === 'debug') await renderDebug();
  }
}

async function consumeDebugStream(body) {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        handleDebugEvent(parseDebugSseBlock(block));
        index = buffer.indexOf('\n\n');
      }
    }
    if (buffer.trim()) handleDebugEvent(parseDebugSseBlock(buffer));
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

function parseDebugSseBlock(block) {
  let event = null;
  const dataLines = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const index = line.indexOf(':');
    const field = index < 0 ? line : line.slice(0, index);
    let value = index < 0 ? '' : line.slice(index + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (!event && dataLines.length === 0) return null;
  const text = dataLines.join('\n');
  let data = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* 保留文本 */
  }
  return { event, data };
}

function handleDebugEvent(parsed) {
  if (!parsed) return;
  const d = dbgState();
  const { event, data } = parsed;
  switch (event) {
    case 'start': {
      const status = document.getElementById('dbg-live-status');
      if (status) status.textContent = '已连接，正在执行…';
      break;
    }
    case 'stage': {
      if (!data) break;
      d.liveStages.push(data);
      const box = document.getElementById('dbg-trace-live');
      if (box) box.insertAdjacentHTML('beforeend', debugTraceRow(data));
      const status = document.getElementById('dbg-live-status');
      if (status && data.name === 'upstream.request') status.textContent = '等待上游首字…';
      if (status && data.name === 'upstream.response') status.textContent = '上游已完成，正在收尾…';
      break;
    }
    case 'note': {
      if (!data) break;
      d.liveStages.push({ at: data.at, name: 'note', detail: { message: data.message } });
      const box = document.getElementById('dbg-trace-live');
      if (box) box.insertAdjacentHTML('beforeend', debugTraceRow({ at: data.at, name: 'note', detail: { message: data.message } }));
      break;
    }
    case 'first-token': {
      d.liveTtft = data && data.ttftMs;
      const el = document.getElementById('dbg-live-ttft');
      if (el) el.textContent = `首字 ${fmtMs(d.liveTtft)}`;
      break;
    }
    case 'delta': {
      if (!data || typeof data.text !== 'string') break;
      d.liveText += data.text;
      const el = document.getElementById('dbg-live-content');
      if (el) {
        el.textContent = d.liveText;
        el.scrollTop = el.scrollHeight;
      }
      const chars = document.getElementById('dbg-live-chars');
      if (chars) chars.textContent = `${fmtInt(d.liveText.length)} 字符`;
      const status = document.getElementById('dbg-live-status');
      if (status) status.textContent = '正在生成…';
      break;
    }
    case 'result': {
      d.result = data;
      if (data && data.result && typeof data.result.output === 'object' && data.result.output && typeof data.result.output.content === 'string' && !d.liveText) {
        d.liveText = data.result.output.content;
      }
      break;
    }
    case 'error': {
      d.error = data || { code: '', message: '调测失败' };
      const status = document.getElementById('dbg-live-status');
      if (status) status.textContent = `失败：${d.error.message}`;
      break;
    }
    case 'done': {
      d.done = data;
      break;
    }
    default:
      break;
  }
}

/* ------------------------------ 事件处理 ------------------------------ */

/** 调测沙箱的交互动作（与主 action switch 分开，避免主 switch 继续膨胀） */
async function handleDebugAction(action, el, data) {
  const d = dbgState();
  // 任何会触发重绘的动作都先把手填的参数收进 state，
  // 否则"改模型/切标签页"会把用户刚输入的 Prompt 冲掉
  if (action !== 'debug-cancel') captureDebugForm();
  switch (action) {
    case 'debug-refresh':
      await renderDebug({ force: true });
      break;
    case 'debug-scenario': {
      const id = data.scenario;
      const scenario = debugScenario(id);
      if (!scenario || d.running) break;
      d.scenarioId = scenario.id;
      d.params = debugScenarioDefaults(scenario);
      d.endpointId = '';
      await renderDebug();
      break;
    }
    case 'debug-identity': {
      const field = data.field;
      if (!field) break;
      d.identity[field] = el.value;
      if (field === 'tenantId') {
        // 换租户后用户/业务必须重新落到该租户的可用实体上
        const users = debugUsersOfTenant(d.identity.tenantId);
        const businesses = debugBusinessesOfTenant(d.identity.tenantId);
        d.identity.userId = (users[0] && users[0].id) || '';
        d.identity.businessId = (businesses[0] && businesses[0].id) || '';
      }
      await renderDebug();
      break;
    }
    case 'debug-model':
      d.modelId = el.value;
      d.endpointId = '';
      await renderDebug();
      break;
    case 'debug-endpoint':
      d.endpointId = el.value || '';
      d.params.endpointId = d.endpointId;
      await renderDebug();
      break;
    case 'debug-cancel':
      if (debugAbort) debugAbort.abort();
      break;
    case 'debug-tab':
      d.tab = data.tab || 'result';
      await renderDebug();
      break;
    case 'debug-history-refresh':
      await refreshDebugHistory();
      await renderDebug();
      break;
    case 'debug-history-clear': {
      const ok = await confirmDialog({
        title: '清空调测历史',
        message: '会删除所有调测运行记录（不影响业务流水与聚合）。确认清空？',
        confirmText: '清空',
        danger: true,
      });
      if (!ok) return;
      try {
        const removed = await api('/debug/runs', { method: 'DELETE' });
        toast(`已删除 ${removed.removed || 0} 条调测记录`, 'ok');
        await refreshDebugHistory();
        await renderDebug();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'debug-run-open':
      await openDebugRunDrawer(data.run);
      break;
    case 'debug-run-delete': {
      const ok = await confirmDialog({
        title: '删除调测记录',
        message: '只删除这条历史记录，不影响已经发生的请求。确认删除？',
        confirmText: '删除',
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`/debug/runs/${encodeURIComponent(data.run)}`, { method: 'DELETE' });
        await refreshDebugHistory();
        await renderDebug();
        toast('已删除', 'ok');
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'debug-grant': {
      const enabled = data.enabled === '1';
      try {
        await api('/debug/authorizations', { method: 'POST', body: { keyId: data.key, enabled } });
        toast(enabled ? '已授权该 Key 使用调测沙盒' : '已取消该 Key 的调测权限', 'ok');
        await renderDebug({ force: true });
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    default:
      break;
  }
}

async function handleMainAction(action, el) {
  const data = el.dataset || {};
  if (String(action).startsWith('emergency-')) {
    await runEmergencyAction(action, el);
    return;
  }
  if (String(action).startsWith('debug-')) {
    await handleDebugAction(action, el, data);
    return;
  }
  switch (action) {
    case 'retry':
      await PAGES[state.route].render({ force: true });
      break;
    case 'key-import':
      openKeyImport();
      break;
    case 'export-usage':
      await downloadExport({ kind: 'usage', group_by: state.usageGroup, format: 'csv', window: state.window }, el);
      break;
    case 'export-requests':
      await downloadExport({ ...logQuery(), kind: 'requests', format: 'csv' }, el);
      break;
    case 'window':
      setWindow(data.window);
      break;
    case 'refresh':
      await refreshCurrentPage(el);
      break;
    case 'logout':
      logout();
      break;
    case 'usage-filter': {
      syncUsageFilters(el.closest('form'));
      await renderUsage();
      break;
    }
    case 'usage-metric':
      state.usage.metric = el.value === 'requests' ? 'requests' : 'tokens';
      // 排序只影响前端展示，用缓存重绘即可（不重新取数）
      await renderUsage();
      break;
    case 'usage-bucket-open':
      openBucketModal('usage');
      break;
    case 'usage-bucket-set':
      applyBucketValue(data.bucket, 'usage');
      break;
    case 'usage-bucket-apply': {
      const input = modalRoot.querySelector('#bucket-input');
      applyBucketValue(input ? input.value : '', 'usage');
      break;
    }
    case 'usage-bucket-auto':
      applyBucketValue('', 'usage');
      break;
    case 'usage-reset':
      state.usage = { userId: '', businessId: '', modelId: '', serviceId: '', serverId: '', bucket: '', metric: state.usage.metric };
      state.dataSourceId = '';
      await renderUsage();
      break;
    case 'log-filter':
      syncLogFilters(el.closest('form'));
      await renderLogs();
      break;
    case 'log-reset':
      state.logs = { status: '', stream: '', dataSource: '', search: '', offset: 0, limit: state.logs.limit };
      await renderLogs();
      break;
    case 'log-prev':
      state.logs.offset = Math.max(0, state.logs.offset - state.logs.limit);
      await renderLogs();
      break;
    case 'log-next':
      state.logs.offset = state.logs.offset + state.logs.limit;
      await renderLogs();
      break;
    case 'tenant-select':
      state.tenantId = data.tenant;
      state.newKey = null;
      await renderEntities();
      break;
    case 'key-dismiss':
      state.newKey = null;
      await renderEntities();
      break;
    case 'server-delete': {
      const ok = await confirmDialog({
        title: '删除服务器',
        message: `删除服务器「${data.server}」后，相关端点会变为未归属；历史体验数据保留。确认删除？`,
        confirmText: '删除',
      });
      if (!ok) return;
      try {
        await api(`/servers/${encodeURIComponent(data.server)}`, { method: 'DELETE' });
        toast('服务器已删除', 'ok');
        await renderModels();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'exp-group':
      state.experience.dimension = data.group;
      await renderExperience();
      break;
    case 'exp-metric':
      state.experience.metric = el.value;
      await renderExperience();
      break;
    case 'exp-filter': {
      const form = el.closest('form');
      if (form) syncExperienceFilters(form);
      else applyExperienceField(el.name, el.value);
      await renderExperience();
      break;
    }
    case 'exp-user-input':
      state.experience.userQuery = el.value;
      renderUserSuggestions(el.value);
      break;
    case 'exp-user-pick': {
      const picked = resolveUserValue(el.dataset.id);
      state.experience.userId = picked.id || el.dataset.id;
      state.experience.userQuery = el.dataset.name || el.dataset.id;
      hideUserSuggestions();
      await renderExperience();
      break;
    }
    case 'exp-user-apply': {
      const input = el.closest('form') && el.closest('form').querySelector('[name="user_id"]');
      applyExperienceField('user_id', input ? input.value : state.experience.userQuery);
      hideUserSuggestions();
      await renderExperience();
      break;
    }
    case 'exp-bucket-open':
      openBucketModal();
      break;
    case 'exp-bucket-set':
      applyBucketValue(data.bucket);
      break;
    case 'exp-bucket-apply': {
      const input = modalRoot.querySelector('#bucket-input');
      applyBucketValue(input ? input.value : '');
      break;
    }
    case 'exp-bucket-auto':
      applyBucketValue('');
      break;
    case 'exp-pick-open':
      openPickModal();
      break;
    case 'exp-pick-toggle':
      togglePickRow(el);
      break;
    case 'exp-pick-all':
      setAllPickRows(true);
      break;
    case 'exp-pick-none':
      setAllPickRows(false);
      break;
    case 'exp-pick-apply':
      applyPickedRows();
      break;
    case 'exp-pick-clear':
      state.experience.picked = { ...(state.experience.picked || {}), [state.experience.dimension || 'model']: [] };
      redrawExperience();
      break;
    case 'exp-unpick': {
      const dimension = state.experience.dimension || 'model';
      const current = (state.experience.picked && state.experience.picked[dimension]) || [];
      state.experience.picked = {
        ...(state.experience.picked || {}),
        [dimension]: current.filter((key) => key !== data.key),
      };
      redrawExperience();
      break;
    }
    case 'exp-reset':
      state.experience = {
        userId: '', userQuery: '', businessId: '', modelId: '', serviceId: '', serverId: '',
        bucket: '', dimension: state.experience.dimension, metric: state.experience.metric, picked: {},
      };
      state.dataSourceId = '';
      hideUserSuggestions();
      await renderExperience();
      break;
    case 'exp-export':
      exportExperienceView();
      break;
    case 'chart-png': {
      // 优先按 id 找图表容器（同一张卡片里可能有多张图），找不到再退回卡片内的第一张
      const byId = data.chart ? document.getElementById(data.chart) : null;
      const card = el.closest('.chart-card') || el.closest('section');
      const box = byId || (card ? card.querySelector('.chart-wrap') : null);
      await exportChartPng(box, `${data.chart}-${dayStamp()}`, el);
      break;
    }
    case 'chart-csv':
      exportChartCsv(data.chart);
      break;
    case 'policy-toggle': {
      const enabled = data.enabled !== '1';
      const kindLabel = { tenant: '租户超级密钥', user: '平台全局密钥', business: '项目自助申请' }[data.kind] || data.kind;
      try {
        await api('/key-policy', { method: 'PATCH', body: { kind: data.kind, id: data.id, enabled } });
        toast(enabled ? `${kindLabel}：已允许` : `${kindLabel}：已关闭（该范围内的在售密钥会一并吊销）`, 'ok');
        await renderEntities();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'key-detail':
      await openKeyDrawer(data.key);
      break;
    case 'key-filter':
      syncKeyFilters(el.closest('form'));
      await renderKeys();
      break;
    case 'validity-toggle':
      syncValidityInput(el);
      break;
    case 'clock-offset': {
      const minutes = Number(data.value);
      if (!Number.isFinite(minutes)) break;
      try {
        const saved = await api('/settings', { method: 'PATCH', body: { 'clock.offset_minutes': minutes } });
        if (state.who) state.who.clock = saved.clock;
        toast(`时钟偏差已设为 ${minutes} 分钟`, 'ok');
        await renderSettings();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'key-reset':
      state.keys = { tenantId: '', status: '', scope: '', search: '' };
      await renderKeys();
      break;
    case 'key-pause': {
      const ok = await confirmDialog({
        title: '暂停 API Key',
        message: `暂停后「${data.label || data.key}」立即无法调用，可随时恢复；历史流水与审计记录都会保留。确认暂停？`,
        confirmText: '暂停',
        danger: false,
      });
      if (!ok) return;
      try {
        await api(`/keys/${encodeURIComponent(data.key)}/pause`, { method: 'POST', body: { reason: '管理端暂停' } });
        toast('密钥已暂停，调用方会收到 401 key_paused', 'ok');
        await refreshAfterKeyMutation();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'key-resume': {
      try {
        await api(`/keys/${encodeURIComponent(data.key)}/resume`, { method: 'POST' });
        toast('密钥已恢复，立即可用', 'ok');
        await refreshAfterKeyMutation();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'key-delete': {
      const traffic = num(data.traffic);
      const ok = await confirmDialog({
        title: '删除 API Key',
        message: traffic > 0
          ? `「${data.label || data.key}」已有 ${fmtInt(traffic)} 次调用，删除后立即失效并从列表隐藏；为保留对账依据不会物理删除记录。确认删除？`
          : `「${data.label || data.key}」还没有调用记录，删除后立即失效并从列表隐藏。确认删除？`,
        confirmText: '删除',
      });
      if (!ok) return;
      try {
        await api(`/keys/${encodeURIComponent(data.key)}`, { method: 'DELETE' });
        toast('密钥已删除，立即失效', 'ok');
        await refreshAfterKeyMutation();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'key-purge': {
      const ok = await confirmDialog({
        title: '彻底删除 API Key',
        message: `「${data.label || data.key}」从未产生调用流水，彻底删除后数据库记录不可恢复（审计日志仍保留动作记录）。确认彻底删除？`,
        confirmText: '彻底删除',
      });
      if (!ok) return;
      try {
        await api(`/keys/${encodeURIComponent(data.key)}?purge=1`, { method: 'DELETE' });
        toast('密钥已彻底删除', 'ok');
        await refreshAfterKeyMutation();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'key-revoke': {
      const ok = await confirmDialog({ title: '吊销 API Key', message: `吊销后该密钥立即失效且不可恢复，确认吊销「${data.label || data.key}」？`, confirmText: '吊销' });
      if (!ok) return;
      try {
        await api(`/keys/${encodeURIComponent(data.key)}/revoke`, { method: 'POST' });
        toast('密钥已吊销', 'ok');
        await refreshAfterKeyMutation();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'model-new':
      openModelModal(null);
      break;
    case 'model-edit':
      openModelModal(data.model);
      break;
    case 'model-test':
      await testModel(data.model, el);
      break;
    case 'model-delete': {
      const ok = await confirmDialog({
        title: '删除模型',
        message: `删除模型「${data.model}」后，其端点与别名配置将一并移除；已产生的流水不受影响。确认删除？`,
        confirmText: '删除',
      });
      if (!ok) return;
      try {
        await api(`/models/${encodeURIComponent(data.model)}`, { method: 'DELETE' });
        toast('模型已删除', 'ok');
        await renderModels();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'ep-add': {
      const rows = modalRoot.querySelector('#ep-rows');
      if (rows) rows.insertAdjacentHTML('beforeend', epRowHtml());
      break;
    }
    case 'ep-remove': {
      const row = el.closest('[data-ep-row]');
      if (row) row.remove();
      break;
    }
    case 'sla-delete': {
      const ok = await confirmDialog({ title: '删除 SLA 策略', message: `确认删除策略「${data.name || data.sla}」？删除后将不再评估该范围。`, confirmText: '删除' });
      if (!ok) return;
      try {
        await api(`/sla/${encodeURIComponent(data.sla)}`, { method: 'DELETE' });
        toast('策略已删除', 'ok');
        await renderSla();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      }
      break;
    }
    case 'scrape': {
      el.disabled = true;
      el.classList.add('spinning');
      try {
        const res = await api('/scrape', { method: 'POST' });
        const engines = (res.engine || []).length;
        toast(res.enabled === false ? '监控采集未启用（L2/L1 均未配置）' : `抓取完成：${engines} 个引擎指标${res.npu ? '，NPU 指标已更新' : ''}`, res.enabled === false ? 'error' : 'ok');
        await renderStatus();
      } catch (err) {
        if (err.status !== 401) toast(err.message, 'error');
      } finally {
        el.disabled = false;
        el.classList.remove('spinning');
      }
      break;
    }
    case 'sla-scope': {
      const form = el.closest('form');
      const scopeId = form && form.querySelector('[name="scopeId"]');
      if (!scopeId) break;
      if (el.value === 'global') {
        scopeId.value = '*';
        scopeId.disabled = true;
      } else {
        if (scopeId.value === '*') scopeId.value = '';
        scopeId.disabled = false;
        scopeId.focus();
      }
      break;
    }
    default:
      break;
  }
}

function setWindow(win) {
  if (!WINDOWS.includes(win) || state.window === win) return;
  state.window = win;
  state.logs.offset = 0;
  renderTopbar();
  PAGES[state.route].render();
}

function syncLogFilters(form) {
  if (!form) return;
  const fd = new FormData(form);
  state.logs.status = String(fd.get('status') || '');
  state.logs.stream = String(fd.get('stream') || '');
  state.logs.dataSource = String(fd.get('data_source') || '');
  state.logs.search = String(fd.get('search') || '').trim();
  state.logs.offset = 0;
}

/**
 * 用户输入 → 用户 ID：允许输入 ID、姓名，或任意片段（唯一命中时自动补全）。
 * 都没命中就把原值交给后端做精确过滤，页面会显示"该用户没有数据"而不是静默变成全部用户。
 */
function resolveUserValue(raw) {
  const value = String(raw || '').trim();
  if (!value) return { id: '', query: '' };
  const users = (state.last.experience && state.last.experience.options && state.last.experience.options.users)
    || (state.options && state.options.users)
    || [];
  const exactId = users.find((user) => user.id === value);
  if (exactId) return { id: exactId.id, query: exactId.name || exactId.id };
  const exactName = users.filter((user) => String(user.name || '') === value);
  if (exactName.length === 1) return { id: exactName[0].id, query: exactName[0].name };
  const partial = users.filter((user) => user.id.toLowerCase().includes(value.toLowerCase())
    || String(user.name || '').toLowerCase().includes(value.toLowerCase()));
  if (partial.length === 1) return { id: partial[0].id, query: partial[0].name || partial[0].id };
  return { id: value, query: value };
}

/** 用户联想面板：只在输入时刷新 DOM，不整页重绘（否则输入框会失焦） */
function renderUserSuggestions(rawQuery) {
  const box = document.getElementById('exp-user-suggest');
  if (!box) return;
  const { matches, total } = matchUsers(rawQuery);
  const keyword = String(rawQuery || '').trim();
  if (total === 0) {
    box.hidden = false;
    box.innerHTML = '<div class="combo-empty">用户表为空：可以直接输入用户 ID 精确过滤</div>';
    return;
  }
  if (matches.length === 0) {
    box.hidden = false;
    box.innerHTML = `<div class="combo-empty">没有匹配「${esc(keyword)}」的用户，回车仍按该值精确过滤</div>`;
    return;
  }
  box.hidden = false;
  box.innerHTML = matches.map((user) => `<button type="button" class="combo-item" data-action="exp-user-pick" data-id="${esc(user.id)}" data-name="${esc(user.name || user.id)}">
      <span class="combo-name">${text(user.name)}</span>
      <span class="combo-id mono">${esc(user.id)}</span>
    </button>`).join('');
}

function hideUserSuggestions() {
  const box = document.getElementById('exp-user-suggest');
  if (box) {
    box.hidden = true;
    box.innerHTML = '';
  }
}

/** 体验分析的筛选条件（用户 / 业务 / 模型 / 服务 / 服务器 / 粒度 / 数据源） */
const EXPERIENCE_FIELD_MAP = {
  user_id: 'userId',
  business_id: 'businessId',
  model_id: 'modelId',
  service_id: 'serviceId',
  server_id: 'serverId',
  bucket: 'bucket',
};

function applyExperienceField(name, value) {
  if (name === 'source') {
    state.dataSourceId = String(value || '');
    return;
  }
  if (name === 'user_id') {
    const resolved = resolveUserValue(value);
    state.experience.userId = resolved.id;
    state.experience.userQuery = resolved.query;
    return;
  }
  const key = EXPERIENCE_FIELD_MAP[name];
  if (key) state.experience[key] = String(value || '');
}

function syncExperienceFilters(form) {
  if (!form) return;
  const fd = new FormData(form);
  for (const [name] of Object.entries(EXPERIENCE_FIELD_MAP)) {
    if (name === 'user_id') continue;
    applyExperienceField(name, fd.get(name));
  }
  applyExperienceField('user_id', fd.get('user_id'));
  applyExperienceField('source', fd.get('source'));
}

async function handleFormSubmit(event) {
  const form = event.target.closest('form[data-form]');
  if (!form) return;
  event.preventDefault();
  const type = form.dataset.form;
  try {
    if (type === 'login') {
      await submitLogin(form);
      return;
    }
    if (type === 'debug-run') {
      await submitDebugRun(form);
      return;
    }
    if (type === 'usage-filters') {
      syncUsageFilters(form);
      await renderUsage();
      return;
    }
    if (type === 'experience-filters') {
      syncExperienceFilters(form);
      await renderExperience();
      return;
    }
    if (type === 'log-filters') {
      syncLogFilters(form);
      await renderLogs();
      return;
    }
    if (type === 'key-filters') {
      syncKeyFilters(form);
      await renderKeys();
      return;
    }
    if (type === 'key-import') {
      await submitKeyImport(form);
      return;
    }
    if (type === 'key-issue') {
      const fd = new FormData(form);
      const scope = String(fd.get('scope') || 'project');
      const validity = validityPayload(form);
      if (!validity.ok) {
        toast(validity.message, 'error');
        return;
      }
      const created = await api('/keys', {
        method: 'POST',
        body: {
          scope,
          userId: String(fd.get('userId') || ''),
          businessId: String(fd.get('businessId') || ''),
          label: String(fd.get('label') || '').trim() || null,
          ...validity.payload,
        },
      });
      showIssuedKeyModal(created);
      toast(scope === 'invite' ? '邀请码已生成，请立即复制' : '密钥已签发，请立即保存明文', 'ok');
      await renderKeys();
      return;
    }
    if (type === 'clock') {
      const fd = new FormData(form);
      const minutes = Number(fd.get('offset_minutes'));
      if (!Number.isInteger(minutes)) {
        toast('时钟偏差需为整数分钟（可为负）', 'error');
        return;
      }
      const saved = await api('/settings', { method: 'PATCH', body: { 'clock.offset_minutes': minutes } });
      if (state.who) state.who.clock = saved.clock;
      toast(`时钟偏差已保存为 ${minutes} 分钟，有效期判断立即生效`, 'ok');
      await renderSettings();
      return;
    }
    if (type === 'emergency-config') {
      await submitEmergencyConfig(form);
      return;
    }
    if (type === 'emergency-contact') {
      await submitEmergencyContact(form);
      return;
    }
    if (type === 'model') {
      await submitModelForm(form);
      return;
    }
    if (type === 'server') {
      const fd = new FormData(form);
      const id = String(fd.get('id') || '').trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id)) {
        toast('服务器 ID 只允许字母、数字与 . _ : -，最长 64 位', 'error');
        return;
      }
      await api('/servers', {
        method: 'POST',
        body: {
          id,
          name: String(fd.get('name') || '').trim() || id,
          kind: String(fd.get('kind') || 'baremetal'),
          host: String(fd.get('host') || '').trim() || null,
          npuModel: String(fd.get('npuModel') || '').trim() || null,
          npuCount: fd.get('npuCount') ? Number(fd.get('npuCount')) : null,
        },
      });
      toast('服务器已登记', 'ok');
      form.reset();
      await renderModels();
      return;
    }
    if (type === 'tenant') {
      const fd = new FormData(form);
      const id = String(fd.get('id') || '').trim();
      const name = String(fd.get('name') || '').trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9._]{0,31}$/.test(id)) {
        toast('租户 ID 必须以字母或数字开头，只允许字母、数字与 . _，最长 32 位（不能含 -）', 'error');
        return;
      }
      if (!name) {
        toast('请填写租户名称', 'error');
        return;
      }
      const created = await api('/tenants', {
        method: 'POST',
        body: { id, name, contact: String(fd.get('contact') || '').trim() || null },
      });
      state.tenantId = created.id || id;
      toast('租户已创建', 'ok');
      await renderEntities();
      return;
    }
    if (type === 'user') {
      if (!state.tenantId) return;
      const fd = new FormData(form);
      const id = String(fd.get('id') || '').trim();
      if (!/^[A-Za-z0-9._]{1,32}$/.test(id)) {
        toast('用户 ID 只允许字母、数字与 . _，且不能包含 -', 'error');
        return;
      }
      await api('/users', {
        method: 'POST',
        body: {
          id,
          tenantId: state.tenantId,
          name: String(fd.get('name') || '').trim() || id,
          role: String(fd.get('role') || 'member'),
          email: String(fd.get('email') || '').trim() || null,
        },
      });
      toast('用户已创建', 'ok');
      await renderEntities();
      return;
    }
    if (type === 'business') {
      if (!state.tenantId) return;
      const fd = new FormData(form);
      const id = String(fd.get('id') || '').trim();
      if (!/^[A-Za-z0-9._]{1,32}$/.test(id)) {
        toast('业务 ID 只允许字母、数字与 . _，且不能包含 -', 'error');
        return;
      }
      await api('/businesses', {
        method: 'POST',
        body: {
          id,
          tenantId: state.tenantId,
          name: String(fd.get('name') || '').trim() || id,
          ownerUserId: String(fd.get('ownerUserId') || '').trim() || null,
          description: String(fd.get('description') || '').trim() || null,
        },
      });
      toast('业务已创建', 'ok');
      await renderEntities();
      return;
    }
    if (type === 'key') {
      if (!state.tenantId) return;
      const fd = new FormData(form);
      const scope = String(fd.get('scope') || 'project');
      const validity = validityPayload(form);
      if (!validity.ok) {
        toast(validity.message, 'error');
        return;
      }
      const created = await api('/keys', {
        method: 'POST',
        body: {
          scope,
          tenantId: state.tenantId,
          userId: String(fd.get('userId') || ''),
          businessId: String(fd.get('businessId') || ''),
          label: String(fd.get('label') || '').trim() || null,
          ...validity.payload,
        },
      });
      state.newKey = {
        plaintext: created.plaintext || '',
        maskedKey: created.maskedKey || '',
        label: created.label || '',
        scope: created.scope || scope,
        applyUrl: created.applyUrl || `${location.origin}/apply/`,
        expiresAt: created.expiresAt || null,
        expiresOn: created.expiresOn || null,
        businessId: created.businessId || null,
      };
      if (!state.newKey.plaintext) toast('签发成功，但响应中未包含明文', 'error');
      else if (scope === 'invite') toast('邀请码已生成，请复制并发给申请人', 'ok');
      else toast('密钥已签发，请立即保存明文', 'ok');
      await renderEntities();
      return;
    }
    if (type === 'sla') {
      const fd = new FormData(form);
      const scopeType = String(fd.get('scopeType') || 'global');
      let scopeId = String(fd.get('scopeId') || '').trim();
      if (scopeType === 'global') scopeId = '*';
      const successRate = Number(fd.get('targetSuccessRate'));
      const ttft = Number(fd.get('targetTtftP95Ms'));
      const tpotRaw = String(fd.get('targetTpotP95Ms') || '').trim();
      if (!Number.isFinite(successRate) || successRate <= 0 || successRate > 1) {
        toast('成功率目标需在 0 与 1 之间（如 0.99）', 'error');
        return;
      }
      if (!Number.isFinite(ttft) || ttft < 0) {
        toast('请填写有效的 P95 TTFT 目标', 'error');
        return;
      }
      if (scopeType !== 'global' && !scopeId) {
        toast('请填写作用域 ID（如 t001 / b007）', 'error');
        return;
      }
      await api('/sla', {
        method: 'POST',
        body: {
          name: String(fd.get('name') || '').trim() || 'SLA',
          scopeType,
          scopeId,
          targetSuccessRate: successRate,
          targetTtftP95Ms: ttft,
          targetTpotP95Ms: tpotRaw ? Number(tpotRaw) : null,
        },
      });
      form.reset();
      const scope = form.querySelector('[name="scopeId"]');
      if (scope) {
        scope.value = '*';
        scope.disabled = true;
      }
      toast('SLA 策略已保存', 'ok');
      await renderSla();
      return;
    }
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'error');
  }
}

/* ------------------------------ 事件绑定 ------------------------------ */

/**
 * 表单控件（select / 输入框）只能由 change / submit 驱动。
 *
 * 以前这里把 `[data-action]` 一律当按钮处理：用户点开 `<select data-action="exp-filter">`
 * 的那一下就会触发 re-render，把正在展开的下拉框整个换掉 —— 表现就是"选了又跳回全部用户"。
 * 所以点击代理必须先排除原生表单控件，让选择动作走 change。
 */
const FORM_CONTROL_SELECTOR = 'select, option, input, textarea';

function isFormControl(event) {
  const target = event.target;
  return Boolean(target && typeof target.closest === 'function' && target.closest(FORM_CONTROL_SELECTOR));
}

mainEl.addEventListener('click', (event) => {
  const copyBtn = event.target.closest('[data-copy]');
  if (copyBtn) {
    event.stopPropagation();
    copyText(copyBtn.dataset.copy, '已复制到剪贴板');
    return;
  }
  if (isFormControl(event)) return;
  const actionEl = event.target.closest('[data-action]');
  if (actionEl) {
    event.preventDefault();
    handleMainAction(actionEl.dataset.action, actionEl);
    return;
  }
  const row = event.target.closest('tr[data-request-id]');
  if (row) openRequestDrawer(row.dataset.requestId);
});

mainEl.addEventListener('change', (event) => {
  const el = event.target.closest('[data-action]');
  if (!el) return;
  handleMainAction(el.dataset.action, el);
});

mainEl.addEventListener('input', (event) => {
  const el = event.target.closest('[data-action="exp-user-input"]');
  if (!el) return;
  handleMainAction('exp-user-input', el);
});

// 联想项按下时不要抢走输入框焦点，否则 click 还没触发面板就关了
mainEl.addEventListener('mousedown', (event) => {
  if (event.target.closest('.combo-item')) event.preventDefault();
});

mainEl.addEventListener('keydown', (event) => {
  const input = event.target.closest('[data-action="exp-user-input"]');
  if (!input) return;
  if (event.key === 'Escape') {
    hideUserSuggestions();
    return;
  }
  if (event.key === 'ArrowDown') {
    const first = document.querySelector('.combo-item');
    if (first) {
      event.preventDefault();
      first.focus();
    }
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    handleMainAction('exp-user-apply', input);
  }
});

mainEl.addEventListener('focusout', (event) => {
  if (!event.target.closest('.user-field')) return;
  setTimeout(() => {
    const active = document.activeElement;
    if (active && typeof active.closest === 'function' && active.closest('.user-field')) return;
    hideUserSuggestions();
  }, 170);
});

topbarEl.addEventListener('click', (event) => {
  const el = event.target.closest('[data-action]');
  if (!el) return;
  const action = el.dataset.action;
  if (action === 'window') setWindow(el.dataset.window);
  else if (action === 'refresh') refreshCurrentPage(el);
  else if (action === 'logout') logout();
});

modalRoot.addEventListener('click', (event) => {
  if (isFormControl(event)) return;
  const actionEl = event.target.closest('[data-action]');
  if (actionEl) {
    handleMainAction(actionEl.dataset.action, actionEl);
    return;
  }
  const copyBtn = event.target.closest('[data-copy]');
  if (copyBtn) copyText(copyBtn.dataset.copy, '已复制到剪贴板');
});

// CSV 文件选择后自动填入文本域：既支持上传，也支持直接粘贴
modalRoot.addEventListener('change', async (event) => {
  const input = event.target.closest('#em-csv-file');
  if (!input) return;
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const area = document.getElementById('em-csv-text');
    if (area) area.value = text;
    toast(`已读取 ${file.name}（${Math.max(1, Math.round(file.size / 1024))} KB），请先预览校验`, 'ok');
  } catch (err) {
    toast(`读取文件失败：${err.message}`, 'error');
  }
});

drawerRoot.addEventListener('click', (event) => {
  const copyBtn = event.target.closest('[data-copy]');
  if (copyBtn) {
    copyText(copyBtn.dataset.copy, '已复制到剪贴板');
    return;
  }
  if (isFormControl(event)) return;
  const actionEl = event.target.closest('[data-action]');
  if (actionEl) {
    event.preventDefault();
    handleMainAction(actionEl.dataset.action, actionEl);
  }
});

document.addEventListener('submit', handleFormSubmit);

document.addEventListener('click', (event) => {
  if (event.target.closest('[data-modal-close]') && modalRoot.contains(event.target)) return;
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && drawerRoot.querySelector('.drawer-layer')) closeDrawer();
});

window.addEventListener('hashchange', () => renderRoute());

const redrawOnResize = debounce(() => {
  if (state.route === 'overview') {
    const data = CACHE[ovKey()];
    if (data) drawTrend(data.series || [], (data.window || {}).bucket);
    return;
  }
  if (state.route === 'usage') {
    const data = CACHE[usageKey()];
    if (data && (data.series || []).length) {
      drawTrend(data.series, bucketOf(data.series), {
        id: 'usage-trend',
        height: 200,
        bucketSeconds: (data.window || {}).bucketSeconds,
        spanMs: windowSpanMs(data.window),
      });
    }
  }
}, 160);
window.addEventListener('resize', redrawOnResize);

/* ------------------------------ 自动刷新 ------------------------------ */
setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  if (state.route !== 'overview') return;
  if (state.pending > 0) return;
  renderOverview({ silent: true, auto: true });
}, 30000);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.route === 'overview' && state.token) {
    renderOverview({ silent: true, auto: true });
  }
});

/* ------------------------------ 启动 ------------------------------ */
async function boot() {
  const urlToken = consumeUrlToken();
  const stored = readStoredToken();
  state.token = urlToken || stored || null;
  if (urlToken) storeToken(urlToken);
  renderSidebar();
  renderTopbar();

  if (!state.token) {
    showLogin();
    return;
  }
  try {
    const who = await api('/whoami');
    state.who = who;
    state.profile = who.profile || '';
    state.version = who.version || '';
    hideLogin();
    renderSidebar();
    renderTopbar();
    renderRoute();
  } catch (err) {
    if (err.status === 401) {
      showLogin('管理令牌无效，请重新输入');
      return;
    }
    showLogin(err.message || '无法连接网关服务');
  }
}

boot();
