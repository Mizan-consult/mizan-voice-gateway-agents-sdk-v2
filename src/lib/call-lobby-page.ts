import type { TenantConfig } from './tenant';

function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]!));
}

export function renderCallLobbyPage(tenant: TenantConfig, callUrl: string): string {
  const name = esc(tenant.name);
  const title = esc(`اتصل بـ ${tenant.name} — ميزان`);
  const description = esc(`تحدّث صوتيًا مع ${tenant.name} من المتصفح دون تطبيق. اسأل عن الخدمات أو اطلب حجزًا، واعرف بوضوح ما تم تأكيده وما يحتاج مراجعة.`);
  const slug = esc(tenant.slug);
  const url = esc(callUrl);
  const canonical = esc(`/call/${tenant.slug}`);

  return `<!doctype html>
<html lang="ar" dir="rtl" data-theme="light">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title id="pageTitle">${title}</title>
  <meta name="description" content="${description}">
  <meta name="theme-color" content="#143d30">
  <link rel="canonical" href="${canonical}">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:type" content="website">
  <meta property="og:locale" content="ar_EG">
  <meta property="og:url" content="${url}">
  <link rel="icon" href="/brand/mizan-mark.webp" type="image/webp">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Arabic:wght@400;500;600;700&family=Manrope:wght@600;700;800&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/css/call-lobby.css">
</head>
<body data-tenant-slug="${slug}" data-tenant-name="${name}">
  <a class="skip-link" href="#main" data-en="Skip to main content">تخطَّ إلى المحتوى الرئيسي</a>

  <header class="site-header">
    <div class="header-inner">
      <a class="brand-link" href="/">
        <span class="brand-mark" aria-hidden="true">
          <img src="/brand/mizan-mark.webp" alt="" width="28" height="23">
        </span>
        <span>
          <span class="brand-name" data-en="Mizan">ميزان</span>
          <span class="brand-sub" data-en="Customer voice line">خط صوتي للعملاء</span>
        </span>
      </a>
      <div class="header-actions">
        <a class="btn btn-sm hide-xs" href="/" data-en="Back to site">العودة للموقع</a>
        <button class="btn btn-sm" id="langToggle" type="button" aria-label="Switch language">EN</button>
        <button class="icon-btn" id="themeToggle" type="button" aria-label="تبديل المظهر" data-en-aria="Toggle theme">
          <svg id="themeIcon" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4"/><circle cx="12" cy="12" r="4"/></svg>
        </button>
      </div>
    </div>
  </header>

  <main class="page-main" id="main">
    <div class="container">
      <div class="breadcrumb">
        <a href="/" data-en="Mizan site">موقع ميزان</a>
        <span aria-hidden="true">/</span>
        <span data-en="Voice call lobby">غرفة الاتصال الصوتي</span>
      </div>

      <div class="lobby-grid">
        <section class="hero-card" aria-labelledby="heroTitle">
          <div class="hero-inner">
            <span class="ai-pill">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/></svg>
              <span data-en="AI assistant · Egyptian Arabic & English">مساعد ذكاء اصطناعي · بالعربية المصرية والإنجليزية</span>
            </span>

            <div class="voice-orb-wrap">
              <div class="voice-orb" aria-hidden="true">
                <svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8"/></svg>
              </div>
              <div class="orb-who">
                <small data-en="You're calling">أنت تتصل بـ</small>
                <strong id="orbTenantName">${name}</strong>
              </div>
            </div>

            <h1 id="heroTitle"><span id="callTitle">${name}</span><br><span data-en="Talk by voice. No app needed.">اتحدّث صوتيًا. من غير أي تطبيق.</span></h1>
            <p class="hero-lead" data-en="Ask about services, prices, or working hours, or request a booking. Mizan answers from the configured knowledge and tells you plainly what is confirmed and what still needs review.">اسأل عن الخدمات أو الأسعار أو مواعيد العمل، أو اطلب حجزًا. ميزان يجاوب من المعلومات المعتمدة، ويقولك بوضوح إيه اللي اتأكد وإيه اللي لسه محتاج مراجعة.</p>

            <div class="call-actions">
              <a class="btn btn-light btn-call-big" id="bigCallBtn" href="${url}" data-call-url>
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.9a2 2 0 0 1-.5 2.1L8 10a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.9.7a2 2 0 0 1 1.7 2z"/></svg>
                <span data-en="Start voice call">ابدأ المكالمة الصوتية</span>
              </a>
            </div>

            <div class="call-subrow">
              <button class="btn btn-sm btn-on-dark" id="copyLinkHeroBtn" type="button">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>
                <span data-en="Copy call link">نسخ رابط الاتصال</span>
              </button>
              <button class="btn btn-sm btn-on-dark" id="nativeShareBtn" type="button" hidden>
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4"/></svg>
                <span data-en="Share">مشاركة</span>
              </button>
            </div>

            <div class="call-feedback" id="callFeedback" aria-live="polite"></div>

            <div class="privacy-mini">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
              <span data-en="Privacy by default: caller microphone audio is never stored. Archiving Mizan's outgoing voice audio is optional and disabled by default.">الخصوصية افتراضيًا: صوت المتصل لا يُحفظ إطلاقًا. أرشفة صوت ميزان الصادر اختيارية ومتوقفة افتراضيًا.</span>
            </div>
          </div>
        </section>

        <div class="side-stack">
          <section class="card" id="micCard" aria-labelledby="micTitle">
            <div class="card-head">
              <h2 id="micTitle" data-en="Check your microphone first">جرّب المايكروفون قبل الاتصال</h2>
            </div>
            <p data-en="Optional local test in your browser. It never starts a call and never records or uploads audio.">اختبار اختياري داخل متصفحك فقط — لا يبدأ مكالمة ولا يسجّل أو يرفع أي صوت.</p>
            <div class="mic-bars" id="micBars" data-active="false" aria-hidden="true">
              <span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span><span></span>
            </div>
            <div class="mic-status" id="micStatus" role="status" aria-live="polite">لم يتم فحص المايكروفون بعد.</div>
            <div style="display:flex;flex-wrap:wrap;gap:8px">
              <button class="btn btn-primary btn-sm" id="micStartBtn" type="button" data-en="Check microphone">افحص المايكروفون</button>
              <button class="btn btn-sm" id="micStopBtn" type="button" disabled data-en="Stop test">إيقاف الفحص</button>
            </div>
            <p class="mic-note" data-en="Tip: the actual call page also asks for microphone permission when you start speaking.">ملاحظة: صفحة المكالمة الصوتية نفسها ستطلب منك إذن المايكروفون عند بدء المكالمة.</p>
          </section>

          <section class="card" aria-labelledby="qrTitle">
            <div class="card-head">
              <h2 id="qrTitle" data-en="Continue on your phone">كمّل من موبايلك</h2>
            </div>
            <p data-en="Point your phone camera at the QR code to open the same voice call page on your phone.">وجّه كاميرا هاتفك نحو الرمز لفتح صفحة المكالمة الصوتية نفسها على موبايلك.</p>
            <div class="qr-wrap">
              <div class="qr-box" id="qrBox"></div>
              <div style="flex:1 1 170px;min-width:0">
                <p style="font-size:12.5px;color:var(--ink-2);font-weight:600;margin-block-end:6px" id="qrSlugLabel" dir="ltr">/c/${slug}</p>
                <p style="font-size:12px" data-en="Or share it directly with someone who prefers calling on a phone.">أو شارك الرابط مباشرة مع شخص يفضّل الاتصال من هاتفه.</p>
                <div class="social-row" id="lobbySocial"></div>
                <button class="btn btn-sm" id="copyQrLinkBtn" type="button" style="margin-block-start:8px" data-en="Copy the call link">نسخ رابط الاتصال</button>
              </div>
            </div>
          </section>
        </div>
      </div>

      <div class="info-strip">
        <div class="info-item">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
          <div>
            <strong data-en="Speaks your dialect">يفهمك بلغتك</strong>
            <p data-en="Mizan speaks Egyptian Arabic by default and switches to full English naturally.">ميزان يتكلم بالعربية المصرية افتراضيًا ويتنقل للإنجليزية الكاملة بسلاسة.</p>
          </div>
        </div>
        <div class="info-item">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6 9 17l-5-5"/></svg>
          <div>
            <strong data-en="Confirmed means confirmed">التأكيد يعني تأكيدًا فعليًا</strong>
            <p data-en="A booking or request is only called confirmed once the system confirms it — never guessed or promised early.">الحجز أو الطلب لا يُسمّى «مؤكدًا» إلا بعد تأكيده فعليًا في النظام — لا تخمين ولا وعود مبكرة.</p>
          </div>
        </div>
        <div class="info-item">
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>
          <div>
            <strong data-en="Knows when to hand off">يعرف متى يحوّل للبشر</strong>
            <p data-en="If Mizan cannot verify an answer from the configured knowledge, it says so rather than making things up.">إذا لم يجد ميزان إجابة موثّقة في المعلومات المعتمدة، يقول ذلك بصراحة بدل اختلاق معلومات.</p>
          </div>
        </div>
      </div>

      <section class="card setup-card" id="setupCard" aria-labelledby="setupTitle">
        <div class="card-head">
          <div>
            <h2 id="setupTitle" data-en="Connect your workspace voice link">اربط رابط الصوت الخاص بمساحة عملك</h2>
            <p style="margin-block-start:4px" data-en="For workspace owners & staff. The visitor call button and QR always point to the active link below.">لأصحاب مساحة العمل والموظفين. زر الاتصال ورمز QR يشيرون دائمًا إلى الرابط النشط بالأسفل.</p>
          </div>
        </div>

        <div class="source-row">
          <span data-en="Link source:">مصدر الرابط:</span>
          <span class="badge sample" id="lobbySourceBadge">صفحة النشاط</span>
          <button class="btn btn-sm" id="fetchLiveBtn" type="button">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 2v6h-6M3 12a9 9 0 0 1 15-6.7L21 8M3 22v-6h6M21 12a9 9 0 0 1-15 6.7L3 16"/></svg>
            <span data-en="Fetch from my portal (/api/client/share-links)">جلب من البوابة (/api/client/share-links)</span>
          </button>
        </div>
        <div class="url-display" dir="ltr"><code id="activeUrlCode">${url}</code></div>

        <form class="form-grid" id="customSlugForm" novalidate>
          <div class="field">
            <label for="customSlugInput" data-en="Paste a workspace link (/c/slug) or workspace slug">الصق رابط مساحة عملك (/c/slug) أو معرّف مساحة العمل فقط</label>
            <input id="customSlugInput" type="text" dir="ltr" placeholder="https://www.mizanconsult.com/c/mizan-hq" autocomplete="off">
          </div>
          <div class="form-actions">
            <button class="btn btn-primary" id="saveUrlBtn" type="submit" data-en="Preview link">معاينة الرابط</button>
          </div>
        </form>
        <div class="setup-msg" id="setupMsg" role="status" aria-live="polite"></div>
      </section>
    </div>
  </main>

  <footer class="footer">
    <div class="container footer-inner">
      <span data-en="Visitor voice lobby · runs on Mizan's existing voice runtime at /c/:tenant">غرفة اتصال الزوار · تعمل على مشغّل الصوت الحالي لميزان عبر المسار /c/:tenant</span>
      <div class="footer-links">
        <a href="/workspace" data-en="Staff workspace">مساحة عمل الموظفين</a>
        <a href="/login" data-en="Portal login">دخول البوابة</a>
      </div>
    </div>
  </footer>

  <div class="copied-toast" id="toast" hidden></div>

  <script src="/js/qrcode-generator.js" defer></script>
  <script src="/js/call-lobby.js" defer></script>
</body>
</html>
`;
}
