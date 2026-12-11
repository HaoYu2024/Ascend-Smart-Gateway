/* 项目自助申请：用邀请码换取项目级 API Key（无管理员登录）。 */

const form = document.getElementById('apply-form');
const invitationInput = document.getElementById('invitation');
const submitBtn = document.getElementById('submit-btn');
const errorBox = document.getElementById('error');
const formCard = document.getElementById('form-card');
const resultCard = document.getElementById('result-card');
const issuedKey = document.getElementById('issued-key');
const copyBtn = document.getElementById('copy-btn');
const againBtn = document.getElementById('again-btn');

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

function clearError() {
  errorBox.hidden = true;
  errorBox.textContent = '';
}

async function copyText(value) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
    } else {
      const area = document.createElement('textarea');
      area.value = value;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    copyBtn.textContent = '已复制';
    setTimeout(() => { copyBtn.textContent = '复制'; }, 1800);
  } catch {
    showError('复制失败，请手动选中文本复制');
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  clearError();
  const invitation = invitationInput.value.trim();
  if (!invitation) {
    showError('请填写邀请码');
    return;
  }
  submitBtn.disabled = true;
  submitBtn.textContent = '正在换取…';
  try {
    const response = await fetch('/v1/keys/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ invitation }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      const message = payload?.error?.message || `申请失败（HTTP ${response.status}）`;
      throw new Error(message);
    }
    issuedKey.textContent = payload.apiKey || '';
    document.getElementById('meta-tenant').textContent = payload.tenantId || '—';
    document.getElementById('meta-business').textContent = payload.businessId || '—';
    document.getElementById('meta-scope').textContent =
      payload.scope === 'tenant' ? '租户超级密钥' : payload.scope === 'global' ? '平台密钥' : '项目密钥';
    formCard.hidden = true;
    resultCard.hidden = false;
    invitationInput.value = '';
    issuedKey.scrollIntoView({ block: 'center', behavior: 'smooth' });
  } catch (error) {
    showError(error.message || '申请失败，请稍后重试');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = '换取 API Key';
  }
});

copyBtn.addEventListener('click', () => copyText(issuedKey.textContent || ''));

againBtn.addEventListener('click', () => {
  resultCard.hidden = true;
  formCard.hidden = false;
  clearError();
  invitationInput.focus();
});

const timeEl = document.getElementById('gateway-time');
timeEl.textContent = new Date().toLocaleString('zh-CN', { hour12: false });
