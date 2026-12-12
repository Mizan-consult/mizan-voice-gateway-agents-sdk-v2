(() => {
  const el = id => document.getElementById(id);
  const verifyCode = new URLSearchParams(location.hash.slice(1)).get('verify');

  async function api(path, body) {
    const response = await fetch(path, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'تعذر إكمال الطلب. (Request failed.)');
    return data;
  }

  async function verify(code) {
    el('register-form').hidden = true;
    el('register-verify').hidden = false;
    try {
      const result = await api('/api/public/register/verify', { code });
      el('register-verify-status').textContent = result.existing
        ? 'هذا البريد لديه حساب بالفعل. سجّل الدخول أو استعد كلمة المرور.'
        : 'تم تأكيد بريدك وتفعيل الحساب. يمكنك تسجيل الدخول الآن.';
      el('register-login').hidden = false;
    } catch (error) {
      el('register-verify-status').textContent = error.message;
      el('register-feedback').innerHTML = '<a href="/register">طلب رابط تأكيد جديد</a>';
    }
  }

  el('register-form').addEventListener('submit', async event => {
    event.preventDefault();
    const button = el('register-submit');
    button.disabled = true;
    el('register-feedback').textContent = '';
    try {
      await api('/api/public/register', {
        email: el('register-email').value,
        password: el('register-password').value,
        name: el('register-name').value,
        organization: el('register-organization').value,
      });
      el('register-form').reset();
      el('register-feedback').textContent = 'لو البريد متاح للتسجيل، وصلك رابط تأكيد صالح 30 دقيقة. راجع صندوق الوارد والـSpam.';
    } catch (error) {
      el('register-feedback').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });

  if (verifyCode) verify(verifyCode);
})();
