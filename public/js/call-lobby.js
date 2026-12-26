(() => {
  "use strict";
  const LANG_KEY = "mizan-call-lang";
  const THEME_KEY = "mizan-call-theme";
  const LINK_KEY = "mizan-call-link";
  let lang = localStorage.getItem(LANG_KEY) === "en" ? "en" : "ar";
  let callUrl = "/c/mizan-hq";
  let tenantSlug = "mizan-hq";

  const DICT = {
    eyebrow: ["مساعد صوتي · بالعربية المصرية والإنجليزية", "Voice assistant · Egyptian Arabic and English"],
    calling: ["أنت تتصل بـ", "You are calling"],
    mizan: ["مساعد ميزان الصوتي", "Mizan voice assistant"],
    title: ["اتحدّث مع ميزان صوتيًا. من غير تطبيق.", "Talk to Mizan by voice. No app needed."],
    lead: ["اسأل عن الخدمات والأسعار والمواعيد، أو اطلب حجزًا. ميزان يرد من معرفة المنشأة ويقول بوضوح ما هو مؤكد وما يحتاج مراجعة.", "Ask about services, prices or hours, or request a booking. Mizan answers from the business knowledge and distinguishes confirmed from unverified."],
    sample: ["رابط تجريبي حتى ربط منشأة حقيقية", "Demo link until a real tenant link is connected"],
    start: ["ابدأ المكالمة الصوتية", "Start voice call"],
    copy: ["نسخ رابط الاتصال", "Copy call link"],
    share: ["مشاركة", "Share"],
    privacyTitle: ["الخصوصية افتراضيًا", "Privacy by default"],
    privacy: ["صوت المتصل لا يُحفظ. أرشفة صوت ميزان الصادر اختيارية ومتوقفة افتراضيًا.", "Caller audio is never stored. Archiving Mizan's outgoing voice is optional and disabled by default."],
    micTitle: ["افحص الميكروفون قبل الاتصال", "Check your microphone first"],
    micLead: ["اختبار اختياري داخل المتصفح. لا يبدأ مكالمة ولا يرفع أو يسجل الصوت.", "Optional browser test. It never starts a call or records or uploads audio."],
    micReady: ["لم يتم فحص الميكروفون بعد.", "Microphone not tested yet."],
    micStart: ["افحص الميكروفون", "Check microphone"],
    micStop: ["إيقاف الفحص", "Stop test"],
    setupTitle: ["اربط المنشأة بهذه الصفحة", "Connect your business"],
    setupLead: ["سجّل الدخول في البوابة لجلب رابط المنشأة، أو الصق call_url أو معرّف المنشأة يدويًا.", "Sign in to the Portal to fetch the tenant link, or paste a call_url or tenant slug."],
    linkLabel: ["رابط المكالمة أو معرّف المنشأة", "Call URL or tenant slug"],
    save: ["حفظ الرابط", "Save link"],
    fetch: ["جلب من البوابة", "Fetch from Portal"],
    dialect: ["يفهم لك بالعربية المصرية", "Speaks your dialect"],
    dialectText: ["يتنقل بين المصرية والإنجليزية حسب ما يتحدث به الزائر.", "It naturally switches between Egyptian Arabic and English."],
    truth: ["التأكيد يعني تأكيدًا فعليًا", "Confirmed means confirmed"],
    truthText: ["الحجز يُسمى مؤكدًا فقط بعد تحقيقه من النظام.", "A booking is called confirmed only after the system verifies it."],
    handoff: ["يعرف متى يحوّل للبشر", "Knows when to hand off"],
    handoffText: ["إذا تعذر التحقق، يقول ذلك ولا يختلق إجابة.", "When verification fails, it says so instead of inventing an answer."]
  };
  const esc = value => String(value ?? "").replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
  const ar = () => lang === "ar";
  const toast = message => {
    const node = document.getElementById("toast");
    node.textContent = message;
    node.hidden = false;
    clearTimeout(node._timer);
    node._timer = setTimeout(() => { node.hidden = true; }, 2400);
  };
  const setMessage = (kind, message) => {
    const node = document.getElementById("setup-message");
    node.className = "setup-message show " + kind;
    node.textContent = message;
  };
  const applyLang = () => {
    document.documentElement.lang = lang;
    document.documentElement.dir = ar() ? "rtl" : "ltr";
    document.querySelectorAll("[data-i18n]").forEach(node => {
      const pair = DICT[node.dataset.i18n];
      if (pair) node.textContent = ar() ? pair[0] : pair[1];
    });
    document.getElementById("lang-toggle").textContent = ar() ? "EN" : "عربي";
  };
  const applyTheme = () => {
    document.documentElement.dataset.theme = localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light";
  };
  const normalizeUrl = raw => {
    try {
      const value = String(raw || "").trim();
      if (/^\/c\/[\w-]+\/?$/.test(value)) return new URL(value, location.origin).href;
      const url = new URL(value);
      if (!["http:", "https:"].includes(url.protocol)) return null;
      if (!/^\/c\/[^/]+\/?$/.test(url.pathname)) return null;
      return url.href;
    } catch { return null; }
  };
  const slugFromUrl = url => {
    try { return new URL(url).pathname.match(/^\/c\/([^/]+)\/?$/)?.[1] || "mizan-hq"; } catch { return "mizan-hq"; }
  };
  const setLink = (url, source) => {
    callUrl = normalizeUrl(url) || "/c/mizan-hq";
    tenantSlug = slugFromUrl(callUrl);
    document.getElementById("start-call").href = callUrl;
    document.getElementById("call-url").value = callUrl;
    document.getElementById("tenant-name").textContent = ar() ? "ميزان · منشأة " + tenantSlug : "Mizan · " + tenantSlug;
    const pill = document.getElementById("source-pill");
    pill.textContent = source === "live"
      ? (ar() ? "رابط المنشأة من البوابة" : "Tenant link from Portal")
      : source === "manual"
        ? (ar() ? "رابط محفوظ في هذا المتصفح" : "Saved in this browser")
        : (ar() ? "رابط تجريبي حتى ربط منشأة حقيقية" : "Demo link until a tenant is connected");
  };
  const copyText = async text => {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    const area = document.createElement("textarea");
    area.value = text;
    document.body.append(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  };
  document.getElementById("lang-toggle").addEventListener("click", () => {
    lang = ar() ? "en" : "ar";
    localStorage.setItem(LANG_KEY, lang);
    applyLang();
  });
  document.getElementById("theme-toggle").addEventListener("click", () => {
    const theme = localStorage.getItem(THEME_KEY) === "dark" ? "light" : "dark";
    localStorage.setItem(THEME_KEY, theme);
    applyTheme();
  });
  document.getElementById("save-link").addEventListener("click", () => {
    const raw = document.getElementById("call-url").value.trim();
    let url = normalizeUrl(raw);
    if (!url && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(raw)) url = new URL("/c/" + encodeURIComponent(raw), location.origin).href;
    if (!url) { setMessage("err", ar() ? "استخدم رابطًا على /c/... أو معرّف منشأة صالحًا." : "Use a /c/... URL or valid tenant slug."); return; }
    setLink(url, "manual");
    localStorage.setItem(LINK_KEY, JSON.stringify({ callUrl: url, source: "manual" }));
    setMessage("ok", ar() ? "تم حفظ الرابط في هذا المتصفح." : "The link is saved in this browser.");
  });
  document.getElementById("fetch-link").addEventListener("click", async () => {
    const button = document.getElementById("fetch-link");
    button.disabled = true;
    try {
      const response = await fetch("/api/client/share-links", { credentials: "same-origin", cache: "no-store" });
      if (response.status === 401 || response.status === 403) {
        setMessage("warn", ar() ? "تحتاج تسجيل الدخول للبوابة لجلب رابط منشأتك." : "Sign in to the Portal to fetch the tenant link.");
        return;
      }
      if (!response.ok) { setMessage("err", ar() ? "تعذر جلب رابط المنشأة الآن." : "Could not fetch the tenant link."); return; }
      const data = await response.json();
      const url = normalizeUrl(data.call_url);
      if (!url) { setMessage("err", ar() ? "الخادم لم يرجع رابط مكالمة صالحًا." : "The server did not return a valid call URL."); return; }
      setLink(url, "live");
      localStorage.setItem(LINK_KEY, JSON.stringify({ callUrl: url, source: "live" }));
      setMessage("ok", ar() ? "تم جلب رابط المنشأة من البوابة." : "Fetched the tenant link from the Portal.");
    } catch {
      setMessage("err", ar() ? "تعذر الاتصال بخادم البوابة." : "Could not reach the Portal.");
    } finally { button.disabled = false; }
  });
  document.getElementById("copy-link").addEventListener("click", async () => {
    try { await copyText(callUrl); toast(ar() ? "تم نسخ رابط الاتصال" : "Call link copied"); }
    catch { toast(ar() ? "تعذر النسخ؛ انسخ الرابط يدويًا" : "Could not copy; copy the link manually"); }
  });
  document.getElementById("share-link").addEventListener("click", async () => {
    try {
      if (navigator.share) await navigator.share({ title: ar() ? "اتصل بميزان" : "Call Mizan", url: callUrl });
      else await copyText(callUrl);
      toast(ar() ? "تمت المشاركة أو نسخ الرابط" : "Shared or copied the link");
    } catch {}
  });

  let stream, context, raf, autoStop;
  const meter = document.getElementById("mic-meter");
  for (let i = 0; i < 14; i += 1) meter.append(document.createElement("i"));
  const stopMic = message => {
    cancelAnimationFrame(raf);
    clearTimeout(autoStop);
    stream?.getTracks().forEach(track => track.stop());
    stream = null;
    if (context) context.close().catch(() => {});
    context = null;
    meter.querySelectorAll("i").forEach(bar => { bar.style.height = "6px"; });
    document.getElementById("mic-stop").disabled = true;
    document.getElementById("mic-start").disabled = false;
    if (message) document.getElementById("mic-status").textContent = message;
  };
  document.getElementById("mic-start").addEventListener("click", async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      document.getElementById("mic-status").textContent = ar() ? "المتصفح يحتاج HTTPS أو localhost لفحص الميكروفون." : "This browser needs HTTPS or localhost to test the microphone.";
      return;
    }
    document.getElementById("mic-start").disabled = true;
    document.getElementById("mic-status").textContent = ar() ? "بانتظار إذن الميكروفون…" : "Waiting for microphone permission…";
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      context = new AudioContext();
      if (context.state === "suspended") await context.resume();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const buffer = new Uint8Array(analyser.frequencyBinCount);
      document.getElementById("mic-stop").disabled = false;
      document.getElementById("mic-status").textContent = ar() ? "الميكروفون جاهز — تحدّث لعرض مستوى الصوت." : "Microphone ready — speak to see input levels.";
      autoStop = setTimeout(() => stopMic(ar() ? "توقف الفحص تلقائيًا لحماية الخصوصية." : "Test stopped automatically for privacy."), 60000);
      const tick = () => {
        analyser.getByteTimeDomainData(buffer);
        let peak = 0;
        for (const value of buffer) peak = Math.max(peak, Math.abs(value - 128) / 128);
        meter.querySelectorAll("i").forEach((bar, index) => {
          bar.style.height = Math.max(6, Math.min(36, 6 + peak * 30 * (0.55 + 0.45 * Math.sin(index * 1.7)))) + "px";
        });
        raf = requestAnimationFrame(tick);
      };
      tick();
    } catch (error) {
      stopMic(ar() ? "تعذر الوصول للميكروفون. امنح الإذن في إعدادات المتصفح ثم أعد المحاولة." : "Microphone access failed. Allow it in browser settings and try again.");
    }
  });
  document.getElementById("mic-stop").addEventListener("click", () => stopMic(ar() ? "توقف فحص الميكروفون ولم يُحفظ أي صوت." : "Microphone test stopped. Nothing was recorded."));
  window.addEventListener("pagehide", () => stopMic());

  applyTheme();
  applyLang();
  const incoming = new URLSearchParams(location.search).get("to");
  if (incoming) {
    const url = normalizeUrl(incoming);
    if (url) {
      setLink(url, "manual");
      localStorage.setItem(LINK_KEY, JSON.stringify({ callUrl: url, source: "manual" }));
    }
  } else {
    try {
    const saved = JSON.parse(localStorage.getItem(LINK_KEY) || "null");
    if (saved?.callUrl) setLink(saved.callUrl, saved.source);
    } catch {
      setLink("/c/mizan-hq", "sample");
    }
  }
})();
