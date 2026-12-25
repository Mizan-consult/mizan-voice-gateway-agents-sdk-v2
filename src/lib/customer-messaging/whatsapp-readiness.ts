export type ReadinessStatus = 'done' | 'todo' | 'blocked';

export interface ReadinessStep {
  id: string;
  label: string;
  status: ReadinessStatus;
  detail: string;
}

export interface WhatsAppReadiness {
  provider: 'whatsapp';
  state: 'ready' | 'incomplete' | 'blocked';
  ready: boolean;
  targetMinutes: number;
  etaNote: string;
  steps: ReadinessStep[];
}

export interface WhatsAppReadinessInput {
  platformEnabled: boolean;
  webhookOrigin?: string | null;
  verifyTokenConfigured: boolean;
  subscriptionAllowed: boolean;
  channel?: {
    state: string;
    hasCredential: boolean;
    tested: boolean;
    label?: string | null;
  } | null;
}

/**
 * Read-only go-live check for a tenant bringing its own WhatsApp number.
 * It never promises a 10-minute setup by itself: Meta approval, a new number,
 * or GPU/queue limits can add time. It only reports what is actually known.
 */
export function whatsappReadiness(input: WhatsAppReadinessInput): WhatsAppReadiness {
  const channel = input.channel;
  const origin = (input.webhookOrigin ?? '').trim();
  const steps: ReadinessStep[] = [
    {
      id: 'platform',
      label: 'القناة مفعّلة على المنصة',
      status: input.platformEnabled ? 'done' : 'blocked',
      detail: input.platformEnabled
        ? 'إعدادات واتساب على المنصة مكتملة.'
        : 'إعدادات واتساب على المنصة ناقصة. راجع إعدادات القناة.'
    },
    {
      id: 'webhook',
      label: 'عنوان استقبال الرسائل',
      status: origin.startsWith('https://') ? 'done' : 'blocked',
      detail: origin.startsWith('https://')
        ? 'عنوان HTTPS جاهز لاستقبال الـ webhook.'
        : 'محتاج عنوان HTTPS معتمد لاستقبال رسائل واتساب.'
    },
    {
      id: 'verify',
      label: 'مفتاح تحقق واتساب',
      status: input.verifyTokenConfigured ? 'done' : 'blocked',
      detail: input.verifyTokenConfigured
        ? 'مفتاح التحقق مضبوط.'
        : 'مفتاح تحقق واتساب غير مضبوط على المنصة.'
    },
    {
      id: 'subscription',
      label: 'الاشتراك بيسمح بصندوق الرسائل',
      status: input.subscriptionAllowed ? 'done' : 'blocked',
      detail: input.subscriptionAllowed
        ? 'الاشتراك الحالي بيسمح باستقبال ورد رسائل العملاء.'
        : 'جدّد الاشتراك أو راجع حالته قبل ربط الرقم.'
    },
    {
      id: 'channel',
      label: 'رقم واتساب مربوط',
      status: channel?.state === 'connected' && channel.hasCredential
        ? 'done'
        : channel?.state === 'attention'
          ? 'blocked'
          : 'todo',
      detail: channel?.state === 'connected' && channel.hasCredential
        ? `الرقم مربوط${channel.label ? ': ' + channel.label : ''}.`
        : channel?.state === 'attention'
          ? 'بيانات الربط محتاجة مراجعة. أعد ربط الرقم.'
          : channel?.state === 'connecting'
            ? 'الربط قيد التحقق لدى المزود.'
            : 'اربط رقم واتساب من صفحة القنوات.'
    },
    {
      id: 'test_reply',
      label: 'رد مؤكد من القناة',
      status: channel?.tested ? 'done' : 'todo',
      detail: channel?.tested
        ? 'فيه رد مقبول من المزود على رسالة اختبار.'
        : 'ابعت رسالة من رقم عميل واستنى رد المساعد للتأكد.'
    }
  ];
  const blocked = steps.some(step => step.status === 'blocked');
  const ready = steps.every(step => step.status === 'done');
  return {
    provider: 'whatsapp',
    state: ready ? 'ready' : blocked ? 'blocked' : 'incomplete',
    ready,
    targetMinutes: 10,
    etaNote: ready
      ? 'القناة جاهزة ومختبرة. الهدف 10 دقائق يبقى قياسًا لو البيانات كانت مكتملة من البداية.'
      : blocked
        ? '10 دقائق مش مضمونة قبل إصلاح الخطوات المعلّمة.'
        : '10 دقائق ممكنة لو باقي الخطوات اتنفذت بسرعة؛ موافقة Meta أو رقم جديد قد تطوّل.',
    steps
  };
}
