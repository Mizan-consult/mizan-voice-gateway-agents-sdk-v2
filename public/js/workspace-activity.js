/* Mizan Workspace activity: interactive Glass Box view.
   Reads only the existing authenticated JSON API:
     GET /api/client/glassbox?kind=call|message|task|request[&before][&q]
     GET /api/client/glassbox?kind=<kind>&id=<record id>
   Renders stored evidence; it never invents tool activity, progress or receipts. */
(function () {
  'use strict';

  const $ = id => document.getElementById(id);
  const list = $('activity-list');
  if (!list) return;

  const DATE = new Intl.DateTimeFormat('ar-EG', { dateStyle: 'medium', timeStyle: 'short' });
  const NUMBER = new Intl.NumberFormat('ar-EG');
  const KINDS = ['call', 'message', 'task', 'request'];
  const API = '/api/client/glassbox';

  const KIND_LABELS = { call: 'المكالمات', message: 'الرسائل', task: 'المهام', request: 'الطلبات' };
  const KIND_SINGULAR = { call: 'مكالمة', message: 'رسالة', task: 'مهمة', request: 'طلب' };
  const CATEGORY_LABELS = {
    call: 'مكالمة', message: 'رسالة', task: 'مهمة', request: 'طلب', booking: 'حجز',
    contact_record: 'تسجيل جهة اتصال', support_record: 'تسجيل طلب دعم', invoice: 'فاتورة',
    callback_request: 'طلب معاودة اتصال'
  };
  const STATE_LABELS = {
    received: 'تم الاستلام', recorded: 'مسجل', planned: 'مخطط', executing: 'جارٍ التنفيذ',
    verified: 'نتيجة موثقة', delivered: 'تم التسليم', pending_approval: 'بانتظار الموافقة',
    waiting: 'انتظار', failed: 'تعذر التنفيذ', cancelled: 'ملغي', requires_follow_up: 'يحتاج متابعة'
  };
  const STATE_TONES = {
    verified: 'ok', delivered: 'ok', executing: 'info', pending_approval: 'warn',
    waiting: 'warn', requires_follow_up: 'warn', failed: 'danger', cancelled: 'neutral',
    received: 'neutral', recorded: 'neutral', planned: 'neutral'
  };
  const OUTCOME_LABELS = {
    persisted: 'السجل محفوظ', call_ended: 'انتهت المكالمة؛ لا يعني تنفيذ الطلب',
    call_abandoned: 'المكالمة لم تكتمل', call_active: 'مكالمة جارية',
    provider_confirmed: 'تأكيد من الخدمة',
    provider_accepted: 'الخدمة قبلت الطلب؛ وصوله للمتلقي غير مثبت',
    delivery_confirmed: 'تسليم مثبت',
    reconciliation_required: 'النتيجة غير مؤكدة؛ راجعها قبل إعادة المحاولة',
    approval_required: 'موافقة مطلوبة', unavailable: 'لا يوجد دليل كافٍ',
    request_closed: 'أغلق الطلب محليًا؛ التسليم غير مثبت',
    request_responded: 'تم تسجيل رد محلي؛ وصوله غير مثبت',
    legacy_status: 'حالة قديمة تحتاج مراجعة', execution_failed: 'تعذر التنفيذ',
    execution_started: 'بدأ التنفيذ', cancelled_reason: 'ألغي', follow_up: 'متابعة',
    review: 'مراجعة', reconcile: 'تحقق من النتيجة', none: 'لا إجراء مسجل'
  };
  const NEXT_LABELS = { follow_up: 'متابعة', reconcile: 'تحقق من النتيجة', review: 'مراجعة' };
  const ATTEMPT_STATES = {
    awaiting_confirmation: 'بانتظار التأكيد', confirmed: 'مؤكد', executing: 'جارٍ التنفيذ',
    failed: 'فشل', cancelled: 'ملغي'
  };
  const EVIDENCE_LABELS = {
    mobile_gateway: 'بوابة ميزان الخلوية', call_record: 'سجل المكالمة', conversation: 'المحادثة',
    bookings: 'الحجوزات', integration_receipts: 'إيصالات التكامل', owner_actions: 'إجراءات المالك',
    invoices: 'الفواتير', requests: 'الطلبات', trace: 'تتبع المزود', operation_events: 'أحداث التشغيل',
    deliverable: 'الناتج المعتمد', tts_output: 'مقاطع صوت ميزان'
  };
  const EVIDENCE_VALUES = {
    available: 'متاح', unavailable: 'غير متاح', truncated: 'معروض جزئيًا (محدود)',
    current_key_only: 'السجلات الحالية فقط (مفتاح التشفير الحالي)',
    metadata_only_transcript_disabled: 'بيانات وصفية فقط؛ نص المكالمة الخلوية غير محفوظ',
    channel_conflict_transcript_withheld: 'تعارض في القناة؛ حُجب النص',
    transcript_only: 'نص المكالمة فقط',
    channel_unconfirmed_existing_redacted_records: 'سجلات قديمة منقّحة؛ القناة غير مؤكدة',
    authorized_inbox: 'من صندوق الرسائل المصرح', approved_local_output: 'ناتج محلي معتمد',
    not_configured: 'غير مهيأ', available_may_be_partial: 'متاح؛ قد يكون جزئيًا',
    no_supported_clips_or_disabled: 'لا توجد مقاطع مدعومة أو الاختيار مغلق',
    export_unverified: 'تصدير التتبع غير متحقق'
  };
  const EVENT_TYPE_LABELS = {
    call_missed: 'مكالمة فائتة', call_answered: 'الجهاز أبلغ بالرد',
    call_ended: 'الجهاز أبلغ بانتهاء المكالمة', provider_error: 'خطأ مزود',
    handoff_requested: 'طلب معاودة الاتصال', audio_ready: 'الصوت جاهز حسب الجهاز',
    audio_unavailable: 'الصوت غير متاح', gateway_state: 'تغير حالة الجهاز',
    call_outcome: 'نتيجة أبلغ بها الجهاز', gateway_fallback: 'العودة للهاتف'
  };
  const INTERACTION_LABELS = { completed: 'مكتملة', abandoned: 'غير مكتملة', active: 'جارية' };
  const DEVICE_STATUS = { active: 'نشط', revoked: 'ملغى' };
  const DURATION_LABELS = {
    server_session_not_cellular_billable_duration: 'مدة جلسة الخادم؛ ليست مدة فاتورة شركة الهاتف.',
    estimated_server_session: 'مدة تقديرية عند انقطاع الجلسة؛ ليست مدة اتصال الشبكة.'
  };

  const state = {
    kind: 'call', query: '', before: null, operations: [], truncated: false,
    exhausted: false, loading: false, controller: null, generation: 0, hasLoaded: false
  };

  const element = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };

  function timestamp(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function date(value) {
    const seconds = timestamp(value);
    if (seconds === null) return 'غير متاح';
    const parsed = new Date(seconds * 1000);
    return Number.isFinite(parsed.getTime()) ? DATE.format(parsed) : 'غير متاح';
  }

  function duration(seconds) {
    if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
    const minutes = Math.floor(seconds / 60);
    return minutes ? NUMBER.format(minutes) + ' د ' + NUMBER.format(seconds % 60) + ' ث' : NUMBER.format(seconds) + ' ث';
  }

  function stateLabel(value) {
    return STATE_LABELS[value] || String(value || 'غير محدد');
  }

  function outcomeLabel(value) {
    return OUTCOME_LABELS[value] || String(value || 'غير محدد');
  }

  function badge(text, tone, withDot = true) {
    const node = element('span', 'ws-badge', text);
    node.dataset.tone = tone || 'neutral';
    if (!withDot) node.dataset.dot = 'false';
    return node;
  }

  function icon(name) {
    const paths = {
      call: ['M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z'],
      message: ['M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l2-4a8.5 8.5 0 1 1 15-4.5z'],
      task: ['M9 11l3 3L22 4', 'M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11'],
      request: ['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h5'],
      booking: ['M8 2v4M16 2v4', 'M3 9h18', 'M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M9 15l2 2 4-4'],
      contact_record: ['M9 8a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6', 'M16 4.8a3.5 3.5 0 0 1 0 6.4', 'M18 14.4c2 .7 3.5 2.6 3.5 5.6'],
      support_record: ['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', 'M12 8v4', 'M12 16h.01'],
      invoice: ['M4 2h16v20l-4-2-4 2-4-2-4 2z', 'M8 8h8', 'M8 12h8', 'M8 16h5'],
      callback_request: ['M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z', 'M17 3l4 4-4 4'],
      default: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 8v5', 'M12 16h.01']
    };
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths[name] || paths.default) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }

  function section(title, hint) {
    const wrap = element('section', 'ws-op-section');
    const heading = element('h4', null, title);
    if (hint) heading.append(element('small', null, hint));
    wrap.append(heading);
    return wrap;
  }

  function copyButton(text, label = 'نسخ') {
    const button = element('button', 'ws-btn', label);
    button.type = 'button';
    button.dataset.variant = 'secondary';
    button.dataset.size = 'sm';
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(text);
        button.textContent = 'تم النسخ';
        window.MizanUI?.toast('تم نسخ النص إلى الحافظة', { tone: 'ok' });
      } catch {
        button.textContent = 'تعذر النسخ';
      }
      setTimeout(() => { button.textContent = label; }, 1800);
    });
    return button;
  }

  function downloadButton(text, filename, label = 'تنزيل النص') {
    const button = element('button', 'ws-btn', label);
    button.type = 'button';
    button.dataset.variant = 'secondary';
    button.dataset.size = 'sm';
    button.addEventListener('click', () => {
      const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    return button;
  }

  function alertBox(message, tone = 'danger', retry) {
    const box = element('div', 'ws-alert', message);
    box.dataset.tone = tone;
    box.setAttribute('role', tone === 'danger' ? 'alert' : 'status');
    if (retry) {
      const actions = element('div', 'ws-alert-actions');
      const button = element('button', 'ws-btn', 'إعادة المحاولة');
      button.type = 'button';
      button.dataset.variant = 'secondary';
      button.dataset.size = 'sm';
      button.addEventListener('click', retry);
      actions.append(button);
      box.append(actions);
    }
    return box;
  }

  function skeleton() {
    const stack = element('div', 'ws-skeleton-stack');
    for (const size of ['lg', 'md', null, 'md']) {
      const line = element('span', 'ws-skeleton ws-skeleton-line');
      if (size) line.dataset.size = size;
      stack.append(line);
    }
    stack.setAttribute('aria-hidden', 'true');
    return stack;
  }

  function emptyState(title, text, action) {
    const box = element('div', 'ws-empty');
    box.append(element('strong', null, title), element('p', null, text));
    if (action) box.append(action);
    return box;
  }

  /* ---------------------------------------------------------------------- */
  /* List                                                                    */
  /* ---------------------------------------------------------------------- */
  const rawQuery = () => {
    const query = state.query.trim();
    const prefix = state.kind + ':';
    return query.startsWith(prefix) ? query.slice(prefix.length) : query;
  };

  function setStatus(text) {
    const status = $('activity-status');
    if (status) status.textContent = text;
  }

  function setAlert(node) {
    const box = $('activity-alert');
    if (box) box.replaceChildren(...(node ? [node] : []));
  }

  async function request(path, signal) {
    const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal });
    if (response.status === 401) {
      location.replace('/login');
      throw Object.assign(Error('unauthorized'), { code: 401 });
    }
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const error = Object.assign(Error('HTTP ' + response.status), { code: response.status, data });
      throw error;
    }
    return data;
  }

  async function load(reset = true) {
    if (reset) {
      state.before = null;
      state.operations = [];
      state.truncated = false;
      state.exhausted = false;
      list.replaceChildren();
    }
    state.controller?.abort();
    const controller = new AbortController();
    state.controller = controller;
    const run = ++state.generation;
    state.loading = true;
    setAlert(null);
    const more = $('activity-more');
    const refresh = $('activity-refresh');
    if (refresh) refresh.disabled = true;
    if (more) {
      more.disabled = true;
      more.hidden = true;
    }
    list.setAttribute('aria-busy', 'true');
    setStatus(reset ? 'جاري تحميل السجل…' : 'جاري تحميل سجلات أقدم…');
    if (reset) list.append(skeleton());

    const params = new URLSearchParams({ kind: state.kind });
    if (!reset && state.before !== null) params.set('before', String(state.before));
    if (rawQuery()) params.set('q', rawQuery());

    try {
      const data = await request(API + '?' + params, controller.signal);
      if (run !== state.generation) return;
      const operations = Array.isArray(data?.operations) ? data.operations : null;
      if (data?.source_status === 'unavailable' || operations === null) {
        list.replaceChildren();
        setAlert(alertBox('مصدر السجل غير متاح الآن. لا يمكن استنتاج عدد السجلات أو حالتها.', 'danger', () => load(reset)));
        setStatus('تعذر تحميل السجل.');
        return;
      }
      const known = new Set(state.operations.map(op => op.operation_id));
      const fresh = operations.filter(op => {
        if (!op || typeof op.operation_id !== 'string' || known.has(op.operation_id)) return false;
        known.add(op.operation_id);
        return true;
      });
      if (reset) list.replaceChildren();
      state.operations.push(...fresh);
      for (const operation of fresh) list.append(operationCard(operation));
      state.truncated = data.truncated === true;
      state.hasLoaded = true;

      const oldest = state.operations.reduce((value, op) => {
        const at = timestamp(op.timestamp);
        return at !== null && (value === null || at < value) ? at : value;
      }, null);
      if (!state.operations.length) {
        list.append(emptyState(
          state.query ? 'لا توجد نتائج' : 'لا توجد سجلات',
          state.query
            ? 'لا يوجد سجل بهذا المعرّف في «' + (KIND_SINGULAR[state.kind] || state.kind) + '». جرّب نوعًا آخر أو امسح البحث.'
            : 'لا توجد سجلات محفوظة من هذا النوع بعد. السجل يعرض ما حُفظ فعلًا فقط.'
        ));
      }
      if (!reset && fresh.length === 0 && operations.length) {
        state.exhausted = true;
        setAlert(alertBox('لم تُرجع صفحة التحميل سجلات جديدة، غالبًا لأن عدة سجلات تتشارك نفس الثانية الزمنية. استخدم البحث بمعرّف السجل للمتابعة.', 'warn'));
      }
      if (oldest === null) state.truncated = false;
      state.before = oldest;
      if (more) {
        more.hidden = !state.truncated || state.exhausted;
        more.disabled = false;
      }
      setStatus(
        'السجلات المعروضة: ' + NUMBER.format(state.operations.length) +
        (state.query ? ' · البحث: ' + rawQuery() : '') +
        (state.truncated && !state.exhausted ? ' · توجد سجلات أقدم' : ' · وصلت لأقدم سجل متاح') +
        ' · آخر تحديث ' + new Intl.DateTimeFormat('ar-EG', { timeStyle: 'short' }).format(new Date())
      );
    } catch (error) {
      if (run !== state.generation || controller.signal.aborted) return;
      list.replaceChildren();
      const message = error.code === 403
        ? 'لا تملك صلاحية عرض سجل العمل لهذا الحساب.'
        : error.code === 400
          ? 'فلتر البحث غير صالح. امسح البحث وحاول مرة أخرى.'
          : error.code === 503
            ? 'مصدر السجل غير متاح الآن؛ لا يمكن استنتاج عدد السجلات.'
            : error.code === 401
              ? 'انتهت الجلسة؛ سجّل الدخول مرة أخرى.'
              : 'تعذر تحميل السجل. راجع الاتصال وحاول مرة أخرى.';
      setAlert(alertBox(message, 'danger', () => load(reset)));
      setStatus('تعذر تحميل السجل.');
      if (!reset && state.operations.length && more) {
        more.hidden = false;
        more.disabled = false;
      }
    } finally {
      if (run === state.generation) {
        state.loading = false;
        list.setAttribute('aria-busy', 'false');
        if (refresh) refresh.disabled = false;
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Operation cards                                                         */
  /* ---------------------------------------------------------------------- */
  function operationCard(operation) {
    const card = element('details', 'ws-op');
    card.dataset.state = String(operation.state || '');
    card.dataset.operationId = operation.operation_id;

    const summary = document.createElement('summary');
    const category = element('span', 'ws-op-cat');
    category.append(icon(operation.category));
    const title = element('span', 'ws-op-title');
    const name = element('strong', null, operation.objective || CATEGORY_LABELS[operation.category] || 'سجل');
    title.append(name, element('small', null, operation.operation_id));
    const side = element('span', 'ws-op-side');
    side.append(badge(stateLabel(operation.state), STATE_TONES[operation.state] || 'neutral'));
    if (timestamp(operation.timestamp) !== null) {
      const time = element('span', 'ws-meta');
      time.append(element('time', null, date(operation.timestamp)));
      side.append(time);
    }
    summary.append(category, title, side);

    const body = element('div', 'ws-op-body');
    body.dataset.loaded = 'false';
    card.append(summary, body);
    card.addEventListener('toggle', () => {
      if (card.open && body.dataset.loaded === 'false' && body.dataset.loading !== 'true') {
        loadDetail(operation, body, card);
      }
    });
    return card;
  }

  function rawIdFor(operation) {
    const prefix = state.kind + ':';
    return typeof operation.operation_id === 'string' && operation.operation_id.startsWith(prefix)
      ? operation.operation_id.slice(prefix.length) : null;
  }

  async function loadDetail(operation, body, card) {
    const id = rawIdFor(operation);
    if (!id) {
      body.dataset.loaded = 'true';
      body.append(alertBox('لا يمكن فتح تفاصيل هذا السجل من هذه الصفحة. استخدم سجل العمل الكامل.', 'warn'));
      return;
    }
    body.dataset.loading = 'true';
    body.replaceChildren(skeleton());
    try {
      const data = await request(API + '?' + new URLSearchParams({ kind: state.kind, id }));
      body.replaceChildren(...renderDetail(operation, data, id));
      body.dataset.loaded = 'true';
    } catch (error) {
      if (error.code === 401 || error.name === 'AbortError') return;
      body.replaceChildren(alertBox(
        error.code === 404 ? 'لم يعد هذا السجل متاحًا أو لا يخص منشأتك.' : 'تعذر تحميل تفاصيل السجل.',
        'danger',
        () => loadDetail(operation, body, card)
      ));
      body.dataset.loaded = 'false';
    } finally {
      body.dataset.loading = 'false';
    }
  }

  function operationRow(operation) {
    const row = element('div', 'ws-op-row');
    const main = element('div');
    const heading = element('div', 'ws-cluster');
    heading.append(
      badge(CATEGORY_LABELS[operation.category] || operation.category, 'brand', false),
      badge(stateLabel(operation.state), STATE_TONES[operation.state] || 'neutral')
    );
    main.append(heading);
    main.append(element('small', null, outcomeLabel(operation.outcome_code) + ' · ' + date(operation.timestamp)));
    if (operation.receipt_ref) main.append(element('div', 'ws-receipt', 'مرجع إثبات: ' + operation.receipt_ref));
    else main.append(element('div', 'ws-no-receipt', 'لا يوجد إثبات تسليم'));
    if (operation.next_action) main.append(element('small', null, 'الإجراء التالي: ' + (NEXT_LABELS[operation.next_action] || operation.next_action)));
    const meta = element('div', 'ws-stack');
    meta.dataset.gap = 'sm';
    meta.append(element('small', 'ws-mono ws-bidi', operation.operation_id));
    row.append(main, meta);
    return row;
  }

  function evidenceState(value) {
    if (value === 'available' || value === 'authorized_inbox' || value === 'approved_local_output' || value === 'transcript_only' || value === 'available_may_be_partial') return 'available';
    if (value === 'unavailable' || value === 'not_configured') return 'unavailable';
    return 'partial';
  }

  function evidencePanel(availability) {
    const wrap = section('تغطية الأدلة', 'ما هو محفوظ فعلًا لهذا السجل');
    const listNode = element('ul', 'ws-evidence');
    const entries = Object.entries(availability || {});
    if (!entries.length) {
      listNode.append(element('li', null, 'حالة الأدلة غير متاحة.'));
    }
    for (const [key, value] of entries) {
      const item = document.createElement('li');
      item.dataset.state = evidenceState(value);
      item.append(
        element('span', 'ws-evidence-dot'),
        (() => {
          const text = element('span');
          text.append(
            element('strong', null, EVIDENCE_LABELS[key] || key),
            element('small', null, EVIDENCE_VALUES[value] || String(value))
          );
          return text;
        })()
      );
      listNode.append(item);
    }
    wrap.append(listNode);
    return wrap;
  }

  function attemptsPanel(attempts) {
    if (!Array.isArray(attempts) || !attempts.length) return null;
    const wrap = section('محاولات التنفيذ المعتمدة من المالك', 'الموافقة ليست دليل تسليم');
    for (const attempt of attempts) {
      const row = element('div', 'ws-op-row');
      const main = element('div');
      main.append(element('strong', null, CATEGORY_LABELS[attempt.category] || attempt.category));
      const stateText = attempt.expired ? 'انتهت مهلة الموافقة'
        : attempt.state === 'confirmed' && !attempt.receipt_verified ? 'تأكيد غير مطابق للإيصال الحالي'
          : (ATTEMPT_STATES[attempt.state] || attempt.state);
      main.append(element('small', null, stateText + ' · ' + date(attempt.at)));
      row.append(main, element('small', 'ws-mono ws-bidi', String(attempt.id)));
      wrap.append(row);
    }
    return wrap;
  }

  function timelinePanel(milestones, events) {
    const items = [];
    for (const milestone of Array.isArray(milestones) ? milestones : []) {
      items.push({
        at: milestone.at,
        title: milestone.code === 'call_started' ? 'وقت بدء المكالمة المحفوظ'
          : milestone.code === 'call_ended' ? 'وقت انتهاء المكالمة المحفوظ'
            : 'حدث: ' + milestone.code,
        tone: 'info'
      });
    }
    for (const event of Array.isArray(events) ? events : []) {
      items.push({
        at: event.occurred_at,
        title: stateLabel(event.state),
        detail: outcomeLabel(event.outcome_code),
        tone: STATE_TONES[event.state] || 'neutral'
      });
    }
    if (!items.length) return null;
    items.sort((a, b) => (timestamp(a.at) ?? 0) - (timestamp(b.at) ?? 0));
    const wrap = section('التسلسل المسجل', 'الأحداث المحفوظة فقط');
    const listNode = element('ol', 'ws-timeline');
    for (const item of items) {
      const row = document.createElement('li');
      row.dataset.tone = item.tone;
      row.append(element('strong', null, item.title));
      row.append(element('small', null, [item.detail, date(item.at)].filter(Boolean).join(' · ')));
      listNode.append(row);
    }
    wrap.append(listNode);
    return wrap;
  }

  function conversationPanel(conversation, availability) {
    const wrap = section('المحادثة', 'النص المنقّح المحفوظ فقط');
    if (!Array.isArray(conversation)) {
      wrap.append(element('p', 'ws-muted ws-small', EVIDENCE_VALUES[availability?.call_record] || 'لا توجد محادثة محفوظة متاحة هنا.'));
      return wrap;
    }
    if (!conversation.length) {
      wrap.append(element('p', 'ws-muted ws-small', 'لا توجد أدوار محادثة محفوظة.'));
      return wrap;
    }
    const log = element('div', 'ws-conversation');
    log.setAttribute('role', 'log');
    log.setAttribute('aria-label', 'أدوار المحادثة المحفوظة');
    for (const turn of conversation) {
      const bubble = element('div', 'ws-turn');
      bubble.dataset.speaker = turn.speaker === 'caller' ? 'caller' : 'mizan';
      bubble.append(element('small', null, (turn.speaker === 'caller' ? 'المتصل' : 'ميزان') + (turn.turn_index !== undefined ? ' · ' + turn.turn_index : '')));
      bubble.append(element('span', null, String(turn.transcript_redacted ?? '')));
      log.append(bubble);
    }
    wrap.append(log);
    return wrap;
  }

  function artifactCard(title, tone, preview, actions, meta) {
    const card = element('div', 'ws-artifact');
    const head = element('div', 'ws-artifact-head');
    head.append(element('strong', null, title));
    if (tone) head.append(badge(tone.text, tone.tone));
    const body = element('div', 'ws-artifact-body');
    if (meta) body.append(element('p', 'ws-meta', meta));
    if (preview) body.append(element('pre', 'ws-artifact-preview', preview));
    card.append(head, body);
    if (actions && actions.length) {
      const footer = element('div', 'ws-artifact-actions');
      footer.append(...actions);
      card.append(footer);
    }
    return card;
  }

  function artifactsPanel(detail, recordId) {
    const entries = [];
    if (detail.deliverable && typeof detail.deliverable.content === 'string') {
      const artifact = detail.deliverable;
      const actions = [
        downloadButton(artifact.content, 'mizan-owner-output.txt'),
        copyButton(artifact.content)
      ];
      if (state.kind === 'task' && recordId) {
        const link = element('a', 'ws-btn', 'بيانات التسليم (JSON)');
        link.href = '/api/client/glassbox/delivery?' + new URLSearchParams({ kind: 'task', id: recordId });
        link.dataset.variant = 'secondary';
        link.dataset.size = 'sm';
        actions.push(link);
      }
      entries.push(artifactCard('الناتج المحلي المعتمد', { text: artifact.state === 'published' ? 'منشور' : 'معتمد', tone: artifact.state === 'published' ? 'ok' : 'brand' }, artifact.content, actions,
        artifact.receipt_ref ? 'مرجع تسليم: ' + artifact.receipt_ref : 'لا يوجد إثبات تسليم خارجي؛ الموافقة لا تعني التسليم.'));
    }
    if (Array.isArray(detail.tts_output_clips) && detail.tts_output_clips.length && state.kind === 'call' && recordId) {
      const actions = detail.tts_output_clips.map(clip => {
        const link = element('a', 'ws-btn', 'تنزيل مقطع ' + (clip.sequence ?? ''));
        link.dataset.variant = 'secondary';
        link.dataset.size = 'sm';
        link.href = '/api/client/glassbox/tts-output?' + new URLSearchParams({ kind: 'call', id: recordId, clip: clip.id });
        return link;
      });
      entries.push(artifactCard('صوت ميزان المرسل من TTS', { text: 'قد يكون جزئيًا', tone: 'warn' }, null, actions,
        'المقاطع تثبت ما أرسله الخادم فقط، وليس تشغيل الصوت لدى المستمع.'));
    }
    if (!entries.length) return null;
    const wrap = section('النواتج والمرفقات', 'الملفات المحفوظة المتاحة');
    wrap.append(...entries);
    return wrap;
  }

  function mobilePanel(mobile, availability) {
    const wrap = section('قناة الاتصال والجهاز', 'حالة الجهاز لا تثبت سماع الصوت أو تنفيذ إجراء');
    if (!mobile) {
      wrap.append(element('p', 'ws-muted ws-small', 'قناة الاتصال غير مؤكدة؛ قد تكون بيانات الربط انتهت مدة الاحتفاظ بها.'));
      return wrap;
    }
    if (mobile.channel === 'cellular') {
      wrap.append(element('p', 'ws-small', 'بوابة ميزان الخلوية. مدة السجل تخص جلسة الخادم وقد تكون تقديرية عند انقطاعها؛ ليست مدة اتصال شركة الهاتف. التحويل البشري المباشر غير منفذ.'));
      if (mobile.device) {
        const device = mobile.device;
        wrap.append(element('p', 'ws-meta',
          'الجهاز: ' + device.id + ' · ' + (DEVICE_STATUS[device.status] || device.status) + ' · ' + (device.online ? 'متصل حديثًا' : 'غير متصل حديثًا') +
          ' · آخر نشاط ' + date(device.last_seen_at) +
          ' · جاهزية الصوت ' + (device.audio_ready === null ? 'غير معروفة' : device.audio_ready ? 'جاهز' : 'غير جاهز')));
      } else {
        wrap.append(element('p', 'ws-muted ws-small', 'حالة الجهاز غير متاحة.'));
      }
      if (mobile.server_outcome) {
        wrap.append(element('p', 'ws-meta',
          'نتيجة جلسة الخادم: ' + (mobile.server_outcome.end_reason || 'غير متاحة') +
          ' · طلب تدخل بشري: ' + (mobile.server_outcome.human_requested ? 'نعم' : 'غير مثبت') +
          ' · أخطاء النموذج: ' + (mobile.server_outcome.llm_errors ?? 'غير متاح')));
      }
      wrap.append(element('p', 'ws-small', 'أحداث مبلّغ عنها من الجهاز (وقت الاستلام على الخادم): ' + (mobile.events_status || 'غير متاح')));
      if (Array.isArray(mobile.events) && mobile.events.length) {
        const timeline = element('ol', 'ws-timeline');
        for (const event of mobile.events) {
          const row = document.createElement('li');
          row.dataset.tone = event.type === 'provider_error' || event.type === 'call_missed' ? 'warn' : 'info';
          row.append(element('strong', null, EVENT_TYPE_LABELS[event.type] || 'حدث تشغيلي'));
          row.append(element('small', null, date(event.created_at)));
          timeline.append(row);
        }
        wrap.append(timeline);
      } else {
        wrap.append(element('p', 'ws-muted ws-small', mobile.events === null ? 'مصدر أحداث الجهاز غير متاح.' : 'لا توجد أحداث مرتبطة في المصدر المتاح.'));
      }
    } else if (mobile.channel === 'conflict') {
      wrap.append(alertBox('تعارض في مصدر القناة؛ لا يمكن إثبات قناة الاتصال.', 'warn'));
    } else if (mobile.channel === 'browser') {
      wrap.append(element('p', 'ws-small', 'قناة المتصفح. النص المنقّح محفوظ، ولا يُحفظ صوت المتصل.'));
    } else {
      const reason = EVIDENCE_VALUES[availability?.mobile_gateway] || '';
      wrap.append(element('p', 'ws-small', 'قناة الاتصال غير مؤكدة؛ قد تكون بيانات الربط انتهت مدة الاحتفاظ بها. ' + reason));
    }
    return wrap;
  }

  function renderDetail(operation, detail, recordId) {
    const parts = [];
    const header = element('div', 'ws-between');
    const heading = element('div');
    heading.append(element('strong', null, CATEGORY_LABELS[operation.category] || operation.objective || 'سجل'));
    const meta = element('p', 'ws-meta');
    meta.append(element('span', null, 'الحالة المسجلة: ' + (INTERACTION_LABELS[detail.interaction_status] || String(detail.interaction_status ?? 'غير متاحة'))));
    const length = duration(detail.duration_seconds);
    meta.append(element('span', null, 'المدة: ' + (length || 'غير متاحة')));
    if (detail.duration_basis && DURATION_LABELS[detail.duration_basis]) meta.append(element('span', null, DURATION_LABELS[detail.duration_basis]));
    heading.append(meta);
    header.append(heading, badge(stateLabel(operation.state), STATE_TONES[operation.state] || 'neutral'));
    parts.push(header);

    const operations = Array.isArray(detail.operations) ? detail.operations : [];
    if (operations.length) {
      const wrap = section('العمليات ونتائجها', 'كل صف إثبات محفوظ منفصل');
      for (const item of operations) wrap.append(operationRow(item));
      parts.push(wrap);
    }

    parts.push(evidencePanel(detail.availability));

    const attempts = attemptsPanel(detail.owner_action_attempts);
    if (attempts) parts.push(attempts);

    if (state.kind === 'call') {
      const mobile = mobilePanel(detail.mobile_gateway, detail.availability);
      if (mobile) parts.push(mobile);
    }

    const timeline = timelinePanel(detail.milestones, detail.events);
    if (timeline) parts.push(timeline);

    if (state.kind === 'call') parts.push(conversationPanel(detail.conversation, detail.availability));

    const artifacts = artifactsPanel(detail, recordId);
    if (artifacts) parts.push(artifacts);

    const footer = element('p', 'ws-meta');
    footer.append(
      element('span', null, 'نطاق المنشأة: ' + String(detail.tenant_scope || 'غير متاح')),
      element('span', null, 'معرّف السجل: ' + String(recordId || detail.operation?.interaction_id || 'غير متاح'))
    );
    parts.push(footer);
    return parts;
  }

  /* ---------------------------------------------------------------------- */
  /* Controls                                                                */
  /* ---------------------------------------------------------------------- */
  const kinds = $('activity-kinds');
  function selectKind(kind) {
    if (!KINDS.includes(kind)) return;
    state.kind = kind;
    for (const item of kinds?.querySelectorAll('[data-activity-kind]') || []) {
      item.setAttribute('aria-pressed', String(item.dataset.activityKind === kind));
    }
  }
  kinds?.addEventListener('click', event => {
    const button = event.target.closest('[data-activity-kind]');
    if (!button || !KINDS.includes(button.dataset.activityKind)) return;
    selectKind(button.dataset.activityKind);
    load(true);
  });

  $('activity-search')?.addEventListener('submit', event => {
    event.preventDefault();
    const input = $('activity-query');
    state.query = input ? input.value.trim() : '';
    const prefixed = /^(call|message|task|request):(.+)$/.exec(state.query);
    if (prefixed) {
      selectKind(prefixed[1]);
      state.query = prefixed[2];
      if (input) input.value = state.query;
    }
    load(true);
  });

  $('activity-refresh')?.addEventListener('click', () => load(true));
  $('activity-more')?.addEventListener('click', () => load(false));

  window.MizanActivity = {
    load: () => {
      if (state.loading || state.hasLoaded) return;
      load(true);
    },
    reload: () => load(true)
  };
}());
