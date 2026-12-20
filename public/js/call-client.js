/* Pure helpers for the voice call page: microphone guidance, truthful
   connection notices and audio backpressure. No DOM, storage or analytics, so
   the same file runs in a browser and in the focused Node test. */
(function (root) {
  'use strict';

  var MIC_ERRORS = {
    NotAllowedError: 'تم رفض إذن الميكروفون. اسمح بالميكروفون من إعدادات المتصفح ثم حاول مرة أخرى، أو اكتب رسالتك بدل الكلام.',
    PermissionDeniedError: 'تم رفض إذن الميكروفون. اسمح بالميكروفون من إعدادات المتصفح ثم حاول مرة أخرى، أو اكتب رسالتك بدل الكلام.',
    NotFoundError: 'لا يوجد ميكروفون متاح على هذا الجهاز. يمكنك متابعة المكالمة بالكتابة.',
    DevicesNotFoundError: 'لا يوجد ميكروفون متاح على هذا الجهاز. يمكنك متابعة المكالمة بالكتابة.',
    NotReadableError: 'الميكروفون مستخدم بواسطة تطبيق آخر. أغلق التطبيق الآخر وحاول مرة أخرى، أو اكتب رسالتك.',
    TrackStartError: 'الميكروفون مستخدم بواسطة تطبيق آخر. أغلق التطبيق الآخر وحاول مرة أخرى، أو اكتب رسالتك.',
    OverconstrainedError: 'إعدادات الميكروفون غير مدعومة على هذا الجهاز. جرّب متصفحًا آخر أو اكتب رسالتك بدل الكلام.',
    ConstraintNotSatisfiedError: 'إعدادات الميكروفون غير مدعومة على هذا الجهاز. جرّب متصفحًا آخر أو اكتب رسالتك بدل الكلام.',
    SecurityError: 'الميكروفون يحتاج صفحة آمنة (HTTPS). افتح الرابط الآمن أو اكتب رسالتك بدل الكلام.',
    NotSupportedError: 'هذا المتصفح لا يدعم الميكروفون. يمكنك متابعة المكالمة بالكتابة.',
    AbortError: 'توقف تشغيل الميكروفون. حاول مرة أخرى أو اكتب رسالتك بدل الكلام.'
  };

  function micErrorGuidance(error) {
    var name = error && typeof error === 'object' ? String(error.name || '') : '';
    var known = Object.prototype.hasOwnProperty.call(MIC_ERRORS, name);
    return {
      name: name,
      known: known,
      message: known ? MIC_ERRORS[name] : 'تعذر تشغيل الميكروفون. راجع إعدادات الصوت في جهازك أو اكتب رسالتك بدل الكلام.',
      textFallback: true
    };
  }

  function connectionNotice(kind) {
    switch (kind) {
      case 'offline':
        return { tone: 'error', text: 'لا يوجد اتصال بالإنترنت. المكالمة لا يمكن أن تستمر بدون شبكة.' };
      case 'dropped':
        return { tone: 'error', text: 'انقطع الاتصال بالمساعد قبل نهاية المكالمة. المكالمة لم تكتمل.' };
      case 'server':
        return { tone: 'error', text: 'تعذر الوصول إلى الخادم الصوتي. لم تبدأ المكالمة.' };
      case 'online':
        return { tone: 'notice', text: 'عاد الاتصال بالإنترنت. يمكنك بدء مكالمة جديدة.' };
      case 'slow':
        return { tone: 'notice', text: 'الشبكة بطيئة. نرسل أقل صوت ممكن حتى تظل المكالمة مستجيبة.' };
      case 'recovered':
        return { tone: 'notice', text: 'عاد الصوت يعمل.' };
      case 'audio-blocked':
        return { tone: 'error', text: 'المتصفح أوقف تشغيل الصوت. اضغط في الصفحة مرة واحدة ثم حاول مرة أخرى.' };
      default:
        return { tone: 'notice', text: '' };
    }
  }

  /* Drop microphone frames while the socket's send buffer is already backed
     up. Keeping the newest audio keeps latency low on a slow uplink; queueing
     everything would make the assistant answer stale speech. */
  function shouldSendAudioFrame(bufferedAmount, limit) {
    var cap = typeof limit === 'number' && limit > 0 ? limit : 131072;
    return !(typeof bufferedAmount === 'number' && bufferedAmount > cap);
  }

  function reconnectAction(kind) {
    if (kind === 'dropped' || kind === 'server' || kind === 'offline') {
      return { retryLabel: 'بدء مكالمة جديدة', canRetry: true };
    }
    return { retryLabel: '', canRetry: false };
  }

  root.MizanCallClient = {
    micErrorGuidance: micErrorGuidance,
    connectionNotice: connectionNotice,
    shouldSendAudioFrame: shouldSendAudioFrame,
    reconnectAction: reconnectAction
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
