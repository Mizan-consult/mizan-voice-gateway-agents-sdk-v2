(() => {
 const root=document.getElementById('zoho-integrations');
 if(!root)return;
 const services=[['crm','جهات الاتصال'],['desk','الدعم'],['bookings','الحجوزات'],['billing','الفواتير']];
 let generation=0;
 async function load(){
   const current=++generation;
   root.textContent='جاري تحميل حالة الخدمات...';
   const results=await Promise.allSettled(services.map(async ([service])=>{
     const res=await fetch('/api/client/integrations/zoho/'+service,{credentials:'same-origin',cache:'no-store'});
     if(!res.ok)throw Error('unavailable');
     return (await res.json()).integration;
   }));
   if(current!==generation)return;
   const card=document.createElement('section');card.className='card';
   const h=document.createElement('h3');h.textContent='حالة خدمات ميزان';card.append(h);
   const list=document.createElement('ul');
   results.forEach((r,i)=>{const li=document.createElement('li');li.textContent=services[i][1]+' — '+(r.status==='rejected'?'تعذر التحقق':r.value?.enabled?'مربوط؛ التنفيذ غير مثبت':'غير مربوط');list.append(li);});
   card.append(list);
   const p=document.createElement('p');p.textContent='إدارة الاتصال لدى فريق ميزان. تابع نتائج العمل المثبتة من سجل عمل ميزان.';card.append(p);
   const button=document.createElement('button');button.type='button';button.className='btn o';button.textContent='تحديث الحالة';button.addEventListener('click',load);card.append(button);
   const link=document.createElement('a');link.href='/api/client/glassbox/workspace';link.textContent='سجل عمل ميزان';card.append(link);
   root.replaceChildren(card);
 }
 window.MizanZoho={load};
})();
