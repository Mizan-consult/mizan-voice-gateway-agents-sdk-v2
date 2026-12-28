(() => {
  'use strict';
  const flow = document.body.dataset.accountFlow;
  const el = id => document.getElementById(id);
  const money = new Intl.NumberFormat('ar-EG', {style:'currency', currency:'EGP'});
  const number = new Intl.NumberFormat('ar-EG');
  const paymentReturn = window.location.pathname === '/checkout/return';
  const params = new URLSearchParams(window.location.hash.slice(1));
  const code = params.get(flow === 'reset' ? 'reset' : 'verify');
  if (flow && (window.location.hash || paymentReturn)) history.replaceState(null, '', window.location.pathname);

  async function api(path, body) {
    const response = await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...(body ? {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)} : {}),
    });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(typeof value.error === 'string' ? value.error : 'تعذر إكمال الطلب. جرّب مرة تانية.');
      error.status = response.status;
      throw error;
    }
    return value;
  }

  function summary(plan) {
    for (const panel of document.querySelectorAll('[data-plan-summary]')) {
      panel.hidden = !plan;
      if (!plan) continue;
      panel.querySelector('[data-plan-price]').textContent = money.format(plan.price / 100) + ' كل 30 يومًا';
      panel.querySelector('[data-plan-voice]').textContent = number.format(plan.minutes) + ' دقيقة';
      panel.querySelector('[data-plan-messages]').textContent = number.format(plan.messages) + ' رسالة';
      panel.querySelector('[data-plan-concurrency]').textContent = number.format(plan.concurrency);
    }
  }

  const say = text => { if (el('account-feedback')) el('account-feedback').textContent = text; };
  const open = (id, visible) => { const node = el(id); if (node) node.hidden = !visible; };
  const formData = form => Object.fromEntries(new FormData(form));
  let plan = null;
  let busy = false;
  let timer;
  let checks = 0;

  function controls(state) {
    for (const id of ['account-link','account-verification','account-checkout','account-payment-actions','account-reset','account-sign-in']) {
      open(id, id === state);
    }
  }

  function checkoutLink(value) {
    if (typeof value !== 'string') return null;
    try {
      const link = new URL(value);
      return link.origin === 'https://accept.paymob.com' && link.pathname === '/unifiedcheckout/' ? link.href : null;
    } catch { return null; }
  }

  function showStatus(data, polling = false) {
    clearTimeout(timer);
    if (data.state === 'paid') {
      controls('account-sign-in');
      say('اتأكد الدفع ومساحة عملك جاهزة. ادخل بالبريد وكلمة المرور اللي اخترتها.');
      return;
    }
    if (data.state === 'open' || data.state === 'checking') {
      controls('account-payment-actions');
      const url = checkoutLink(data.checkoutUrl);
      open('account-resume', !!url && !!plan);
      if (url) el('account-resume').href = url;
      say(data.state === 'open'
        ? 'طلب الدفع مفتوح. كمّل الدفع، أو حدّث الحالة لو خلّصت على Paymob.'
        : 'جاري التحقق من حالة الدفع. تقدر ترجع للصفحة وتراجع النتيجة.');
      if (polling && checks++ < 15) timer = setTimeout(() => refresh(true), 3000);
      return;
    }
    if (plan) {
      controls('account-checkout');
      say(data.state === 'rejected' || data.state === 'expired'
        ? 'محاولة الدفع السابقة لم تكتمل. راجع بياناتك وابدأ محاولة جديدة.'
        : 'البريد متأكد. كمّل بيانات حسابك وانتقل للدفع.');
    } else {
      controls(null);
      say('الاشتراك الذاتي غير متاح حاليًا. تقدر تطلب عرض سعر.');
    }
  }

  async function refresh(polling = false) {
    try { showStatus(await api('/api/public/signup/status'), polling); }
    catch (error) {
      if (error.status === 401 && !paymentReturn && plan) {
        controls('account-link');
        say('ابدأ ببريدك الإلكتروني عشان نأكد حسابك.');
      } else if (error.status === 401) {
        controls('account-sign-in');
        say('جلسة التسجيل انتهت. لو الدفع اتأكد، سجّل الدخول لبريدك.');
      } else say(error.message);
    }
  }

  function submit(id, callback) {
    el(id)?.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      const form = event.currentTarget;
      const button = form.querySelector('button[type=submit]');
      busy = true;
      form.setAttribute('aria-busy', 'true');
      if (button) { button.disabled = true; button.setAttribute('aria-busy', 'true'); }
      try { await callback(form); }
      catch (error) { say(error.message); }
      finally {
        busy = false;
        form.removeAttribute('aria-busy');
        if (button) { button.disabled = false; button.removeAttribute('aria-busy'); }
      }
    });
  }

  async function start() {
    let config;
    try { config = await api('/api/public/plans'); }
    catch { say('تعذر تحميل بيانات الحساب. حدّث الصفحة وحاول مرة تانية.'); return; }
    plan = config.plan;
    if (!flow) {
      const live = config.mode === 'live' && !!plan;
      for (const button of document.querySelectorAll('[data-subscribe]')) button.hidden = !live;
      summary(live ? plan : null);
      if (live) el('home-voice-demo')?.classList.add('outline');
      return;
    }
    if (flow === 'reset') {
      controls(code ? 'account-reset' : config.resetAvailable ? 'account-link' : null);
      say(code ? 'اختر كلمة مرور من 12 حرفًا أو أكثر.' : config.resetAvailable
        ? 'اكتب بريد الحساب عشان تستقبل رابط الاستعادة.' : 'خدمة استعادة كلمة المرور غير متاحة حاليًا. تواصل مع ميزان.');
      return;
    }
    summary(plan);
    open('account-test', config.mode === 'sandbox');
    if (code) {
      controls('account-verification');
      say('اضغط لتأكيد بريدك وفتح جلسة التسجيل.');
    } else if (plan || paymentReturn) {
      await refresh(paymentReturn);
    } else {
      say('الاشتراك الذاتي غير متاح حاليًا. تقدر تطلب عرض سعر.');
    }
  }

  submit('account-link', async form => {
    await api(flow === 'reset' ? '/api/public/password-reset' : '/api/public/signup', formData(form));
    say('لو البريد مؤهل، هيوصلك رابط خلال دقائق. راجع كمان مجلد البريد غير المرغوب فيه.');
  });
  submit('account-reset', async form => {
    await api('/api/public/password-reset/complete', {...formData(form), code});
    form.reset();
    controls('account-sign-in');
    say('اتحفظت كلمة المرور. سجّل الدخول بالكلمة الجديدة.');
  });
  submit('account-checkout', async form => {
    const values = formData(form);
    const data = await api('/api/public/signup/checkout', {...values, consent: values.consent === 'on',
      termsVersion: plan.termsVersion, price: plan.price});
    const redirect = checkoutLink(data.checkoutUrl);
    if (redirect) window.location.assign(redirect);
    else showStatus(data, data.state === 'checking');
  });
  el('account-verify')?.addEventListener('click', async event => {
    const button = event.currentTarget;
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    try { await api('/api/public/signup/verify', {code}); await refresh(); }
    catch (error) { say(error.message); }
    finally { button.disabled = false; button.removeAttribute('aria-busy'); }
  });
  el('account-refresh')?.addEventListener('click', () => refresh());
  start();
})();
