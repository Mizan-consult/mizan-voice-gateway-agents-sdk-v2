// Self-contained Glass Box execution panel.
//
// This is an extension slot, not the workspace shell: the frontend
// workstream can render GET /api/client/glassbox/executions (JSON) in its own
// shell and drop this file without touching other Glass Box views. It shows
// verified execution evidence only - never model reasoning, prompts, tool
// arguments, transcripts or provider payloads.

import type { ExecutionEvidence, ExecutionEvent, ExecutionKind, ExecutionStatus, ExecutionRecovery, ReceiptState, SourceState } from './glassbox-execution';

const esc = (v: unknown) => String(v ?? '—').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const date = (iso: string) => iso.replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC').replace(/Z$/, ' UTC');

const kindLabels: Record<ExecutionKind, string> = { tool: 'أداة', task: 'مهمة', queue: 'طابور', subagent: 'وكيل فرعي' };
const statusLabels: Record<ExecutionStatus, string> = {
  pending: 'بانتظار', attempted: 'محاولة مسجلة', running: 'قيد التنفيذ', awaiting_approval: 'بانتظار الموافقة',
  awaiting_delivery: 'بانتظار التسليم', succeeded: 'نجح', failed: 'فشل', uncertain: 'غير مؤكدة',
  blocked: 'متوقف', cancelled: 'ملغي', unknown: 'غير معروف',
};
const recoveryLabels: Record<ExecutionRecovery, string> = {
  retryable: 'قابلة لإعادة المحاولة', terminal: 'نهائية', manual_review: 'تحتاج مراجعة',
  not_applicable: 'لا ينطبق', unknown: 'غير معروفة',
};
const receiptLabels: Record<ReceiptState, string> = {
  confirmed: 'إيصال مؤكد', accepted: 'المزود قبل الطلب (التسليم للمتلقي غير مثبت)',
  unverified: 'إيصال غير مؤكد', none: 'لا يوجد إيصال', unavailable: 'الإيصال غير متاح',
};
const sourceLabels: Record<SourceState, string> = { available: 'متاح', unavailable: 'غير متاح', partial: 'جزئي' };
const outcomeLabels: Record<string, string> = {
  queued: 'في الانتظار', execution_claimed: 'تم تسجيل المطالبة بالتنفيذ', running: 'جارٍ التنفيذ', awaiting_review: 'بانتظار المراجعة',
  approved_local_output: 'ناتج محلي معتمد؛ لم يُسلّم', publishing: 'جارٍ النشر',
  delivery_confirmed: 'تسليم مؤكد من المزود', delivery_unverified: 'التسليم غير مؤكد',
  execution_failed: 'تعذر التنفيذ', execution_timeout: 'انتهت المهلة', empty_result: 'ناتج فارغ',
  executor_unconfigured: 'منفّذ المهمة غير مهيأ', blocked: 'متوقف', rejected: 'مرفوض',
  processed: 'تمت المعالجة', retry_scheduled: 'إعادة محاولة مجدولة', retry_exhausted: 'استُنفدت المحاولات',
  approval_required: 'موافقة مطلوبة', approval_expired: 'انتهت مهلة الموافقة', executing: 'جارٍ التنفيذ',
  receipt_confirmed: 'إيصال مزود مؤكد', receipt_mismatch: 'الإيصال لا يطابق المحاولة',
  receipt_missing: 'سجل الإيصال ناقص', reconciliation_required: 'النتيجة غير مؤكدة؛ راجعها',
  export_pending: 'تصدير بانتظار المزود', cancelled: 'ملغي', lifecycle_state: 'تغير حالة مسجل',
  unknown_state: 'حالة غير معروفة',
};

function eventCard(event: ExecutionEvent): string {
  const refs = event.result_refs.length
    ? '<p>مراجع نتيجة موثقة: ' + event.result_refs.map(esc).join('، ') + '</p>'
    : '';
  const provider = event.provider
    ? '<p>المزود: ' + esc(event.provider.provider) + (event.provider.receipt_id ? ' · مرجع: ' + esc(event.provider.receipt_id) : '') + ' · ' + esc(receiptLabels[event.provider.state]) + '</p>'
    : '';
  const attempt = event.attempt === null ? '' : '<p>المحاولة: ' + esc(event.attempt) + '</p>';
  return '<li><strong>' + esc(kindLabels[event.kind]) + ' · ' + esc(event.operation) + '</strong>'
    + '<p>' + esc(statusLabels[event.status]) + ' · ' + esc(outcomeLabels[event.outcome_code] ?? event.outcome_code)
    + ' · الاسترداد: ' + esc(recoveryLabels[event.recovery]) + '</p>'
    + provider + refs + attempt
    + '<small>' + esc(date(event.occurred_at)) + ' · ' + esc(event.event_id) + ' · أثر: ' + esc(event.trace_id)
    + (event.execution_id ? ' · تنفيذ: ' + esc(event.execution_id) : '') + '</small></li>';
}

export function executionPanel(result: ExecutionEvidence, options: { admin: boolean; tenant: string; kind: string; id: string | null; before: number }): string {
  const path = '/api/' + (options.admin ? 'admin' : 'client') + '/glassbox/executions/workspace';
  const workspace = '/api/' + (options.admin ? 'admin' : 'client') + '/glassbox/workspace';
  const link = (href: string, name: string) => '<a href="' + esc(href) + '">' + esc(name) + '</a>';
  const optionsHtml = (['all', 'task', 'subagent', 'tool', 'queue'] as const)
    .map(k => '<option value="' + k + '"' + (options.kind === k ? ' selected' : '') + '>' + esc(k === 'all' ? 'الكل' : kindLabels[k]) + '</option>').join('');
  const sources = (Object.entries(result.source_status) as [ExecutionKind, SourceState][])
    .map(([k, v]) => '<li>' + esc(kindLabels[k]) + ': ' + esc(sourceLabels[v]) + '</li>').join('');
  const cards = result.events.map(eventCard).join('');
  return '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>ميزان | سجل التنفيذ</title>'
    + '<style>body{font:16px system-ui;margin:0;background:#f5f7fa;color:#152538}main{max-width:1000px;margin:auto;padding:24px}a{color:#087d8d}'
    + 'nav,form{display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin:16px 0}input,select,button{font:inherit;padding:9px;border:1px solid #a1b3bd;border-radius:6px}'
    + 'button{background:#0b2d4b;color:white}section{background:white;padding:20px;border:1px solid #d7dfe5;border-radius:14px}'
    + 'ul{list-style:none;padding:0}li{padding:12px 0;border-bottom:1px solid #d7dfe5;overflow-wrap:anywhere}small{display:block;color:#526273;margin-top:5px}'
    + 'p{margin:6px 0}</style><main>'
    + link(workspace, 'العودة إلى سجل العمل') + '<h1>ميزان — سجل التنفيذ</h1>'
    + '<p>أحداث تنفيذ محفوظة من المصادر الرسمية فقط: لا تفكير نموذج، ولا أوامر نظام، ولا وسائط أدوات، ولا نصوص محادثة.</p>'
    + '<form method="get" action="' + esc(path) + '">'
    + (options.admin ? '<input type="hidden" name="tenant" value="' + esc(options.tenant) + '">' : '')
    + '<label>النوع <select name="exec_kind">' + optionsHtml + '</select></label>'
    + '<label>معرّف الحدث أو الأثر <input name="id" maxlength="180" value="' + esc(options.id ?? '') + '"></label>'
    + '<input type="hidden" name="before" value="' + esc(options.before) + '">'
    + '<button>تحديث</button></form>'
    + '<section><h2>تغطية المصادر</h2><ul>' + sources + '</ul>'
    + '<p>«غير متاح» يعني أن المصدر تعذر قراءته، وليس صفرًا.</p></section>'
    + '<section><h2>الأحداث</h2><ul>' + (cards || '<li>لا توجد أحداث مطابقة في المصادر المتاحة.</li>') + '</ul>'
    + (result.next_cursor
      ? '<p>' + link(path + '?' + new URLSearchParams({ ...(options.admin ? { tenant: options.tenant } : {}), exec_kind: options.kind, cursor: result.next_cursor }).toString(), 'الصفحة التالية (أقدم)') + '</p>'
      : result.truncated ? '<p>تظهر أحدث الأحداث فقط؛ استخدم المعرّف أو الوقت لتصفية أقدمها.</p>' : '')
    + '</section></main></html>';
}
