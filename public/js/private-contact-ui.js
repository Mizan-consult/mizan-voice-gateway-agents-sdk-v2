/* One privacy surface shared by independent and embedded calls. No storage or analytics. */
window.MizanPrivateContact = {
  mount({send,pause,resume,isActive,hasMicrophone}) {
    const dialog=document.getElementById('private-contact'),form=document.getElementById('private-contact-form'),feedback=document.getElementById('contact-feedback');
    const submit=document.getElementById('contact-submit'),cancel=document.getElementById('contact-cancel');
    const status=document.getElementById('privacy-call-status'),openButton=document.getElementById('open-contact');
    let id=null,phase='idle',retryTimer,attempts=0;
    function setPhase(value){
      phase=value;
      submit.disabled=cancel.disabled=value!=='editing';
      openButton.textContent=value==='cancelling'||value==='resuming'?'استئناف الصوت':'إدخال بيانات الطلب كتابة';
    }
    function clear(){form.reset();feedback.textContent='';if(dialog.open)dialog.close();}
    function sendPending(){
      clearTimeout(retryTimer);
      if(!id || !isActive() || (phase!=='cancelling'&&phase!=='resuming'))return false;
      attempts++;
      if(attempts<4)retryTimer=setTimeout(sendPending,2000);
      else status.textContent='الصوت لسه متوقف. اضغط استئناف الصوت للمحاولة تاني.';
      send({type:phase==='cancelling'?'contact_cancel':'contact_resume',requestId:id});
      return true;
    }
    function requestCancel(){
      if(!id||phase!=='editing')return;
      setPhase('cancelling');clear();attempts=0;
      status.textContent='الاستمارة اتقفلت. جاري استئناف الصوت…';
      sendPending();
    }
    cancel.addEventListener('click',requestCancel);
    dialog.addEventListener('cancel',event=>{event.preventDefault();requestCancel();});
    dialog.addEventListener('close',()=>{if(!dialog.open)requestCancel();});
    form.addEventListener('submit',event=>{
      event.preventDefault();if(!id||phase!=='editing'||!form.reportValidity())return;
      setPhase('saving');feedback.textContent='جاري حفظ البيانات بأمان...';
      const fields=Object.fromEntries(new FormData(form));
      send({type:'contact_submit',requestId:id,confirmed:form.elements.confirmed.checked,contact:{name:fields.name,phone:fields.phone,...(fields.email?{email:fields.email}:{})}});
    });
    return {
      get paused(){return phase!=='idle';},
      retry(){attempts=0;return sendPending();},
      handle(message){
        if(phase!=='idle'&&message.type==='status'&&message.status==='stt_unavailable'){
          status.textContent='تعذر استئناف الصوت. الميكروفون متوقف لحد ما يرجع الاتصال.';return true;
        }
        if(message.type==='contact_required'){
          if(id===message.requestId)return true;
          clearTimeout(retryTimer);id=message.requestId;setPhase('editing');pause();clear();
          status.textContent='الميكروفون متوقف مؤقتًا — ميزان مش هيسمعك وإنت بتملا الاستمارة.';
          const email=form.elements.email;email.required=Boolean(message.requiredFields?.includes('email'));email.closest('label').hidden=!message.fields?.includes('email');
          dialog.showModal();form.elements.name.focus();return true;
        }
        if(message.type==='contact_result'&&message.requestId===id){
          if(phase!=='saving'&&phase!=='cancelling')return true;
          if(message.ok){
            setPhase('resuming');clear();attempts=0;status.textContent='جاري استئناف الصوت…';sendPending();
          }else{
            setPhase('editing');feedback.textContent=message.message||'تعذر حفظ البيانات. راجعها ثم حاول مجددًا، أو ألغِ النموذج.';
          }
          return true;
        }
        if(message.type==='contact_resumed'&&message.requestId===id&&phase==='resuming'){
          clearTimeout(retryTimer);id=null;setPhase('idle');clear();
          const restored=isActive()&&resume();
          const microphone = hasMicrophone ? hasMicrophone() : true;
          status.textContent = !microphone
            ? 'تم حفظ البيانات. تقدر تكمل المحادثة بالكتابة.'
            : restored ? 'الميكروفون عاد لحالته السابقة. لا تنطق بياناتك الشخصية.' : 'الميكروفون ما زال متوقفًا. راجع حالة المكالمة.';
          return true;
        }
        return false;
      },
      end(){clearTimeout(retryTimer);id=null;setPhase('idle');clear();status.textContent='';}
    };
  }
};
