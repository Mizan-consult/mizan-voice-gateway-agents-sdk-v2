// ============================================================================
// Embeddable call widget
// ============================================================================
// The script a tenant pastes on its own website: a floating call button that
// opens the voice call in an iframe panel, so the visitor never leaves the
// tenant's page. The panel is drawn as a call card (identity, live timer,
// end-call control) around the existing /c/:slug/embed call page, which is
// where the real call UI lives.
//
// Customisation comes from data attributes on the script tag:
//   data-color="#1BA6B8"   accent (default: the tenant's theme color)
//   data-position="right"  launcher side (default: left)
//   data-label="..."      launcher text
//   data-title="..."      panel title (default: the tenant name)
//   data-subtitle="..."   panel subtitle
//   data-auto-open="1"    open the panel on load
//
// Everything user-controlled is embedded with JSON.stringify and rendered
// with textContent, never as HTML.

export interface WidgetOptions {
  slug: string;
  tenantName: string;
  accent: string;
  embedPageUrl: string;
  callUrl: string;
  allowedOrigins: string[];
}

export function widgetScript(options: WidgetOptions): string {
  // `<` is escaped so the script stays safe even if someone inlines it in HTML.
  const config = JSON.stringify({
    slug: options.slug,
    accent: options.accent,
    embedPageUrl: options.embedPageUrl,
    callUrl: options.callUrl,
    allowedOrigins: options.allowedOrigins,
    tenantName: options.tenantName,
  }).replace(/</g, "\\u003c");
  return `(function(){
  var d=document,s=d.currentScript||{};
  var cfg=${config};
  function attr(n,f){var v=null;try{v=s.getAttribute?s.getAttribute(n):null}catch(e){}return v||f}
  if(d.querySelector('[data-mizan-widget="'+cfg.slug+'"]'))return;
  var accent=attr('data-color',cfg.accent);
  if(!/^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20})$/.test(accent))accent=cfg.accent;
  var right=attr('data-position','left')==='right';
  var label=attr('data-label','مكالمة صوتية');
  var title=attr('data-title',cfg.tenantName);
  var subtitle=attr('data-subtitle','المساعد الصوتي');
  var side=right?'right':'left';
  var style=d.createElement('style');
  style.textContent='.mzw-btn{position:fixed;bottom:max(18px,env(safe-area-inset-bottom));'+side+':max(18px,env(safe-area-inset-left));z-index:2147483000;display:flex;align-items:center;gap:10px;min-height:52px;border:0;border-radius:999px;padding:10px 20px 10px 14px;color:#fff;font:700 15px/1.2 system-ui,Arial;cursor:pointer;box-shadow:0 10px 30px rgba(0,0,0,.28);direction:rtl;transition:transform .15s}'+
    '.mzw-btn:hover{transform:translateY(-2px)}'+
    '.mzw-dot{width:10px;height:10px;border-radius:50%;background:#fff;box-shadow:0 0 0 0 rgba(255,255,255,.7);animation:mzw-pulse 1.8s infinite}'+
    '@keyframes mzw-pulse{0%{box-shadow:0 0 0 0 rgba(255,255,255,.55)}70%{box-shadow:0 0 0 12px rgba(255,255,255,0)}100%{box-shadow:0 0 0 0 rgba(255,255,255,0)}}'+
    '.mzw-panel{position:fixed;bottom:calc(84px + env(safe-area-inset-bottom));'+side+':max(12px,env(safe-area-inset-left));width:min(400px,calc(100vw - 24px));height:min(640px,calc(100dvh - 110px));background:#fff;border-radius:20px;overflow:hidden;z-index:2147483001;box-shadow:0 24px 70px rgba(0,0,0,.35);display:flex;flex-direction:column;direction:rtl}'+
    '.mzw-head{display:flex;align-items:center;gap:10px;padding:14px 16px;color:#fff}'+
    '.mzw-av{width:40px;height:40px;border-radius:50%;background:rgba(255,255,255,.22);display:grid;place-items:center;font:800 18px system-ui}'+
    '.mzw-meta{flex:1;min-width:0}.mzw-title{font:800 15px system-ui;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.mzw-sub{font:12px system-ui;opacity:.85;display:flex;align-items:center;gap:6px}'+
    '.mzw-live{width:8px;height:8px;border-radius:50%;background:#7CFC9A;animation:mzw-blink 1.6s infinite}@keyframes mzw-blink{50%{opacity:.35}}'+
    '.mzw-time{font:700 13px ui-monospace,monospace;background:rgba(255,255,255,.16);padding:4px 8px;border-radius:8px}'+
    '.mzw-x{border:0;background:transparent;color:#fff;font-size:22px;cursor:pointer;line-height:1;padding:6px}'+
    '.mzw-body{flex:1;background:#f4f6f9;position:relative}.mzw-body iframe{width:100%;height:100%;border:0;display:block}'+
    '.mzw-foot{display:flex;align-items:center;justify-content:center;gap:12px;padding:12px;background:#fff;border-top:1px solid #e6edf2}'+
    '.mzw-end{display:flex;align-items:center;gap:8px;border:0;border-radius:999px;background:#dc2626;color:#fff;font:700 14px system-ui;padding:11px 22px;cursor:pointer}'+
    '.mzw-fallback{padding:24px;text-align:center;font:14px/1.7 system-ui;color:#334}.mzw-fallback a{color:#006875;font-weight:700}';
  d.head.appendChild(style);

  var btn=d.createElement('button');
  btn.type='button';btn.className='mzw-btn';btn.dataset.mizanWidget=cfg.slug;
  btn.setAttribute('aria-expanded','false');btn.setAttribute('aria-label','فتح نافذة المكالمة');
  btn.style.background=accent;
  var dot=d.createElement('span');dot.className='mzw-dot';
  var txt=d.createElement('span');txt.textContent=label;
  btn.append(dot,txt);

  var panel=d.createElement('section');
  panel.className='mzw-panel';panel.dir='rtl';panel.hidden=true;panel.setAttribute('aria-label','نافذة مكالمة');

  var head=d.createElement('div');
  head.className='mzw-head';head.style.background='linear-gradient(135deg,'+accent+',#006875)';
  var av=d.createElement('div');av.className='mzw-av';av.textContent=(title||'م').trim().charAt(0);
  var meta=d.createElement('div');meta.className='mzw-meta';
  var ttl=d.createElement('div');ttl.className='mzw-title';ttl.textContent=title;
  var sub=d.createElement('div');sub.className='mzw-sub';
  var live=d.createElement('span');live.className='mzw-live';
  var subText=d.createElement('span');subText.textContent=subtitle;
  sub.append(live,subText);meta.append(ttl,sub);
  var time=d.createElement('div');time.className='mzw-time';time.textContent='00:00';
  var x=d.createElement('button');x.type='button';x.className='mzw-x';x.setAttribute('aria-label','إغلاق المكالمة');x.textContent='×';
  head.append(av,meta,time,x);

  var body=d.createElement('div');body.className='mzw-body';
  var foot=d.createElement('div');foot.className='mzw-foot';
  var end=d.createElement('button');end.type='button';end.className='mzw-end';end.textContent='إنهاء المكالمة';
  foot.appendChild(end);
  panel.append(head,body,foot);
  d.body.append(btn,panel);

  var frame=null,timer=null,started=0;
  function tick(){var n=Math.floor((Date.now()-started)/1000);time.textContent=('0'+Math.floor(n/60)).slice(-2)+':'+('0'+(n%60)).slice(-2)}
  function open(){
    panel.hidden=false;btn.setAttribute('aria-expanded','true');
    if(cfg.allowedOrigins.indexOf(location.origin)<0){
      body.replaceChildren();
      var fb=d.createElement('div');fb.className='mzw-fallback';
      var p=d.createElement('p');p.textContent='هذا النطاق غير مهيأ لتضمين المكالمة.';
      var a=d.createElement('a');a.href=cfg.callUrl;a.target='_blank';a.rel='noopener';a.textContent='افتح صفحة الاتصال المستقلة';
      fb.append(p,a);body.appendChild(fb);
    } else if(!frame){
      frame=d.createElement('iframe');frame.src=cfg.embedPageUrl;frame.title='مكالمة المساعد الصوتي';
      frame.allow='microphone; autoplay';frame.referrerPolicy='no-referrer';
      body.appendChild(frame);started=Date.now();tick();timer=setInterval(tick,1000);
    }
    x.focus();
  }
  function close(){
    panel.hidden=true;btn.setAttribute('aria-expanded','false');
    if(frame){frame.src='about:blank';frame.remove();frame=null}
    clearInterval(timer);timer=null;time.textContent='00:00';
    btn.focus();
  }
  btn.onclick=function(){panel.hidden?open():close()};
  x.onclick=close;end.onclick=close;
  panel.addEventListener('keydown',function(e){if(e.key==='Escape')close()});
  if(attr('data-auto-open','')==='1')open();
})();`;
}
