(function () {
  'use strict';
  const root = document.getElementById('zoho-integrations');
  if (!root) return;
  // Static markup only. All provider/config/history values use DOM text/value.
  root.innerHTML = `
    <div class="card">
      <h3>ربط Zoho</h3>
      <div id="zoho-overview" role="status" aria-live="polite">جاري تحميل حالة الخدمات...</div>
      <p class="sub">اختار الخدمة وبيانات حساب منشأتك. الحفظ يجهّز الربط؛ فحص OAuth يتأكد من تجديد الصلاحية فقط. تقدر تفعّل تصدير بيانات التواصل المؤكدة إلى CRM تلقائيًا بعد انتهاء المكالمة.</p>
      <form id="zoho-config-form" autocomplete="off">
        <div class="fld"><label class="l" for="zoho-service">الخدمة</label><select id="zoho-service"><option value="crm">Zoho CRM</option><option value="desk">Zoho Desk</option><option value="bookings">Zoho Bookings</option><option value="billing">Zoho Billing</option></select></div>
        <div class="fld"><label class="l" for="zoho-region">منطقة حساب Zoho</label><select id="zoho-region"><option value="us">US</option><option value="eu">EU</option><option value="in">IN</option><option value="au">AU</option><option value="jp">JP</option><option value="ca">CA</option></select></div>
        <div data-zoho-service="crm">
          <div class="fld"><label class="l" for="zoho-module">نوع السجلات</label><select id="zoho-module"><option>Leads</option><option>Contacts</option></select></div>
          <div class="fld"><label class="l" for="zoho-external-field">اسم API لحقل الربط الفريد في CRM</label><input id="zoho-external-field" dir="ltr" maxlength="80" placeholder="Mizan_Reference"><p class="sub">أنشئ حقل External ID فريدًا في Zoho بنفس الاسم لمنع السجلات المكررة.</p></div>
          <p><label><input id="zoho-auto-sync" type="checkbox"> صدّر بيانات التواصل المؤكدة إلى CRM تلقائيًا بعد انتهاء المكالمة.</label></p>
        </div>
        <div data-zoho-service="desk">
          <div class="fld"><label class="l" for="zoho-org">رقم المؤسسة في Desk</label><input id="zoho-org" dir="ltr" inputmode="numeric"></div>
          <div class="fld"><label class="l" for="zoho-department">رقم قسم الدعم</label><input id="zoho-department" dir="ltr" inputmode="numeric"></div>
        </div>
        <div data-zoho-service="bookings">
          <div class="fld"><label class="l" for="zoho-booking-service">رقم خدمة الحجز</label><input id="zoho-booking-service" dir="ltr" inputmode="numeric"></div>
          <div class="fld"><label class="l" for="zoho-staff">رقم الموظف المسؤول عن المواعيد</label><input id="zoho-staff" dir="ltr" inputmode="numeric"></div>
          <p class="sub">حفظ Bookings يختاره كتقويم المنشأة بدل تكامل التقويم الحالي، وفصل الربط يرجّع التقويم السابق لو ما غيرتوش يدويًا. المواعيد تُنشأ من مسار الحجز في المكالمة بعد تأكيد بيانات الطلب.</p>
        </div>
        <div data-zoho-service="billing"><div class="fld"><label class="l" for="zoho-billing-org">رقم المؤسسة في Zoho Billing</label><input id="zoho-billing-org" dir="ltr" inputmode="numeric"></div><p class="sub">الربط لا يفعّل إصدار فواتير تلقائيًا؛ الإجراءات المالية تحتاج مراجعة وصلاحيات.</p></div>
        <details><summary>بيانات OAuth — أول ربط أو استبدال الصلاحيات</summary>
          <p class="sub">أول ربط يحتاج Client ID وClient Secret وRefresh Token من حساب Zoho المصرح به. لو مش متاحين، سيب التكامل غير مربوط؛ ميزان يحتفظ بالطلبات محليًا. سيب الحقول الثلاثة فاضية فقط للاحتفاظ ببيانات محفوظة سابقًا. البيانات السرية لا تظهر بعد الحفظ.</p>
          <div class="fld"><label class="l" for="zoho-client-id">Client ID</label><input id="zoho-client-id" type="password" autocomplete="new-password" dir="ltr" maxlength="4096"></div>
          <div class="fld"><label class="l" for="zoho-client-secret">Client Secret</label><input id="zoho-client-secret" type="password" autocomplete="new-password" dir="ltr" maxlength="4096"></div>
          <div class="fld"><label class="l" for="zoho-refresh-token">Refresh Token</label><input id="zoho-refresh-token" type="password" autocomplete="new-password" dir="ltr" maxlength="4096"></div>
        </details>
        <p><label><input id="zoho-share" type="checkbox" required> أوافق على استخدام هذا الحساب لاستكمال طلبات العملاء ومشاركة بيانات التواصل المؤكدة معه.</label></p>
        <button class="btn" type="button" id="zoho-connect-crm" hidden>ربط Zoho CRM</button>
        <button class="btn" type="submit">حفظ الربط</button>
        <button class="btn o" type="button" id="zoho-verify">فحص OAuth</button>
        <button class="btn o" type="button" id="zoho-disconnect">فصل الربط</button>
      </form>
      <p id="zoho-status" role="status" aria-live="polite"></p>
    </div>
    <div class="card" style="margin-top:20px">
      <h3>تصدير طلب أو مراجعة نتيجة</h3>
      <p class="sub">من رقم المكالمة، نرسل بيانات نموذج التواصل وملخص الطلب للخدمة المختارة. لا نرسل تسجيلًا أو نص الحوار. سياسات Zoho المفعلة بحسابك قد تعمل عند إنشاء السجل.</p>
      <div class="fld"><label class="l" for="zoho-session">رقم المكالمة</label><input id="zoho-session" dir="ltr" maxlength="128"></div>
      <p><label><input id="zoho-export-confirm" type="checkbox"> أؤكد تصدير بيانات هذا الطلب للخدمة المختارة.</label></p>
      <button class="btn" type="button" id="zoho-export">تصدير إلى CRM أو Desk</button>
      <details><summary>مراجعة تصدير معلّق</summary><p class="sub">لو النتيجة معلّقة، راجع Zoho أولًا. أدخل رقم السجل الموجود للتحقق منه وربطه بالمكالمة دون إنشاء نسخة جديدة.</p><div class="fld"><label class="l" for="zoho-external-id">رقم السجل أو التذكرة في Zoho</label><input id="zoho-external-id" dir="ltr" inputmode="numeric"></div><button type="button" class="btn o" id="zoho-reconcile">تحقق من السجل</button></details>
      <p id="zoho-export-status" role="status" aria-live="polite"></p>
      <button type="button" class="btn o" id="zoho-history-refresh">تحديث سجل التصدير</button>
      <div id="zoho-history"></div>
    </div>
    <div class="card" style="margin-top:20px"><h3>المواعيد المتاحة في Zoho Bookings</h3><div class="fld"><label class="l" for="zoho-date">التاريخ</label><input id="zoho-date" type="date"></div><button type="button" class="btn o" id="zoho-availability">اعرض المواعيد</button><p id="zoho-slots" role="status"></p></div>`;
  const $ = id => document.getElementById('zoho-' + id);
  const secrets = ['client-id','client-secret','refresh-token'];
  let busy = false, generation = 0, hasConnection = false;
  function clearSecrets() { secrets.forEach(id => $(id).value = ''); }
  const messages = {zoho_not_connected:'الخدمة مش مربوطة.',zoho_auth_rejected:'Zoho رفض صلاحية الاتصال. راجع الربط.',zoho_token_rejected:'تعذر تجديد الصلاحية. راجع بيانات OAuth.',zoho_rate_limited:'وصلت لحد طلبات Zoho. حاول لاحقًا.',zoho_export_connection_changed:'الربط اتغير بعد التصدير. راجع السجل في حساب Zoho السابق.',zoho_remote_record_scope_mismatch:'السجل مش مطابق لمرجع المكالمة.',zoho_unavailable_check_configuration_and_migration:'تعذر فتح التكامل. راجع تهيئة الخدمة وترقية قاعدة البيانات.'};
  async function api(path, method = 'GET', body) {
    const response = await fetch('/api/client/' + path, {method,credentials:'same-origin',cache:'no-store',headers:{'Content-Type':'application/json'},...(method === 'GET' ? {} : {body:JSON.stringify(body ?? {})})});
    const data = await response.json();
    if (!response.ok) throw new Error(messages[data.error] || 'العملية ما اكتملتش. راجع الإعدادات والصلاحيات وحاول تاني.');
    return data;
  }
  async function action(target, run) {
    if (busy) return;
    busy = true;
    root.querySelectorAll('button,select,input').forEach(el => el.disabled = true);
    target.textContent = 'جاري التنفيذ...';
    try { await run(); } catch (error) { target.textContent = error.message; }
    finally {busy = false;root.querySelectorAll('button,select,input').forEach(el => el.disabled = false);}
  }
  async function overview() {
    const container=$('overview');
    const services=[['crm','Zoho CRM'],['desk','Zoho Desk'],['bookings','Zoho Bookings'],['billing','Zoho Billing']];
    const results=await Promise.allSettled(services.map(([service])=>api('integrations/zoho/'+service)));
    container.replaceChildren();
    const list=document.createElement('ul');
    results.forEach((result,index)=>{
      const [service,label]=services[index], item=document.createElement('li');
      const c=result.status==='fulfilled'?result.value.integration:null;
      let status=result.status==='rejected'?'تعذر التحقق':c?.enabled?'مربوط — التنفيذ غير متحقق':'غير مربوط';
      if(service==='crm' && c?.enabled) status+=' · المزامنة التلقائية '+(c.config?.auto_sync_contacts===true?'مفعلة':'متوقفة');
      item.textContent=label+' — '+status;
      list.append(item);
    });
    container.append(list);
  }
  async function load() {
    const product = $('service').value, current = ++generation;
    hasConnection = false;
    $('connect-crm').hidden = true;
    clearSecrets();$('share').checked = false;$('auto-sync').checked = false;
    $('export-confirm').checked = false;$('export-status').textContent = '';
    root.querySelectorAll('[data-zoho-service]').forEach(el => el.hidden = el.dataset.zohoService !== product);
    // Clear previous service values before any asynchronous request completes.
    for (const id of ['external-field','org','department','booking-service','staff','billing-org']) $(id).value = '';
    $('region').value = 'us';$('module').value = 'Leads';$('status').textContent = 'جاري تحميل الربط...';
    try {
      const data = await api('integrations/zoho/' + product);
      if (current !== generation) return;
      const c = data.integration, cfg = c?.config || {};
      hasConnection = c?.enabled === true;
      $('auto-sync').checked = cfg.auto_sync_contacts === true;
      $('region').value = c?.region || 'us';$('module').value = cfg.module || 'Leads';
      for (const [id,key] of [['external-field','external_id_field'],['org','org_id'],['department','department_id'],['booking-service','service_id'],['staff','staff_id']]) $(id).value = cfg[key] || '';
      $('billing-org').value=product==='billing'?(cfg.org_id || ''):'';
      const connectedStatus = product === 'crm'
        ? 'بيانات الربط محفوظة. Zoho CRM مربوط. استخدم فحص OAuth للتأكد من الصلاحية.'
        : 'بيانات الربط محفوظة. استخدم فحص OAuth للتأكد من الصلاحية.';
      $('status').textContent = c?.enabled ? connectedStatus : 'الخدمة غير مفعلة.';
      if (product === 'crm' && !hasConnection) {
        const oauth = await api('integrations/zoho/crm/oauth/status').catch(() => null);
        if (current === generation) $('connect-crm').hidden = oauth?.available !== true;
      }
    } catch(error) { if (current === generation) $('status').textContent = error.message; }
    await Promise.allSettled([history(),overview()]);
  }
  async function history() {
    try {
      const data = await api('integrations/zoho/exports'), container = $('history');container.replaceChildren();
      for (const item of data.results || []) {
        const p = document.createElement('p');
        p.textContent = `${item.service} · ${item.session_id} · ${item.status === 'confirmed' ? 'مؤكد' : 'معلّق للمراجعة'}${item.external_id ? ' · ' + item.external_id : ''}`;
        container.append(p);
      }
      if (!container.childNodes.length) container.textContent = 'مفيش عمليات تصدير مسجلة.';
    } catch { $('history').textContent = 'تعذر تحميل سجل التصدير.'; }
  }
  $('service').addEventListener('change', load);
  $('session').addEventListener('input',()=>{$('export-confirm').checked=false;$('export-status').textContent='';});
  $('config-form').addEventListener('submit', event => {event.preventDefault();action($('status'),async()=>{
    if (!$('share').checked) throw new Error('أكد موافقتك على مشاركة بيانات الطلبات.');
    if ((!hasConnection || secrets.some(id => $(id).value.trim())) && !secrets.every(id => $(id).value.trim().length >= 8)) throw new Error('أول ربط أو تغيير الصلاحيات يحتاج البيانات الثلاثة كاملة. طلبات ميزان المحلية لا تحتاج Zoho.');
    const product = $('service').value;
    const config = product === 'crm' ? {module:$('module').value,external_id_field:$('external-field').value.trim(),auto_sync_contacts:$('auto-sync').checked} : product === 'desk' ? {org_id:$('org').value.trim(),department_id:$('department').value.trim()} : product === 'bookings' ? {service_id:$('booking-service').value.trim(),staff_id:$('staff').value.trim()} : {org_id:$('billing-org').value.trim()};
    const body = {region:$('region').value,config,share_contact:true};
    if (secrets.some(id => $(id).value)) body.credentials = {client_id:$('client-id').value.trim(),client_secret:$('client-secret').value.trim(),refresh_token:$('refresh-token').value.trim()};
    try {await api('integrations/zoho/' + product,'PUT',body);hasConnection=true;$('status').textContent = 'تم حفظ الربط. الخطوة الجاية فحص OAuth واختبار العملية.';await overview();} finally {clearSecrets();}
  });});
  $('verify').addEventListener('click',()=>action($('status'),async()=>{await api('integrations/zoho/'+$('service').value+'/verify','POST');$('status').textContent='تجديد صلاحية OAuth نجح. إعدادات المنتج وصلاحيات تنفيذ الطلبات محتاجة اختبار منفصل.';}));
  $('disconnect').addEventListener('click',()=>{if(window.confirm('تفصل الربط المحلي؟ العمليات السابقة هتفضل محفوظة، وسجلات Zoho مش هتتمسح.'))action($('status'),async()=>{await api('integrations/zoho/'+$('service').value,'DELETE');clearSecrets();hasConnection=false;$('share').checked=false;$('auto-sync').checked=false;await overview();$('status').textContent='تم فصل الربط المحلي. تقدر تلغي التفويض بالكامل من حساب Zoho.';});});
  async function exportOrReconcile(reconcile) {
    const product=$('service').value, session=$('session').value.trim();
    if (!['crm','desk'].includes(product) || !/^[\w-]{1,128}$/.test(session))throw new Error('اختار CRM أو Desk واكتب رقم مكالمة صحيح.');
    if (!$('export-confirm').checked)throw new Error('أكد تصدير بيانات الطلب أولًا.');
    const data=await api(`sessions/${encodeURIComponent(session)}/zoho/${product}${reconcile?'/reconcile':''}`,'POST',{confirm:true,...(reconcile?{external_id:$('external-id').value.trim()}:{})});
    $('export-status').textContent=data.status==='confirmed'?'التصدير مؤكد. رقم السجل: '+data.external_id:'النتيجة معلّقة للمراجعة. راجع Zoho قبل أي محاولة جديدة.';
    await history();
  }
  $('connect-crm').addEventListener('click',()=>action($('status'),async()=>{
    if (!$('share').checked) throw new Error('أكد مشاركة بيانات التواصل مع Zoho أولًا.');
    const data = await api('integrations/zoho/crm/oauth/start','POST',{share_contact:true});
    const target = new URL(data.authorization_url);
    if (target.origin !== 'https://accounts.zoho.com' || target.pathname !== '/oauth/v2/auth')
      throw new Error('رابط تفويض Zoho غير صالح.');
    location.assign(target.href);
  }));
  $('export').addEventListener('click',()=>action($('export-status'),()=>exportOrReconcile(false)));
  $('reconcile').addEventListener('click',()=>action($('export-status'),()=>exportOrReconcile(true)));
  $('history-refresh').addEventListener('click',history);
  $('availability').addEventListener('click',()=>action($('slots'),async()=>{const data=await api('integrations/zoho/bookings/availability?date='+encodeURIComponent($('date').value));$('slots').textContent=`المنطقة الزمنية: ${data.time_zone} · ${data.slots.length?data.slots.join('، '):'مفيش مواعيد متاحة'}`;}));
  window.MizanZoho = {load};
}());
