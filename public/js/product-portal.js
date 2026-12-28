(() => {
  'use strict';
  const el = id => document.getElementById(id);
  const currency = new Intl.NumberFormat('ar-EG', {style:'currency', currency:'EGP'});
  const number = new Intl.NumberFormat('ar-EG');
  const date = new Intl.DateTimeFormat('ar-EG', {dateStyle:'medium', timeStyle:'short', timeZone:'Africa/Cairo'});
  const providers = {telegram:'تليجرام', messenger:'ماسنجر', whatsapp:'واتساب'};
  const channelStates = {disconnected:'غير متصل', connecting:'جاري التحقق', connected:'متصل', attention:'راجع بيانات الربط'};
  const messageStates = {queued:'في انتظار الرد', drafting:'المساعد يجهّز الرد', review:'تحتاج متابعة',
    sending:'جاري الإرسال', accepted:'المزود أكد الاستلام', uncertain:'تحقّق من الإرسال في القناة', closed:'تمت المتابعة'};
  const renewalStates = {auto:'يتجدد تلقائيًا', cancel_pending:'جاري التحقق من إيقاف التجديد', cancelled:'التجديد متوقف'};
  const seconds = value => number.format(Math.round(Number(value || 0) / 60 * 10) / 10) + ' دقيقة';
  const money = value => currency.format(Number(value) / 100);
  const node = (tag, text, css) => {
    const result = document.createElement(tag);
    if (text !== undefined) result.textContent = text;
    if (css) result.className = css;
    return result;
  };
  const button = (label, handler, variation = 'o') => {
    const result = node('button', label, 'btn ' + variation);
    result.type = 'button';
    result.addEventListener('click', handler);
    return result;
  };

  async function request(path, body) {
    const response = await fetch(path, {credentials:'same-origin', cache:'no-store', ...(body ?
      {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)} : {})});
    const value = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof value.error === 'string' ? value.error : 'تعذّر تحميل البيانات. جرّب مرة تانية.');
    return value;
  }

  async function busy(control, action, errorTarget) {
    if (control.disabled) return;
    control.disabled = true;
    try { await action(); }
    catch (error) { errorTarget.textContent = error.message; }
    finally { control.disabled = false; }
  }

  function field(label, name, type = 'text', required = true) {
    const wrapper = node('label', label);
    const input = node('input');
    input.name = name;
    input.type = type;
    input.required = required;
    input.dir = 'ltr';
    input.autocomplete = 'off';
    input.maxLength = type === 'password' ? 2048 : 80;
    wrapper.append(input);
    return wrapper;
  }

  function channelForm(channel, reuse = false) {
    const key = channel.provider;
    const form = node('form', undefined, 'product-form');
    if (!reuse) {
      if (key !== 'telegram') form.append(field(key === 'messenger' ? 'معرّف صفحة فيسبوك' : 'معرّف رقم واتساب', 'assetId'));
      if (key === 'whatsapp') form.append(field('معرّف حساب WhatsApp Business', 'businessId'));
      form.append(field(key === 'telegram' ? 'مفتاح البوت من BotFather' : 'مفتاح وصول معتمد من Meta', 'token', 'password'));
    }
    const label = node('label', undefined, 'product-check');
    const consent = node('input');
    consent.type = 'checkbox';
    consent.name = 'consent';
    consent.required = true;
    label.append(consent, node('span', key === 'telegram'
      ? 'أوافق على استخدام البوت لمنشأتي وتحديث رابط استقبال رسائله.'
      : 'أوافق على استقبال رسائل القناة في صندوق ميزان.'));
    const submit = node('button', reuse ? 'استخدم الصفحة المرتبطة' : 'اربط القناة', 'btn');
    submit.type = 'submit';
    form.append(label, submit);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const values = Object.fromEntries(new FormData(form));
      busy(submit, async () => {
        await request('/api/client/channels/' + key + '/connect', {...values, consent:values.consent === 'on',
          ...(reuse ? {source:'company'} : {})});
        form.reset();
        await loadChannels();
        el('channels-status').textContent = 'تم الربط. ابعت رسالة للرد من القناة.';
      }, el('channels-status'));
    });
    return form;
  }

  const readinessStates = {ready:'جاهز', incomplete:'ناقص خطوات', blocked:'متوقف'};
  const readinessMarks = {done:'✓', todo:'○', blocked:'!'};

  async function appendWhatsAppReadiness(card) {
    const box = node('div', undefined, 'channel-readiness');
    box.append(node('p', 'جاري فحص جاهزية واتساب…', 'sub'));
    card.append(box);
    try {
      const data = await request('/api/client/channels/whatsapp/readiness');
      const head = node('div', undefined, 'readiness-head');
      head.append(node('strong', 'جاهزية واتساب'), node('span', readinessStates[data.state] || data.state, 'channel-state'));
      const list = node('ul', undefined, 'readiness-list');
      for (const step of data.steps || []) {
        const item = node('li', undefined, 'readiness-step ' + step.status);
        item.append(node('span', readinessMarks[step.status] || '·', 'readiness-mark'));
        const body = node('div');
        body.append(node('strong', step.label), node('p', step.detail, 'sub'));
        item.append(body);
        list.append(item);
      }
      box.replaceChildren(head, list, node('p', data.etaNote, 'sub readiness-note'));
    } catch (error) {
      box.replaceChildren(node('p', error.message, 'sub'));
    }
  }

  function channelCard(channel) {
    const key = channel.provider;
    const card = node('section', undefined, 'card channel-card');
    card.append(node('h2', providers[key]), node('p', channel.enabled
      ? channelStates[channel.state] : 'في انتظار تهيئة القناة على المنصة', 'channel-state'));
    if (channel.label) card.append(node('p', channel.label, 'channel-name'));
    if (!channel.enabled) return card;
    if (key === 'whatsapp') appendWhatsAppReadiness(card);

    if (channel.state === 'connected') {
      card.append(node('p', channel.tested ? 'اتأكد الرد على رسالة من القناة.' : 'ابعت رسالة من حساب عميل عشان تتأكد من الرد.', 'sub'));
      if (key === 'telegram' && /^@[A-Za-z0-9_]+$/.test(channel.label || '')) {
        const link = node('a', 'افتح البوت', 'btn o');
        link.href = 'https://t.me/' + channel.label.slice(1);
        link.target = '_blank';
        link.rel = 'noopener';
        card.append(link);
      }
      const disconnect = button('فصل القناة', () => busy(disconnect, async () => {
        await request('/api/client/channels/' + key + '/disconnect', {});
        await loadChannels();
        el('channels-status').textContent = 'تم فصل القناة.';
      }, el('channels-status')));
      card.append(disconnect);
    } else if (channel.state !== 'connecting') {
      const details = node('details', undefined, 'channel-configure');
      details.append(node('summary', 'إعداد الربط'), channelForm(channel));
      if (key === 'messenger') details.append(channelForm(channel, true));
      card.append(details);
    }
    return card;
  }

  async function loadChannels() {
    const status = el('channels-status');
    status.textContent = 'جاري تحميل حالة القنوات…';
    try {
      const {channels} = await request('/api/client/channels');
      el('channel-cards').replaceChildren(...channels.map(channelCard));
      status.textContent = '';
    } catch (error) { status.textContent = error.message; }
  }

  let thread = '';
  let inboxSequence = 0;
  let cursor = '';

  async function messageAction(message, action, control, text) {
    await busy(control, async () => {
      const result = await request('/api/client/inbox/' + message.id, {action, text});
      await loadInbox();
      if (action === 'reply') el('inbox-status').textContent = messageStates[result.state] || '';
      else if (action === 'resume') el('inbox-status').textContent = result.requeued
        ? 'تم استئناف الرد التلقائي وإعادة جدولة ' + result.requeued + ' رسالة للمعالجة.'
        : 'تم استئناف الرد التلقائي.';
    }, el('inbox-status'));
  }

  function renderMessage(message) {
    const card = node('article', undefined, 'inbox-message');
    const title = node('div', undefined, 'inbox-title');
    title.append(node('h3', message.name), node('span', providers[message.channel], 'channel-state'));
    const when = date.format(message.receivedAt * 1000);
    title.append(node('time', when));
    card.append(title, node('p', message.text, 'inbox-text'));
    const status = node('p', messageStates[message.state] || message.state, 'sub');
    card.append(status);
    if (message.reply) card.append(node('blockquote', message.reply, 'inbox-reply'));
    const controls = node('div', undefined, 'product-actions');
    if (!thread) controls.append(button('افتح المحادثة', () => {
      thread = message.thread;
      loadInbox();
    }));
    else {
      controls.append(button(message.manual ? 'استأنف الرد الآلي' : 'حوّل لمتابعة يدوية', event =>
        messageAction(message, message.manual ? 'resume' : 'manual', event.currentTarget)));
    }
    if (message.state === 'uncertain' || message.state === 'review') controls.append(button('تمت المتابعة', event =>
      messageAction(message, 'close', event.currentTarget)));
    if (controls.childElementCount) card.append(controls);
    if (message.canReply) {
      const form = node('form', undefined, 'product-form');
      const label = node('label', 'الرد على ' + message.name);
      const input = node('textarea');
      input.required = true;
      input.rows = 3;
      input.maxLength = 1500;
      label.append(input);
      const send = node('button', 'أرسل الرد', 'btn');
      send.type = 'submit';
      form.append(label, send);
      card.append(form);
      form.addEventListener('submit', event => {
        event.preventDefault();
        messageAction(message, 'reply', send, input.value);
      });
    }
    return card;
  }

  async function loadInbox(append = false) {
    const sequence = ++inboxSequence;
    const status = el('inbox-status');
    const params = new URLSearchParams();
    status.textContent = 'جاري تحميل الرسائل…';
    if (!append) { cursor = ''; el('inbox-list').replaceChildren(); }
    el('inbox-more').hidden = true;
    el('inbox-clear-thread').hidden = !thread;
    if (thread) params.set('thread', thread);
    if (el('inbox-channel').value) params.set('channel', el('inbox-channel').value);
    if (el('inbox-filter').value) params.set('filter', el('inbox-filter').value);
    if (append && cursor) params.set('before', cursor);
    try {
      const {messages} = await request('/api/client/inbox?' + params);
      if (sequence !== inboxSequence) return;
      status.textContent = messages.length ? '' : append ? 'وصلت لأقدم الرسائل المتاحة.' : 'لا توجد رسائل في العرض ده.';
      cursor = messages.at(-1)?.cursor || '';
      el('inbox-list').append(...messages.map(renderMessage));
      el('inbox-more').hidden = messages.length !== 50 || !cursor;
    } catch (error) {
      if (sequence === inboxSequence) status.textContent = error.message;
    }
  }

  let offer = null;
  function facts(entries) {
    return entries.map(([label, value]) => {
      const row = node('div');
      row.append(node('dt', label), node('dd', value));
      return row;
    });
  }

  async function loadSubscription() {
    const status = el('subscription-status');
    status.textContent = 'جاري تحميل الاشتراك…';
    try {
      const value = await request('/api/client/subscription');
      const subscription = value.subscription;
      offer = value.offer;
      el('subscription-details').hidden = !subscription;
      el('subscription-receipts').hidden = !subscription;
      el('subscription-renew').hidden = !subscription || subscription.active || subscription.renewal !== 'cancelled' || !offer;
      el('subscription-cancel').hidden = !subscription || subscription.renewal !== 'auto';
      if (!subscription) { status.textContent = 'تجد استهلاك المكالمات المسجّل لحسابك بالأسفل.'; return; }
      status.textContent = value.checkout === 'checking' ? 'جاري التحقق من دفعة الاشتراك.' : subscription.renewalFailed
        ? 'آخر تجديد تعذّر. تقدر تراجع حالة الاشتراك وتاريخ نهاية الفترة المدفوعة.'
        : subscription.active ? 'اشتراك مساحة العمل نشط.' : 'انتهت الفترة المدفوعة.';
      el('subscription-details').replaceChildren(...facts([
        ['الباقة', money(subscription.amount_piasters) + ' كل 30 يومًا'],
        ['نهاية الفترة', date.format(subscription.paidUntil * 1000)],
        ['التجديد', renewalStates[subscription.renewal]],
        ['المكالمات', seconds(subscription.seconds_used) + ' من ' + seconds(subscription.voice_seconds)],
        ['الرسائل', number.format(subscription.messages_used) + ' من ' + number.format(subscription.messages)],
      ]));
      if (offer) el('subscription-renew-price').textContent = money(offer.price) + ' كل 30 يومًا';
      el('subscription-receipt-list').replaceChildren(...value.receipts.map(receipt => {
        const item = node('li');
        item.append(node('strong', money(receipt.amount_piasters)), node('span', date.format(receipt.paid_at * 1000)),
          node('span', receipt.reversed_at ? 'مرتجع' : 'دفعة مؤكدة'), node('bdi', receipt.transaction_id));
        return item;
      }));
    } catch (error) { status.textContent = error.message; }
  }

  async function loadXPay() {
    const status = el('xpay-status');
    if (!status) return;
    try {
      const value = await request('/api/client/subscription/xpay');
      el('xpay-renew').hidden = !value.available;
      if (!value.available) {
        status.textContent = 'الدفع المباشر عبر XPay غير متاح حاليًا.';
        el('xpay-invoice-list').replaceChildren();
        return;
      }
      status.textContent = !value.paidUntil ? 'ابدأ اشتراكك الأول عبر XPay.'
        : value.paidUntil * 1000 > Date.now() ? 'الاشتراك المدفوع نشط حتى ' + date.format(value.paidUntil * 1000) + '.'
        : 'انتهت الفترة المدفوعة. جدد للاستمرار في الخدمة.';
      if (value.plan) el('xpay-renew').textContent = 'تجديد الاشتراك — ' + money(value.plan.price) + ' كل 30 يومًا';
      const invoiceStates = {pending:'في انتظار الدفع', paid:'مدفوعة', failed:'تعذّرت', expired:'منتهية'};
      el('xpay-invoice-list').replaceChildren(...value.invoices.map(invoice => {
        const item = node('li');
        item.append(node('strong', money(invoice.amount_piasters)),
          node('span', 'الفترة حتى ' + date.format(invoice.period_end * 1000)),
          node('span', invoiceStates[invoice.status] || invoice.status));
        return item;
      }));
    } catch (error) { status.textContent = error.message; }
  }

  async function loadSetup(user, status) {
    if (!user || el('page-overview').hidden) return;
    el('setup-knowledge').textContent = typeof status.knowledge_count === 'number'
      ? status.knowledge_count ? number.format(status.knowledge_count) + ' إجابات في قاعدة المعرفة' : 'أضف أول إجابة لأسئلة عملائك.'
      : 'تعذّر التحقق من قاعدة المعرفة.';
    el('setup-voice').textContent = status.calls?.completed > 0 ? 'فيه مكالمة مكتملة في السجل.' : 'جرّب المساعد قبل مشاركة الرابط.';
    if (/^[a-z0-9][a-z0-9-]{1,62}$/.test(user.tenantSlug)) {
      const link = el('setup-try-call');
      link.href = '/c/' + user.tenantSlug;
      link.hidden = false;
    }
    try {
      const {channels} = await request('/api/client/channels');
      const channel = channels.find(item => item.provider === 'telegram');
      el('setup-telegram').textContent = channel?.tested ? 'اتأكد الرد على رسالة.' : channel?.state === 'connected'
        ? 'متصل. ابعت رسالة للتجربة.' : channel?.enabled ? 'اربط بوت مساحة العمل.' : 'في انتظار تهيئة تليجرام.';
    } catch { el('setup-telegram').textContent = 'تعذّر التحقق من ربط تليجرام.'; }
  }

  el('inbox-refresh').addEventListener('click', () => loadInbox());
  el('inbox-more').addEventListener('click', () => loadInbox(true));
  el('inbox-filter').addEventListener('change', () => loadInbox());
  el('inbox-channel').addEventListener('change', () => { thread = ''; loadInbox(); });
  el('inbox-clear-thread').addEventListener('click', () => { thread = ''; loadInbox(); });
  el('channels-refresh').addEventListener('click', loadChannels);
  el('subscription-refresh').addEventListener('click', loadSubscription);
  el('xpay-refresh').addEventListener('click', loadXPay);
  el('xpay-renew').addEventListener('click', () => busy(el('xpay-renew'), async () => {
    const response = await request('/api/client/subscription/xpay/checkout', {});
    const url = new URL(response.checkoutUrl);
    if (url.protocol === 'https:' && url.hostname === 'checkout.xpay.app') location.assign(url.href);
  }, el('xpay-status')));
  el('subscription-cancel').addEventListener('click', () => el('subscription-cancel-dialog').showModal());
  el('subscription-confirm-cancel').addEventListener('click', event => {
    el('subscription-cancel-dialog').close();
    busy(event.currentTarget, async () => {
      await request('/api/client/subscription/cancel', {});
      await loadSubscription();
      el('subscription-status').focus();
    }, el('subscription-status'));
  });
  el('subscription-renew').addEventListener('submit', event => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    busy(form.querySelector('button[type=submit]'), async () => {
      const response = await request('/api/client/subscription/checkout', {...values, consent:values.consent === 'on',
        price:offer.price, termsVersion:offer.termsVersion});
      if (response.checkoutUrl) {
        const url = new URL(response.checkoutUrl);
        if (url.origin === 'https://accept.paymob.com' && url.pathname === '/unifiedcheckout/') location.assign(url.href);
      } else {
        el('subscription-status').textContent = 'جاري التحقق من دفعة الاشتراك.';
      }
    }, el('subscription-status'));
  });
  window.MizanProduct = {loadInbox, loadChannels, loadSetup, loadSubscription, loadXPay};
})();
