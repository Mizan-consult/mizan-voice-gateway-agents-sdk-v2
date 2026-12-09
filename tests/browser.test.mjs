import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {chromium,expect} from '@playwright/test';
import {SqliteD1,importTs} from './helpers/runtime.mjs';
const temporary=fs.mkdtempSync(path.join(os.tmpdir(),'mizan-browser-'));
const db=new SqliteD1(path.join(temporary,'app.sqlite'));
const {default:worker}=await importTs('src/index.ts');
const auth=await importTs('src/lib/auth.ts');
for(const file of ['schema.sql','migration-001.sql','migration-002.sql','migration-003.sql','migration-004.sql','migration-005.sql','migration-006.sql','migration-007.sql','migration-011.sql','migration-012.sql','migration-015.sql'])db.apply(file);
await db.prepare(`INSERT INTO tenants(id,slug,name,industry,max_concurrent_sessions) VALUES ('hq','mizan-hq','Mizan Consult','general',3)`).run();
await db.prepare(`INSERT INTO tenant_voice_config(tenant_slug,system_prompt) VALUES ('mizan-hq','legacy')`).run();
await db.prepare(`INSERT INTO tenants(id,slug,name,industry,theme_color) VALUES ('tenant-b','tenant-b','المنشأة التجريبية','general','#cc9000')`).run();
const reviewRule='راجع خطوات تأكيد الطلب بطريقة مصرية.';
await db.prepare(`INSERT INTO call_sessions(id,tenant_slug) VALUES ('review-call-fixture','mizan-hq')`).run();
await db.prepare(`INSERT INTO learning_observation_candidates
  (tenant_slug,evaluator_version,fingerprint,category,rule_ar,max_confidence,first_seen_at,last_seen_at)
  VALUES ('mizan-hq','post-call-v1',?,'confirmation',?,85,unixepoch(),unixepoch())`).bind('a'.repeat(64),reviewRule).run();
await db.prepare(`INSERT INTO learning_observation_events
  (tenant_slug,session_id,evaluator_version,signals_json,processed_at)
  VALUES ('mizan-hq','review-call-fixture','post-call-v1','[["confirmation",85]]',unixepoch())`).run();
const env={DB:db,SESSION_SECRET:'browser-test-session-secret-with-more-than-32-characters',CONTACT_ENC_KEY:Buffer.alloc(32,23).toString('base64'),TENANT_CONFIG:{get:async()=>null,put:async()=>{},delete:async()=>{}},VOICE_WS_BASE:'',ASSETS:{fetch:async request=>{
  const pathname=new URL(request.url).pathname;
  if(pathname==='/brand/mizan-mark.webp')return new Response(fs.readFileSync('public'+pathname),{headers:{'Content-Type':'image/webp'}});
  return new Response('Not found',{status:404});
}}};
const adminCookie=await auth.createSessionResponse({id:'admin',email:'admin@example.test',role:'super_admin',tenantSlug:'mizan-hq'},env);
await db.prepare(`INSERT INTO portal_users (id,tenant_slug,email,password_hash,role)
  VALUES ('admin','mizan-hq','admin@example.test','test-only','super_admin')`).run();
await db.prepare(`INSERT INTO voice_devices (id,tenant_slug,label,secret_hash)
  VALUES ('dv_00000000-0000-0000-0000-000000000001','mizan-hq','Browser fixture','test-only')`).run();
await db.prepare(`INSERT INTO voice_device_events (id,device_id,tenant_slug,event_id,type)
  VALUES ('00000000-0000-0000-0000-000000000002','dv_00000000-0000-0000-0000-000000000001','mizan-hq','browser-callback','handoff_requested')`).run();
const server=http.createServer(async(req,res)=>{
  try {
    const base='http://127.0.0.1:'+server.address().port;
    if(req.url==='/host'){res.setHeader('Content-Type','text/html');res.end('<!doctype html><html lang="ar"><body><h1>موقع المنشأة التجريبي</h1><script src="/embed/mizan-hq.js"></script></body></html>');return;}
    if(req.url==='/fixture-admin'){res.setHeader('Set-Cookie',adminCookie);res.writeHead(302,{Location:'/dashboard'});res.end();return;}
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const input=new Request(base+req.url,{method:req.method,headers:req.headers,...(['GET','HEAD'].includes(req.method)?{}:{body:Buffer.concat(chunks)})});
    const response=await worker.fetch(input,env,{waitUntil(){}});
    res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
  }catch{res.writeHead(500);res.end('Local fixture failed');}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base='http://127.0.0.1:'+server.address().port;env.VOICE_WS_BASE=base.replace('http','ws');
let browser;
try {
  browser=await chromium.launch({headless:true,executablePath:process.env.MIZAN_TEST_CHROMIUM || undefined,args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream']});
  const context=await browser.newContext({viewport:{width:1440,height:1000},permissions:['microphone']});
  const page=await context.newPage(),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base);await expect(page.getByRole('heading',{name:/كل مكالمة تقدر تبدأ منها خطوة واضحة/})).toBeVisible();
  await expect.poll(()=>page.locator('.brand-mark img').evaluate(img=>img.naturalWidth)).toBeGreaterThan(0);
  assert.equal((await page.request.get(base+'/unknown-page')).status(),404);
  const callLink=page.getByRole('link',{name:'جرّب مكالمة صوتية'});
  await expect(callLink).toHaveAttribute('href','/c/mizan-hq');
  assert.ok((await callLink.boundingBox()).height>=48);
  for(const label of ['Mizan Voice بداية','Mizan Voice نمو','Mizan Voice Private','Mizan Coding & AI Engineering'])await expect(page.getByRole('heading',{name:label,exact:true})).toBeVisible();
  const publicText=await page.locator('main').innerText();assert.ok(!/4,500|4500|12,500|12500|امتثال كامل/.test(publicText));
  await expect(page.getByRole('heading',{name:'خلّينا نفهم احتياجاتك'})).toBeVisible();
  await page.getByLabel('اسم التواصل',{exact:true}).fill('Browser Example');
  await page.getByLabel('البريد الإلكتروني',{exact:true}).fill('browser-example@example.test');
  await page.getByLabel('الخدمة المطلوبة').selectOption('voice-start');
  await page.getByLabel('وصف مختصر للاحتياج').fill('A synthetic browser test inquiry for an appointment assistant.');
  await page.getByRole('checkbox').check();
  await page.route('**/api/public/quote-requests',route=>route.fulfill({status:503,contentType:'application/json',body:'{"error":"Synthetic failure"}'}));
  await page.getByRole('button',{name:'أرسل طلب عرض السعر المجاني'}).click();
  await expect(page.locator('#quote-status')).toContainText('تعذر حفظ الطلب');
  await expect(page.getByLabel('اسم التواصل',{exact:true})).toHaveValue('Browser Example');
  await page.unroute('**/api/public/quote-requests');
  await page.getByRole('button',{name:'أرسل طلب عرض السعر المجاني'}).click();
  await expect(page.locator('#quote-status')).toContainText('وصل طلب عرض السعر المجاني');
  await expect(page.getByLabel('اسم التواصل',{exact:true})).toHaveValue('');
  assert.equal((await db.prepare(`SELECT COUNT(*) n FROM quote_requests`).first()).n,1);
  fs.mkdirSync('artifacts',{recursive:true});await page.screenshot({path:'artifacts/mizan-home-desktop.png',fullPage:true});
  for(const route of ['/about','/privacy','/terms']){await page.goto(base+route);await expect(page.locator('h1')).toBeVisible();await page.reload();await expect(page.locator('h1')).toBeVisible();}
  await page.setViewportSize({width:390,height:844});await page.goto(base);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await page.screenshot({path:'artifacts/mizan-home-mobile.png',fullPage:true});
  await page.goto(base+'/fixture-admin');
  // First-visit onboarding opens asynchronously; dismiss it through its UI.
  await page.locator('#mz-tour-close-btn').click();
  await page.getByText('طلبات عروض الأسعار',{exact:true}).click();
  await expect(page.locator('.ct > .page:visible')).toHaveCount(1);
  await expect(page.locator('#page-overview')).toHaveAttribute('hidden','');
  await expect(page.locator('[data-page=quotes]')).toHaveAttribute('aria-current','page');
  await page.locator('[data-page=tenants]').press('Enter');
  await expect(page.locator('.ct > .page:visible')).toHaveCount(1);
  await expect(page.locator('#page-quotes')).toBeHidden();
  await expect(page.locator('.tb')).toHaveCSS('background-color','rgb(255, 255, 255)');
  await page.locator('[data-page=quotes]').click();
  await expect(page.locator('#quote-requests-body')).toContainText('Browser Example');
  await page.locator('#quote-requests-body select').first().selectOption('contacting');
  await expect(page.locator('#quotes-status')).toContainText('تم تحديث الحالة');
  await page.getByRole('link',{name:'اقتراحات التعلّم',exact:true}).click();
  await page.getByLabel('المنشأة',{exact:true}).selectOption('mizan-hq');
  await expect(page.getByRole('heading',{name:reviewRule})).toBeVisible();
  await page.getByText('الأدلة وسجل القرارات',{exact:true}).click();
  await expect(page.getByRole('heading',{name:'آخر الأدلة'})).toBeVisible();
  await expect(page.locator('#learning-list')).toContainText('ثقة 85٪');
  await page.getByRole('button',{name:'اعتماد الاقتراح'}).click();
  await expect(page.locator('#learning-list')).toContainText('معتمد · نسخة المراجعة 1');
  await page.getByRole('button',{name:'الرجوع للمراجعة'}).click();
  await expect(page.locator('#learning-list')).toContainText('في انتظار المراجعة · نسخة المراجعة 2');
  await page.getByLabel('المنشأة',{exact:true}).selectOption('tenant-b');
  await expect(page.getByRole('status')).toContainText('لا توجد اقتراحات للمراجعة');
  await expect(page.locator('#learning-list')).not.toContainText(reviewRule);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await page.goto(base+'/client');
  await expect(page.locator('#setup-heading')).toBeVisible();
  await page.getByRole('button',{name:'القائمة',exact:true}).click();
  await page.locator('[data-page=voice-devices]').click();
  const reviewCallback = page.getByRole('button',{name:'تأكيد مراجعة الطلب',exact:true});
  await reviewCallback.click();
  await expect(page.locator('#device-events')).toContainText('تمّت المراجعة');
  await page.reload();
  await expect(page.locator('#device-events')).toContainText('تمّت المراجعة');
  await expect(page.locator('#device-events')).toContainText('تمّت المراجعة');
  await expect(reviewCallback).toHaveCount(0);
  console.log('PASS portal callback review persists after browser refresh');
  await page.getByRole('button',{name:'القائمة',exact:true}).click();
  await page.locator('[data-page=knowledge]').click();
  await expect(page.locator('.ct > .page:visible')).toHaveCount(1);
  await expect(page.locator('#page-overview')).toBeHidden();
  await page.getByRole('button',{name:'القائمة',exact:true}).click();
  await page.locator('[data-page=overview]').click();
  await expect(page.locator('#page-knowledge')).toBeHidden();
  await page.getByRole('button',{name:'القائمة',exact:true}).click();
  await page.getByRole('link',{name:'اقتراحات التعلّم',exact:true}).click();
  await expect(page.getByRole('heading',{name:reviewRule})).toBeVisible();
  await expect(page.getByLabel('المنشأة',{exact:true})).toBeHidden();
  await page.getByText('الأدلة وسجل القرارات',{exact:true}).click();
  await expect(page.locator('#learning-list')).toContainText('نسخة 2 · في انتظار المراجعة');
  console.log('PASS desktop/mobile identity, navigation, quote failure/retry/success and authorized admin review');

  // Synthetic browser socket: no microphone data or contacts are sent to real providers.
  await context.addInitScript(()=>{
    window.__voiceSockets=[];window.__micCalls=0;
    const getMedia=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia=options=>{
      window.__micCalls++;
      if(window.__holdMicrophone)return new Promise(resolve=>{window.__releaseMicrophone=()=>getMedia(options).then(resolve)});
      return getMedia(options);
    };
    class FakeSocket {
      static CONNECTING=0;static OPEN=1;static CLOSED=3;
      readyState=0;sent=[];frames=0;requestId='browser-contact-request';
      constructor(url){this.url=url;window.__voiceSockets.push(this);setTimeout(()=>{this.readyState=1;this.onopen?.({});},0);}
      emit(value){this.onmessage?.({data:JSON.stringify(value)});}
      send(value){if(typeof value!=='string'){this.frames++;return;}const msg=JSON.parse(value);this.sent.push(msg);
        if(msg.type==='contact_request')this.emit({type:'contact_required',requestId:this.requestId,fields:['name','phone','email']});
        if(msg.type==='contact_submit'||msg.type==='contact_cancel')this.emit({type:'contact_result',requestId:msg.requestId,ok:true});
        if(msg.type==='contact_resume'){
          if(this.dropNextResume){this.dropNextResume=false;return;}
          setTimeout(()=>this.emit({type:'contact_resumed',requestId:msg.requestId}),30);
        }
      }
      close(){this.readyState=3;this.onclose?.({});}
    }
    window.WebSocket=FakeSocket;
  });
  await page.goto(base+'/c/tenant-b');
  await expect(page.getByRole('heading',{name:'المنشأة التجريبية'})).toBeVisible();
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await expect(page.getByRole('button',{name:'ابدأ المكالمة'})).toBeInViewport();
  await page.screenshot({path:'artifacts/mizan-tenant-mobile.png',fullPage:true});
  await page.setViewportSize({width:320,height:568});
  await expect(page.getByRole('button',{name:'ابدأ المكالمة'})).toBeInViewport({ratio:1});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  const missingTenant=await page.goto(base+'/c/missing-fixture');
  assert.equal(missingTenant.status(),404);
  await expect(page.getByRole('heading',{name:'رابط المكالمة غير متاح'})).toBeVisible();
  await page.setViewportSize({width:390,height:844});
  await page.goto(base+'/c/mizan-hq');
  await page.getByRole('button',{name:'ابدأ المكالمة',exact:true}).click();
  assert.equal(await page.evaluate(()=>window.__micCalls),0);
  await expect(page.locator('#status')).toContainText('اقرأ تنبيه الخصوصية');
  await page.locator('#voice-privacy-ack').check();
  await page.evaluate(()=>{window.__holdMicrophone=true});
  const idleCallBounds=await page.locator('#callBtn').boundingBox();
  await page.locator('#callBtn').click();
  await expect(page.getByRole('button',{name:'إلغاء الاتصال'})).toBeVisible();
  assert.equal(await page.evaluate(()=>window.__micCalls),1);
  await page.getByRole('button',{name:'إلغاء الاتصال'}).click();
  await page.evaluate(()=>{window.__holdMicrophone=false;window.__releaseMicrophone()});
  await expect(page.getByRole('button',{name:'ابدأ المكالمة'})).toBeVisible();
  assert.equal(await page.evaluate(()=>window.__voiceSockets.length),0);
  await page.locator('#callBtn').click();
  await expect(page.locator('#callBtn')).toHaveClass(/active/);
  await expect(page.getByRole('button',{name:'إنهاء المكالمة'})).toBeVisible();
  await expect(page.getByRole('log')).toHaveCount(0);
  await page.evaluate(()=>window.__voiceSockets[0].emit({type:'status',status:'listening'}));
  await expect(page.locator('#call-phase')).toHaveText('ميزان بيسمع');
  await expect(page.locator('#privacy-notice')).not.toHaveAttribute('open','');
  await expect(page.locator('#call-phase')).toHaveCSS('color','rgb(255, 255, 255)');
  for (const [device,width,height] of [['android',390,844],['desktop',1440,900]]) {
    await page.setViewportSize({width,height});
    await expect(page.locator('#call-phase')).toBeInViewport();
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await page.screenshot({path:'artifacts/call-feedback-'+device+'.png'});
  }
  await page.setViewportSize({width:390,height:844});
  for (const [status, expected] of [['executing','بينفّذ'],['recorded','طلبك اتسجّل.'],['failed','تعذّر']]) {
    await page.evaluate(status=>window.__voiceSockets[0].emit({type:'action_feedback',status,detail:'private-fixture'}),status);
    await expect(page.locator(status==='executing'?'#call-phase':'#call-result')).toContainText(expected);
    await expect(page.locator('body')).not.toContainText('private-fixture');
  }
  const normalStatus=await page.locator('#status').evaluate(node=>getComputedStyle(node).clipPath);
  assert.notEqual(normalStatus,'none','routine call status is available to assistive technology only');
  await page.evaluate(()=>{
    window.__voiceSockets[0].emit({type:'transcript',speaker:'agent',text:'private-voice-fixture'});
    audioNode.port.onmessage({data:new Int16Array(1024).fill(2000).buffer});
  });
  await expect(page.locator('body')).not.toContainText('private-voice-fixture');
  await expect(page.locator('#wave')).not.toHaveClass(/idle/);
  assert.equal((await page.locator('#callBtn').boundingBox()).width,idleCallBounds.width);
  assert.equal((await page.locator('#callBtn').boundingBox()).height,idleCallBounds.height);
  await page.waitForTimeout(500);
  const initialFrames=await page.evaluate(()=>window.__voiceSockets[0].frames);
  assert.ok(initialFrames>0,'real AudioWorklet must be producing PCM frames before the form');
  // Decode and play a real one-second WAV; raw VAD must not cut the reply.
  async function emitAudio(){await page.evaluate(()=>{
    const n=16000,buffer=new ArrayBuffer(44+n*2),v=new DataView(buffer);
    function str(offset,text){for(let i=0;i<text.length;i++)v.setUint8(offset+i,text.charCodeAt(i));}
    str(0,'RIFF');v.setUint32(4,36+n*2,true);str(8,'WAVE');str(12,'fmt ');v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);v.setUint32(24,16000,true);v.setUint32(28,32000,true);v.setUint16(32,2,true);v.setUint16(34,16,true);str(36,'data');v.setUint32(40,n*2,true);
    for(let i=0;i<n;i++)v.setInt16(44+i*2,Math.sin(i*2*Math.PI*440/16000)*2000,true);
    window.__voiceSockets[0].onmessage({data:buffer});
  });}
  await page.evaluate(()=>window.__voiceSockets[0].emit({type:'status',status:'speaking'}));
  await page.evaluate(()=>window.__voiceSockets[0].emit({type:'status',status:'audio_first_chunk',
    ttsProvider:'google', turnToFirstAudioMs:1400,llmMs:600,googleFirstAudioMs:650,ttsToFirstAudioMs:650}));
  await emitAudio();await expect.poll(()=>page.evaluate(()=>playbackSources.size)).toBe(1);
  await page.locator('#audioDiagnostics summary').click();
  await expect(page.locator('#latencyMetric')).toBeVisible();
  await expect(page.locator('#latencyMetric')).toContainText('توليد النص 600');
  await expect(page.locator('#latencyMetric')).toContainText('أول صوت من Google 650');
  await expect(page.locator('#latencyMetric')).toContainText('تشغيل المتصفح');
  const duringPlayback=await page.evaluate(()=>window.__voiceSockets[0].frames);
  await page.evaluate(()=>window.__voiceSockets[0].emit({type:'control',command:'barge_in'}));
  await page.waitForTimeout(350);
  assert.equal(await page.evaluate(()=>playbackSources.size),1,'echo VAD cannot stop active audio');
  assert.equal(await page.evaluate(()=>window.__voiceSockets[0].frames),duringPlayback,'speaker echo must not enter STT');
  await expect.poll(()=>page.evaluate(()=>playbackSources.size)).toBe(0);
  assert.equal(await page.evaluate(()=>window.__voiceSockets[0].frames),duringPlayback,'streaming gaps keep STT gated');
  await page.evaluate(()=>window.__voiceSockets[0].emit({type:'status',status:'audio_sent'}));
  await expect.poll(()=>page.evaluate(()=>playbackBusy)).toBe(false);
  await expect.poll(()=>page.evaluate(count=>window.__voiceSockets[0].frames>count,duringPlayback)).toBe(true);
  await emitAudio();await expect.poll(()=>page.evaluate(()=>playbackSources.size)).toBe(1);
  await page.locator('#interruptBtn').click();assert.equal(await page.evaluate(()=>playbackSources.size),0);
  assert.ok(await page.evaluate(()=>window.__voiceSockets[0].sent.some(msg=>msg.type==='interrupt_audio')));
  await emitAudio();
  assert.equal(await page.evaluate(()=>playbackPending),0,'late packets from an interrupted reply must be discarded');
  await page.evaluate(()=>window.__voiceSockets[0].emit({type:'handoff',status:'human_required'}));
  assert.equal(await page.evaluate(()=>stream.getAudioTracks()[0].enabled),false);
  await page.evaluate(()=>window.__voiceSockets[0].emit({type:'handoff',status:'resumed'}));
  assert.equal(await page.evaluate(()=>stream.getAudioTracks()[0].enabled),true);
  console.log('PASS real WAV full playback despite echo VAD, microphone echo gating, natural completion and explicit interruption');
  await page.evaluate(()=>{
    const socket=window.__voiceSockets[0];
    const voices=[{lang:'en-US',localService:false},{lang:'en-GB',localService:true}];
    Object.defineProperty(window,'speechSynthesis',{value:{getVoices:()=>voices,speak:utterance=>{window.__localCue=utterance;},cancel(){}},configurable:true});
    window.SpeechSynthesisUtterance=class{constructor(text){this.text=text;}};
    socket.emit({type:'status',status:'speaking'});
    socket.emit({type:'status',status:'audio_unavailable',localCue:{text:"Sure, I'll speak English.",language:'en'}});
    socket.emit({type:'status',status:'listening'});
  });
  await expect(page.locator('#status')).toContainText("Sure, I'll speak English.");
  assert.equal(await page.locator('#status').evaluate(node=>getComputedStyle(node).clipPath),'none');
  assert.equal(await page.evaluate(()=>window.__localCue.voice.localService),true);
  assert.equal(await page.evaluate(()=>playbackBusy),true);
  await page.evaluate(()=>window.__localCue.onend());
  assert.equal(await page.evaluate(()=>playbackBusy),false);
  await page.evaluate(()=>{
    delete window.__localCue;
    window.__voiceSockets[0].emit({type:'status',status:'audio_unavailable'});
    window.__voiceSockets[0].emit({type:'status',status:'listening'});
  });
  await expect(page.locator('#status')).toContainText('المكالمة لسه مفتوحة');
  assert.equal(await page.evaluate(()=>window.__localCue),undefined);
  await expect(page.locator('#callBtn')).toHaveClass(/active/);
  console.log('PASS provider errors keep the call open and only fixed cues use the local browser voice');
  await page.locator('#open-contact').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.locator('#wave')).toHaveClass(/idle/);
  assert.equal(await page.evaluate(()=>stream.getAudioTracks()[0].enabled),false);
  assert.equal(await page.evaluate(()=>audioNode),null);
  await expect(page.getByRole('dialog')).toContainText('ميزان مش هيسمعك');
  const pausedCount=await page.evaluate(()=>window.__voiceSockets[0].frames);await page.waitForTimeout(350);
  assert.equal(await page.evaluate(()=>window.__voiceSockets[0].frames),pausedCount);
  await page.screenshot({path:'artifacts/mizan-private-contact.png',fullPage:true});
  await page.getByRole('dialog').getByLabel('الاسم',{exact:true}).fill('Browser Caller');
  await page.getByRole('dialog').getByLabel('رقم الموبايل المصري').fill('01098765432');
  await page.getByRole('dialog').getByRole('checkbox').check();
  await page.getByRole('button',{name:'حفظ واستكمال المكالمة'}).click();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.locator('#privacy-call-status')).toContainText('عاد');
  assert.equal(await page.evaluate(()=>stream.getAudioTracks()[0].enabled),true);
  await page.waitForTimeout(250);assert.ok(await page.evaluate(count=>window.__voiceSockets[0].frames>count,pausedCount));
  assert.equal(await page.evaluate(()=>document.querySelector('#private-contact-form [name=name]').value),'');
  await page.locator('#open-contact').click();
  await expect(page.getByRole('dialog')).toBeVisible();
  const beforeClosing=await page.evaluate(()=>{
    const socket=window.__voiceSockets[0];socket.dropNextResume=true;
    socket.emit({type:'status',status:'speaking'});
    document.getElementById('private-contact').close();
    return {frames:socket.frames,cancelCount:socket.sent.filter(msg=>msg.type==='contact_cancel').length};
  });
  await expect(page.getByRole('dialog')).not.toBeVisible();
  await expect(page.getByRole('button',{name:'استئناف الصوت'})).toBeVisible();
  await expect(page.locator('#privacy-call-status')).toContainText('عاد',{timeout:7000});
  await expect.poll(()=>page.evaluate(previous=>window.__voiceSockets[0].frames>previous,beforeClosing.frames)).toBe(true);
  assert.equal(await page.evaluate(()=>window.__voiceSockets[0].sent.filter(m=>m.type==='contact_cancel').length),beforeClosing.cancelCount+1);
  assert.equal(await page.evaluate(()=>window.__voiceSockets.length),1,'dismissal resumes the same call');
  await page.locator('#muteBtn').click();
  await page.locator('#open-contact').click();await page.getByRole('button',{name:'إلغاء واستكمال الاستفسارات'}).click();
  await expect(page.locator('#privacy-call-status')).toContainText('عاد');assert.equal(await page.evaluate(()=>stream.getAudioTracks()[0].enabled),false,'manual mute must survive form cancel');
  await page.locator('#open-contact').click();
  await page.evaluate(()=>window.__voiceSockets[0].emit({type:'status',status:'stt_unavailable'}));
  await expect(page.locator('#privacy-call-status')).toContainText('تعذر استئناف الصوت');
  assert.equal(await page.evaluate(()=>stream.getAudioTracks()[0].enabled),false);
  await page.getByRole('button',{name:'إلغاء واستكمال الاستفسارات'}).click();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  const endedSession=await page.evaluate(()=>new URL(window.__voiceSockets[0].url).searchParams.get('session_id'));
  await page.locator('#callBtn').click();
  await expect.poll(async()=> (await db.prepare('SELECT state FROM voice_admissions WHERE session_id=?').bind(endedSession).first())?.state).toBe('closed');
  await page.evaluate(()=>window.__voiceSockets[0].emit({type:'action_feedback',status:'executing'}));
  await expect(page.locator('#call-phase')).toBeEmpty();
  await page.goto(base+'/host');await page.getByRole('button',{name:'فتح نافذة المكالمة'}).click();
  await expect(page.locator('iframe')).toBeVisible();const frame=page.frameLocator('iframe');
  await expect(frame.locator('#voice-privacy-ack')).toBeVisible();
  await frame.locator('#voice-privacy-ack').check();await frame.locator('#callBtn').click();await expect(frame.locator('#callBtn')).toHaveClass(/active/);
  await frame.locator('#open-contact').click();await expect(frame.getByRole('dialog')).toBeVisible();
  const embeddedSession=await frame.locator('body').evaluate(()=>new URL(window.__voiceSockets[0].url).searchParams.get('session_id'));
  await page.getByRole('button',{name:'إغلاق المكالمة'}).click();await expect(page.locator('iframe')).toHaveCount(0);
  await expect.poll(async()=> (await db.prepare('SELECT state FROM voice_admissions WHERE session_id=?').bind(embeddedSession).first())?.state).toBe('closed');
  await page.getByRole('button',{name:'فتح نافذة المكالمة'}).click();await expect(page.frameLocator('iframe').locator('#private-contact')).not.toBeVisible();
  assert.deepEqual(errors,[]);
  console.log('PASS real microphone/worklet production, warning, pause/no-frame leakage, clean resume, cancel/mute preservation and embedded-call lifecycle');
} finally {
  if(browser)await browser.close();await new Promise(resolve=>server.close(resolve));fs.rmSync(temporary,{recursive:true,force:true});
}
