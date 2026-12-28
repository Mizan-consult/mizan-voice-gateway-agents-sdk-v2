(() => {
  "use strict";

  const LANG_KEY = "mizan-workspace-lang";
  const THEME_KEY = "mizan-workspace-theme";
  const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

  let lang = "ar";
  let theme = "light";
  try {
    lang = localStorage.getItem(LANG_KEY) === "en" ? "en" : "ar";
    theme = localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light";
  } catch { /* storage unavailable */ }

  const body = document.body;
  const tenantSlug = body.dataset.tenantSlug || "mizan-hq";
  const tenantName = body.dataset.tenantName || "Mizan";
  const origin = location.origin;
  let state = {
    slug: tenantSlug,
    tenantName,
    callUrl: `${origin}/c/${encodeURIComponent(tenantSlug)}`,
    source: "tenant",
    social: null,
  };

  const $ = (id) => document.getElementById(id);
  const ts = (ar, en) => (lang === "ar" ? ar : en);

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }

  function slugFromUrl(raw) {
    try {
      const url = new URL(raw, origin);
      if (url.protocol !== "http:" && url.protocol !== "https:") return "";
      const parts = url.pathname.split("/").filter(Boolean);
      if (parts.length !== 2 || parts[0] !== "c") return "";
      const slug = parts[1].toLowerCase();
      return SLUG_RE.test(slug) ? slug : "";
    } catch {
      return "";
    }
  }

  function normalizeInput(raw) {
    const value = String(raw || "").trim();
    if (!value) return "";
    if (SLUG_RE.test(value.toLowerCase())) return value.toLowerCase();
    return slugFromUrl(value);
  }

  function buildCallUrl(slug) {
    return new URL(`/c/${encodeURIComponent(slug)}`, origin).href;
  }

  function qrSvg(text, size = 200) {
    try {
      const qr = window.qrcode(0, "M");
      qr.addData(text);
      qr.make();
      const n = qr.getModuleCount();
      const quiet = 3;
      const total = n + quiet * 2;
      const cell = size / total;
      let d = "";
      for (let r = 0; r < n; r++) {
        let run = 0;
        for (let c = 0; c <= n; c++) {
          if (c < n && qr.isDark(r, c)) run++;
          else if (run > 0) {
            const x = ((c - run + quiet) * cell).toFixed(2);
            const y = ((r + quiet) * cell).toFixed(2);
            d += `M${x} ${y}h${(run * cell).toFixed(2)}v${cell.toFixed(2)}h-${(run * cell).toFixed(2)}z`;
            run = 0;
          }
        }
      }
      return `<svg viewBox="0 0 ${size} ${size}" width="${size}" height="${size}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="QR code"><rect width="${size}" height="${size}" rx="10" fill="#ffffff"/><path d="${d}" fill="#133f32"/></svg>`;
    } catch {
      return `<div class="qr-fallback">QR unavailable</div>`;
    }
  }

  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    if (!ok) throw new Error("copy failed");
  }

  let toastTimer = 0;
  function toast(message, kind = "ok") {
    const el = $("toast");
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
    el.className = `copied-toast show ${kind}`;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => { el.hidden = true; el.className = "copied-toast"; }, 2600);
  }

  function feedback(message, kind = "ok") {
    const el = $("callFeedback");
    if (el) {
      el.textContent = message;
      el.className = `call-feedback show ${kind}`;
    }
    const setup = $("setupMsg");
    if (setup) {
      setup.textContent = message;
      setup.className = `setup-msg show ${kind}`;
    }
  }

  const sourceLabels = {
    tenant: ["صفحة النشاط", "Workspace page"],
    live: ["من حسابك (مباشر)", "Live from your account"],
    manual: ["رابط محفوظ هنا", "Saved on this device"],
  };

  function renderLinks() {
    const callUrl = state.callUrl;
    const slug = state.slug;

    const bigBtn = $("bigCallBtn");
    if (bigBtn) bigBtn.href = callUrl;
    const orbName = $("orbTenantName");
    if (orbName) orbName.textContent = state.tenantName;
    const heroTitle = $("callTitle");
    if (heroTitle) heroTitle.textContent = state.tenantName;
    const pageTitle = ts(`اتصل بـ ${state.tenantName} — ميزان`, `Call ${state.tenantName} — Mizan`);
    document.title = pageTitle;
    const titleEl = $("pageTitle");
    if (titleEl) titleEl.textContent = pageTitle;

    const activeCode = $("activeUrlCode");
    if (activeCode) activeCode.textContent = callUrl;
    const qrBox = $("qrBox");
    if (qrBox) qrBox.innerHTML = qrSvg(callUrl, 168);
    const slugEl = $("qrSlugLabel");
    if (slugEl) slugEl.textContent = `/c/${slug}`;

    const badge = $("lobbySourceBadge");
    if (badge) {
      const [arText, enText] = sourceLabels[state.source] || sourceLabels.tenant;
      badge.textContent = ts(arText, enText);
      badge.className = `badge ${state.source}`;
      badge.dataset.source = state.source;
    }

    const input = $("customSlugInput");
    if (input && document.activeElement !== input && state.source !== "tenant") {
      input.value = `/c/${slug}`;
    }

    const encoded = encodeURIComponent(callUrl);
    const socialWrap = $("lobbySocial");
    if (socialWrap) {
      const links = [
        { label: ts("واتساب", "WhatsApp"), url: state.social?.whatsapp || `https://wa.me/?text=${encoded}` },
        { label: ts("تيليجرام", "Telegram"), url: state.social?.telegram || `https://t.me/share/url?url=${encoded}` },
      ];
      if (state.social?.facebook) links.push({ label: "Facebook", url: state.social.facebook });
      socialWrap.innerHTML = links.map((item) =>
        `<a class="btn btn-sm" href="${esc(item.url)}" target="_blank" rel="noopener noreferrer">${esc(item.label)}</a>`
      ).join("");
    }

    document.querySelectorAll("a[data-call-url]").forEach((el) => {
      el.href = callUrl;
    });
  }

  function applyLang() {
    const isAr = lang === "ar";
    document.documentElement.lang = lang;
    document.documentElement.dir = isAr ? "rtl" : "ltr";
    document.querySelectorAll("[data-en]").forEach((node) => {
      if (!node.dataset.ar) node.dataset.ar = node.textContent || "";
      node.textContent = isAr ? node.dataset.ar : node.dataset.en;
    });
    document.querySelectorAll("[data-en-aria]").forEach((node) => {
      if (!node.dataset.arAria) node.dataset.arAria = node.getAttribute("aria-label") || "";
      node.setAttribute("aria-label", isAr ? node.dataset.arAria : node.dataset.enAria);
    });
    const langBtn = $("langToggle");
    if (langBtn) {
      langBtn.textContent = isAr ? "EN" : "AR";
      langBtn.setAttribute("aria-label", ts("Switch to English", "التبديل إلى العربية"));
    }
    const title = $("pageTitle");
    if (title) title.textContent = ts(`اتصل بـ ${state.tenantName} — ميزان`, `Call ${state.tenantName} — Mizan`);
    document.title = ts(`اتصل بـ ${state.tenantName} — ميزان`, `Call ${state.tenantName} — Mizan`);
    renderLinks();
    if (!micActive) {
      const micStatus = $("micStatus");
      if (micStatus) micStatus.textContent = ts("الميكروفون لم يُختبر بعد.", "Microphone not tested yet.");
    }
  }

  function applyTheme() {
    document.documentElement.dataset.theme = theme;
    const icon = $("themeIcon");
    if (icon) icon.dataset.mode = theme;
    const btn = $("themeToggle");
    if (btn) btn.setAttribute("aria-label", theme === "dark" ? ts("التبديل إلى الوضع الفاتح", "Switch to light mode") : ts("التبديل إلى الوضع الداكن", "Switch to dark mode"));
  }

  let micActive = false;
  let micStream = null;
  let micContext = null;
  let micRaf = 0;

  function stopMic() {
    micActive = false;
    cancelAnimationFrame(micRaf);
    if (micStream) micStream.getTracks().forEach((track) => track.stop());
    micStream = null;
    if (micContext) micContext.close().catch(() => {});
    micContext = null;
    const wrap = $("micBars");
    if (wrap) {
      wrap.classList.remove("live");
      wrap.querySelectorAll("i").forEach((bar) => { bar.style.height = ""; });
      wrap.dataset.level = "idle";
    }
    const status = $("micStatus");
    if (status) status.textContent = ts("تم إيقاف اختبار الميكروفون.", "Microphone test stopped.");
    const stopBtn = $("micStopBtn");
    if (stopBtn) stopBtn.disabled = true;
    const startBtn = $("micStartBtn");
    if (startBtn) startBtn.disabled = false;
  }

  async function startMic() {
    if (!navigator.mediaDevices?.getUserMedia) {
      feedback(ts("المتصفح لا يتيح اختبار الميكروفون هنا.", "Microphone testing is not available in this browser."), "warn");
      return;
    }
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      micActive = true;
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      micContext = new AudioCtx();
      const source = micContext.createMediaStreamSource(micStream);
      const analyser = micContext.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const bins = new Uint8Array(analyser.frequencyBinCount);
      const bars = Array.from(document.querySelectorAll("#micBars i"));
      const wrap = $("micBars");
      if (wrap) wrap.classList.add("live");
      const status = $("micStatus");
      if (status) status.textContent = ts("الميكروفون متاح — الصوت يظهر على المؤشر.", "Microphone is available — your level appears on the meter.");
      const startBtn = $("micStartBtn");
      if (startBtn) startBtn.disabled = true;
      const stopBtn = $("micStopBtn");
      if (stopBtn) stopBtn.disabled = false;

      const tick = () => {
        analyser.getByteFrequencyData(bins);
        let sum = 0;
        for (const value of bins) sum += value;
        const level = Math.min(1, (sum / bins.length) / 120);
        bars.forEach((bar, index) => {
          const boost = Math.sin((Date.now() / 240) + index) * 0.1 + 0.35;
          const height = Math.max(4, Math.round(level * 44 * boost) + 4);
          bar.style.height = `${height}px`;
        });
        if (wrap) wrap.dataset.level = level > 0.08 ? "active" : "quiet";
        if (micActive) micRaf = requestAnimationFrame(tick);
      };
      tick();
    } catch (error) {
      stopMic();
      const msg = error?.name === "NotAllowedError"
        ? ts("تم رفض إذن الميكروفون. اسمح به من إعدادات المتصفح لاختباره.", "Microphone permission was denied. Allow it in browser settings to test.")
        : ts("تعذّر الوصول إلى الميكروفون على هذا الجهاز أو في هذا السياق.", "Microphone could not be accessed on this device or in this context.");
      const status = $("micStatus");
      if (status) status.textContent = msg;
      feedback(msg, "warn");
    }
  }

  function applyCastSlug(raw, source, tenantLabel) {
    const slug = normalizeInput(raw);
    if (!slug) return false;
    state = {
      ...state,
      slug,
      callUrl: buildCallUrl(slug),
      source,
      tenantName: tenantLabel || state.tenantName,
    };
    renderLinks();
    return true;
  }

  async function fetchLive() {
    const btn = $("fetchLiveBtn");
    if (btn) btn.disabled = true;
    try {
      const res = await fetch("/api/client/share-links", {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (res.status === 401 || res.status === 403) {
        feedback(ts(`هذه الصفحة تحتاج تسجيل الدخول (HTTP ${res.status}) لجلب رابط حسابك. سجّل الدخول ثم أعد المحاولة، أو الصق رابط مساحة عملك بالأسفل.`, `This page needs sign-in (HTTP ${res.status}) to fetch your account link. Sign in and retry, or paste your workspace link below.`), "warn");
        return;
      }
      if (!res.ok) {
        feedback(ts(`تعذّر الجلب من الخادم (HTTP ${res.status}).`, `Server fetch failed (HTTP ${res.status}).`), "err");
        return;
      }
      let data;
      try { data = await res.json(); } catch {
        feedback(ts("استجابة غير صالحة من الخادم.", "Invalid server response."), "err");
        return;
      }
      const slug = slugFromUrl(data?.call_url);
      if (!slug) {
        feedback(ts("لم يُرجع الخادم رابط مساحة عمل صالحًا.", "The server did not return a valid workspace link."), "err");
        return;
      }
      state.social = data.social && typeof data.social === "object" ? data.social : null;
      const liveName = typeof data.tenant_name === "string" && data.tenant_name.trim() ? data.tenant_name.trim() : state.tenantName;
      applyCastSlug(slug, "live", liveName);
      feedback(ts(`تم جلب رابط مساحة عملك (${data.tenant_name || slug}) وتحديث الصفحة.`, `Fetched your workspace link${data.tenant_name ? ` (${data.tenant_name})` : ""} and updated the page.`), "ok");
    } catch {
      feedback(ts("تعذّر الوصول إلى /api/client/share-links.", "Could not reach /api/client/share-links."), "err");
    } finally {
      if (btn) btn.disabled = false;
      renderLinks();
    }
  }

  // Language and theme controls
  $("langToggle")?.addEventListener("click", () => {
    lang = lang === "ar" ? "en" : "ar";
    try { localStorage.setItem(LANG_KEY, lang); } catch { /* ignore */ }
    applyLang();
  });
  $("themeToggle")?.addEventListener("click", () => {
    theme = theme === "dark" ? "light" : "dark";
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* ignore */ }
    applyTheme();
  });

  // Call actions
  $("bigCallBtn")?.addEventListener("click", () => {
    feedback(ts("جاري فتح غرفة الصوت…", "Opening the voice lobby…"), "ok");
  });

  $("copyLinkHeroBtn")?.addEventListener("click", async () => {
    try {
      await copyText(state.callUrl);
      toast(ts("تم نسخ الرابط ✓", "Link copied ✓"));
    } catch {
      toast(ts("تعذّر النسخ — انسخ الرابط يدويًا.", "Copy failed — copy the link manually."), "warn");
    }
  });

  $("nativeShareBtn")?.addEventListener("click", async () => {
    if (navigator.share) {
      try {
        await navigator.share({ title: `${state.tenantName} — Mizan`, url: state.callUrl });
        return;
      } catch (error) {
        if (error?.name === "AbortError") return;
      }
    }
    try {
      await copyText(state.callUrl);
      toast(ts("المشاركة غير متاحة هنا — نُسخ الرابط بدلًا منها.", "Native share is unavailable — link copied instead."));
    } catch {
      toast(ts("انسخ الرابط من البطاقة المجاورة.", "Copy the link from the card."), "warn");
    }
  });

  $("copyQrLinkBtn")?.addEventListener("click", async () => {
    try {
      await copyText(state.callUrl);
      toast(ts("تم نسخ الرابط ✓", "Link copied ✓"));
    } catch {
      toast(ts("تعذّر النسخ.", "Copy failed."), "warn");
    }
  });

  $("micStartBtn")?.addEventListener("click", startMic);
  $("micStopBtn")?.addEventListener("click", stopMic);

  $("fetchLiveBtn")?.addEventListener("click", fetchLive);

  $("customSlugForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $("customSlugInput");
    const raw = input?.value?.trim() || "";
    if (!applyCastSlug(raw, "manual")) {
      feedback(ts("أدخل معرّف مساحة عمل (مثل mizan-hq) أو رابطًا ينتهي بـ /c/<slug>.", "Enter a workspace slug (like mizan-hq) or a link ending in /c/<slug>."), "err");
      return;
    }
    feedback(ts("تم تحديث الرابط ورمز QR والزر الرئيسي.", "Updated the link, QR code, and main call button."), "ok");
    const badge = $("lobbySourceBadge");
    if (badge) renderLinks();
  });

  $("customSlugInput")?.addEventListener("input", () => {
    const badge = $("lobbySourceBadge");
    if (badge && state.source === "manual") {
      state.source = "tenant";
      renderLinks();
    }
  });

  if (navigator.share) {
    const shareBtn = $("nativeShareBtn");
    if (shareBtn) shareBtn.hidden = false;
  }

  window.addEventListener("pagehide", () => { if (micActive) stopMic(); });

  applyTheme();
  applyLang();
})();
