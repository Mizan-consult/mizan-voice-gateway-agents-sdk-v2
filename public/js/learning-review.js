'use strict';

const tenant = document.getElementById('learning-tenant');
const status = document.getElementById('learning-status');
const list = document.getElementById('learning-list');
const refresh = document.getElementById('learning-refresh');
const admin = new URLSearchParams(location.search).get('mode') === 'admin';
const dateFormat = new Intl.DateTimeFormat('ar-EG', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Cairo'
});
const states = {pending:'في انتظار المراجعة', approved:'معتمد', rejected:'مرفوض'};
const reasons = {
  dialect:'رصد التقييم فرصة لتحسين اللهجة المصرية.',
  flow:'رصد التقييم فرصة لتحسين تسلسل المحادثة.',
  phrasing:'رصد التقييم فرصة لتحسين وضوح الصياغة.',
  ordering:'رصد التقييم فرصة لتحسين ترتيب جمع البيانات.',
  pacing:'رصد التقييم فرصة لتحسين إيقاع المحادثة.',
  recovery:'رصد التقييم فرصة لتوضيح الطلب عند الالتباس.',
  confirmation:'رصد التقييم فرصة لتحسين تأكيد تفاصيل الطلب.',
  intent_detection:'رصد التقييم فرصة لفهم طلب المتصل بدقة أكبر.',
};
let generation = 0;

function endpoint() {
  if (!admin) return '/api/client/learning';
  return tenant.value ? '/api/admin/tenants/' + encodeURIComponent(tenant.value) + '/learning' : '';
}

async function request(url, payload) {
  const response = await fetch(url, payload ? {
    method:'PATCH',
    credentials:'same-origin',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify(payload),
  } : {credentials:'same-origin',cache:'no-store'});
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) throw Error('سجّل دخولك من لوحة التحكم، وبعدين حدّث الصفحة.');
    if (response.status === 403) throw Error('الحساب ده ما عندوش صلاحية لمراجعة اقتراحات مساحة العمل.');
    throw Error(data.error === 'Internal server error' || !data.error ? 'تعذر تحميل بيانات المراجعة.' : data.error);
  }
  return data;
}

function element(tag, value = '') {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

function eventDate(seconds) {
  return dateFormat.format(new Date(seconds * 1000));
}

function appendList(container, title, items, empty) {
  container.append(element('h3',title));
  if (!items.length) {
    container.append(element('p',empty));
    return;
  }
  const entries = element('ul');
  for (const item of items) entries.append(element('li',item));
  container.append(entries);
}

function render(candidate, base) {
  const item = element('article');
  item.className = 'card';
  item.append(
    element('h2',candidate.rule_ar),
    element('p',reasons[candidate.category] || 'اقتراح مستخرج من تقييم نهاية المكالمة.'),
    element('p',states[candidate.state] + ' · نسخة المراجعة ' + candidate.revision +
      ' · ' + candidate.evidence_count + ' مكالمة داعمة')
  );
  const route = base + '/' + encodeURIComponent(candidate.evaluator_version) + '/' + candidate.fingerprint;
  const details = element('details');
  const detailBody = element('div');
  details.append(element('summary','الأدلة وسجل القرارات'),detailBody);
  let loaded = false;
  details.addEventListener('toggle',async () => {
    if (!details.open || loaded) return;
    loaded = true;
    detailBody.textContent = 'جاري تحميل الأدلة…';
    try {
      const {evidence,history} = await request(route);
      detailBody.replaceChildren();
      appendList(detailBody,'آخر الأدلة',evidence.map(row =>
        'مكالمة ' + row.session_id.slice(-8) + ' · ' + eventDate(row.created_at) + ' · ثقة ' + row.confidence + '٪'
      ),'لا توجد أدلة متاحة للعرض.');
      appendList(detailBody,'سجل القرارات',history.map(row =>
        'نسخة ' + row.revision + ' · ' + states[row.state] + ' · ' +
        (row.reviewer_role === 'super_admin' ? 'إدارة المنصة' : 'مدير مساحة العمل') + ' · ' + eventDate(row.reviewed_at)
      ),'لسه مفيش قرار على الاقتراح ده.');
    } catch (error) {
      loaded = false;
      detailBody.textContent = error.message;
    }
  });
  item.append(details);

  const actions = element('div');
  actions.className = 'learning-actions';
  const addAction = (label, decision) => {
    const button = element('button',label);
    button.type = 'button';
    button.className = 'btn';
    button.onclick = async () => {
      tenant.disabled = true;
      refresh.disabled = true;
      list.inert = true;
      status.textContent = 'جاري حفظ القرار…';
      try {
        await request(route,{decision,expectedRevision:candidate.revision});
        await load('تم تسجيل القرار.');
      } catch (error) {
        await load(error.message);
      } finally {
        tenant.disabled = false;
        refresh.disabled = false;
        list.inert = false;
        status.focus();
      }
    };
    actions.append(button);
  };
  if (candidate.state === 'pending') {
    addAction('اعتماد الاقتراح','approve');
    addAction('رفض الاقتراح','reject');
  } else {
    addAction('الرجوع للمراجعة','rollback');
  }
  item.append(actions);
  return item;
}

async function load(message = '') {
  const current = ++generation;
  const base = endpoint();
  list.replaceChildren();
  if (!base) {
    status.textContent = 'اختار مساحة العمل اللي هتراجع اقتراحاتها.';
    return;
  }

  status.textContent = 'جاري تحميل الاقتراحات…';
  try {
    const {candidates} = await request(base);
    if (current !== generation) return;
    list.replaceChildren(...candidates.map(candidate => render(candidate,base)));
    status.textContent = message || (candidates.length ? '' : 'لا توجد اقتراحات للمراجعة.');
  } catch (error) {
    if (current === generation) status.textContent = message || error.message;
  }
}

refresh.onclick = () => load();
tenant.onchange = () => load();
if (admin) {
  const back = document.getElementById('learning-back');
  back.href = '/dashboard';
  tenant.hidden = false;
  document.getElementById('learning-tenant-label').hidden = false;
  request('/api/admin/tenants').then(({tenants}) => {
    for (const row of tenants) tenant.add(new Option(row.name,row.slug));
    return load();
  }).catch(error => {status.textContent = error.message;});
} else {
  load();
}
