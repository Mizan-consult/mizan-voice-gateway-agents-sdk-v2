'use strict';
const el=id=>document.getElementById(id);
const roles={orchestrator:'تنسيق المهام',spec:'المواصفات',quality:'مراجعة الجودة',build:'تحضير التغييرات البرمجية',test:'تحضير الاختبارات',release:'تحضير الإصدار',reception:'الاستقبال',growth:'النمو والمبيعات',content:'المحتوى',billing:'تقرير الاستخدام'};
const states={queued:'في الانتظار',running:'قيد التنفيذ',review:'محتاج مراجعة',approved:'تم الاعتماد',rejected:'مرفوض',failed:'تعذّر التنفيذ',blocked:'متوقفة لحين التهيئة',publishing:'جارٍ النشر',published:'تم النشر',check_delivery:'راجع التسليم في فيسبوك'};
const failureMessages={
 executor_unconfigured:'الموافقة محفوظة. المهمة محتاجة تهيئة منفّذ الدور قبل الاستئناف.',
 execution_failed:'المنفّذ رجّع خطأ أثناء تجهيز المهمة.',
 empty_result:'المنفّذ خلّص من غير مسودة قابلة للمراجعة.',
 execution_timeout:'انتهت مهلة التنفيذ. راجع نتيجة المهمة قبل أي محاولة جديدة.',
 delivery_unknown:'راجع المنشورات في فيسبوك للتأكد من التسليم قبل أي محاولة جديدة.'
};
let reportRoles=new Set();
let settings={},manuals=[],generation=0,loadedTenant='',unavailableRoles=new Set();
for(const [key,name] of Object.entries(roles))el('role').add(new Option(name,key));
async function api(url,body){
 const response=await fetch(url,body===undefined?{cache:'no-store'}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 const data=await response.json().catch(()=>({}));
 if(!response.ok)throw Error(response.status===401?'سجّل دخولك بحساب الإدارة':data.error||'تعذر تنفيذ الطلب');
 return data;
}
function endpoint(slug,action=''){return '/api/admin/tenants/'+encodeURIComponent(slug)+'/company'+(action?'/'+action:'');}
function render(tasks){
 el('page').textContent=settings.page_name?'الصفحة المتصلة: '+settings.page_name:'مفيش صفحة متصلة';
 el('disconnect').hidden=!settings.page_id;
 el('schedule').textContent=settings.scheduled?'إيقاف المهام الدورية':'تفعيل المهام الدورية بتوقيت القاهرة';
 el('jobs').replaceChildren();
 if(!tasks.length)el('jobs').textContent='لسه مفيش مهام لمساحة العمل دي.';
 for(const task of [...tasks.filter(task=>task.state==='review'),...tasks.filter(task=>task.state!=='review')]){
  const article=document.createElement('article'),title=document.createElement('h3'),brief=document.createElement('p'),result=document.createElement('pre');
  title.textContent=roles[task.role]+' · '+states[task.state];brief.textContent=task.brief;result.textContent=task.result||'';
  article.append(title,brief);
  if(task.result)article.append(result);
  if(task.failure_code && failureMessages[task.failure_code]){
   const detail=document.createElement('p');
   detail.textContent=failureMessages[task.failure_code];
   article.append(detail);
  }
  const add=(label,action)=>{const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=()=>mutate(action,{id:task.id,page_id:settings.page_id});article.append(b);};
  if(task.state==='review'){add('اعتماد النسخة','approve');add('رفض','reject');}
  if(task.state==='blocked'&&task.failure_code==='executor_unconfigured'&&!unavailableRoles.has(task.role))add('استئناف المهمة','resume');
  if(task.state==='approved'&&task.role==='content'&&settings.page_id)add('نشر على '+settings.page_name,'publish');
  el('jobs').append(article);
 }
}
async function load(){
 const slug=el('tenant').value,rev=++generation;
 el('inbox').replaceChildren();
 el('wa-box').replaceChildren();
 el('workspace').disabled=true;
 if(slug!==loadedTenant){
  loadedTenant=slug;settings={};manuals=[];
  for(const id of ['manualbody','token','pageid','brief'])el(id).value='';
  for(const id of ['manuals','jobs','page'])el(id).textContent='';
 }
 if(!slug){el('status').textContent='اختار مساحة عمل.';return;}
 el('status').textContent='جاري تحميل المهام…';
 try{
  const data=await api(endpoint(slug));
  if(rev!==generation)return;
  el('tick').hidden=!data.preview;
  for(const [id,label] of Object.entries(data.businessSkills||{})){
   if(!Object.hasOwn(roles,id)){
    roles[id]=label;
    el('role').add(new Option(label,id));
   }
  }
  reportRoles=new Set(data.reportRoles||[]);
  settings=data.settings||{};
  manuals=data.manuals||[];
  unavailableRoles=new Set(data.unavailableRoles||[]);
  for(const option of el('role').options){
   option.disabled=unavailableRoles.has(option.value);
   option.text=roles[option.value]+(option.disabled?' — محتاج تهيئة':'');
  }
  const firstAvailable=[...el('role').options].find(option=>!option.disabled);
  if(el('role').selectedOptions[0]?.disabled)el('role').value=firstAvailable?.value||'';
  updateBriefField();
  el('create-task').disabled=!firstAvailable;
  el('manuals').textContent=manuals.map(m=>m.name+' · v'+m.revision).join('، ')||'مفيش مراجع معتمدة لسه.';
  render(data.tasks);el('workspace').disabled=false;el('status').textContent='تم تحديث الحالة';
 }catch(e){if(rev===generation)el('status').textContent=e.message;}
}
async function mutate(action,body){
 if(el('workspace').disabled)return;
 const slug=el('tenant').value;
 el('workspace').disabled=true;el('tenant').disabled=true;el('status').textContent='جارٍ التنفيذ…';
 try{
  await api(endpoint(slug,action),body);
  if(action==='create')el('brief').value='';
  await load();
 }catch(e){
  await load();
  el('status').textContent=e.message;
 }
 finally{el('tenant').disabled=false;el('token').value='';}
}
el('tenant').onchange=load;el('refresh').onclick=load;
function updateBriefField(){
 const isReport=reportRoles.has(el('role').value);
 el('brief').parentElement.hidden=isReport;
 el('brief').required=!isReport;
}
el('role').onchange=updateBriefField;
el('create').onsubmit=e=>{
 e.preventDefault();
 const role=el('role').value;
 mutate('create',{role,brief:reportRoles.has(role)?roles[role]:el('brief').value});
};
el('connect').onsubmit=e=>{e.preventDefault();mutate('connect',{page_id:el('pageid').value,token:el('token').value});};
el('disconnect').onclick=()=>mutate('disconnect',{});
el('schedule').onclick=()=>mutate('schedule',{enabled:!settings.scheduled});
api('/api/admin/tenants').then(({tenants})=>{for(const t of tenants)el('tenant').add(new Option(t.name,t.slug));}).catch(e=>el('status').textContent=e.message);

el('manual').onsubmit=e=>{e.preventDefault();const name=el('manualname').value;mutate('manual',{name,body:el('manualbody').value,revision:manuals.find(m=>m.name===name)?.revision||0});};

el('tick').onclick=()=>mutate('tick',{});
function deliveryStatus(item,where){
 if(item.state==='accepted')return 'قبلت Meta الرد · '+item.deliveryId;
 if(item.state==='retry')return 'فشل الإرسال مؤقتًا · جرّب تاني';
 if(item.state==='failed')return 'رفض المزود الرد نهائيًا';
 if(item.state==='uncertain')return 'نتيجة الإرسال غير مؤكدة · راجع '+where;
 if(item.state==='open')return 'انتهت مهلة الرد';
 return 'راجع التسليم في '+where;
}

el('wa-read').onclick=async()=>{
 const slug=el('tenant').value, rev=generation, box=el('wa-box');
 try {
  const {messages,phoneId}=await api(endpoint(slug,'whatsapp'));
  if(rev!==generation)return;
  box.replaceChildren();
  if(!messages.length)box.textContent='مفيش رسائل نصية مستلمة للرقم.';
  for(const item of messages){
   const row=document.createElement('article'), title=document.createElement('h3'), message=document.createElement('p');
   title.textContent='محادثة '+item.sender+' · '+('واتساب · '+phoneId);
   message.textContent=item.text;
   row.append(title,message);
   if((item.state==='open'||item.state==='retry') && item.expires>Date.now()){
    const label=document.createElement('label'), draft=document.createElement('textarea'), send=document.createElement('button');
    label.textContent='راجع نص الرد الخاص'; draft.maxLength=2000; draft.value=item.reply||''; label.append(draft);
    send.type='button'; send.textContent=item.state==='retry'?'إعادة محاولة الإرسال':'اعتماد وإرسال رد خاص';
    send.onclick=async()=>{
     const text=draft.value.trim();
     if(!text || rev!==generation || !confirm('إرسال إلى '+item.sender+' من '+('واتساب · '+phoneId)+'؟\n'+text))return;
     await mutate('whatsreply',{phone_id:phoneId,mid:item.mid,text});
    };
    row.append(label,send);
   }else{
    const status=document.createElement('p');
    status.textContent=deliveryStatus(item,'واتساب');
    row.append(status);
   }
   box.append(row);
  }
 }catch(e){if(rev===generation)el('status').textContent=e.message;}
};

el('read-inbox').onclick=async()=>{
 const slug=el('tenant').value, rev=generation, box=el('inbox');
 try {
  const {messages}=await api(endpoint(slug,'inbox'));
  if(rev!==generation)return;
  box.replaceChildren();
  if(!messages.length)box.textContent='مفيش رسائل نصية مستلمة للصفحة.';
  for(const item of messages){
   const row=document.createElement('article'), title=document.createElement('h3'), message=document.createElement('p');
   title.textContent='محادثة '+item.sender+' · '+settings.page_name;
   message.textContent=item.text;
   row.append(title,message);
   if((item.state==='open'||item.state==='retry') && item.expires>Date.now()){
    const label=document.createElement('label'), draft=document.createElement('textarea'), send=document.createElement('button');
    label.textContent='راجع نص الرد الخاص'; draft.maxLength=2000; draft.value=item.reply||''; label.append(draft);
    send.type='button'; send.textContent=item.state==='retry'?'إعادة محاولة الإرسال':'اعتماد وإرسال رد خاص';
    send.onclick=async()=>{
     const text=draft.value.trim();
     if(!text || rev!==generation || !confirm('إرسال إلى '+item.sender+' من '+settings.page_name+'؟\n'+text))return;
     await mutate('reply',{page_id:settings.page_id,mid:item.mid,text});
    };
    row.append(label,send);
   }else{
    const status=document.createElement('p');
    status.textContent=deliveryStatus(item,'صندوق الصفحة');
    row.append(status);
   }
   box.append(row);
  }
 }catch(e){if(rev===generation)el('status').textContent=e.message;}
};
