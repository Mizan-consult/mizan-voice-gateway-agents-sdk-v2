// Self-contained artifact card / preview slot.
//
// Frontend contract (stable, additive):
//   - The card is a standalone HTML fragment (no external CSS, fonts, images
//     or scripts). Embed it in a sandboxed iframe or render the model yourself.
//   - Stable data attributes: data-mizan-artifact, data-artifact-id,
//     data-artifact-contract, data-artifact-version, data-artifact-kind,
//     data-artifact-checksum.
//   - Every rendered control is a real link. Unavailable actions are rendered
//     as plain status text, never as dead buttons.
//   - Email delivery is an API action (POST .../deliver), not a card control.
import type { ArtifactReference } from "./contract";

export interface ArtifactCardModel {
  contract: string;
  version: number;
  id: string;
  title: string;
  kind: string;
  mime: string;
  size_bytes: number;
  checksum: string;
  created_at: number;
  source: { type: string; id: string };
  verification: string;
  download: { available: boolean; href: string | null };
  preview: { available: boolean; href: string | null; mode: string };
  email_delivery: boolean;
  messaging_delivery: false;
}

export function artifactCardModel(reference: ArtifactReference): ArtifactCardModel {
  return {
    contract: reference.contract,
    version: reference.version,
    id: reference.id,
    title: reference.title,
    kind: reference.kind,
    mime: reference.mime,
    size_bytes: reference.size_bytes,
    checksum: reference.checksum.value,
    created_at: reference.created_at,
    source: { type: reference.source.type, id: reference.source.id },
    verification: reference.verification.status,
    download: { available: reference.retrieval.available, href: reference.retrieval.href },
    preview: { available: reference.preview.available, href: reference.preview.href, mode: reference.preview.mode },
    email_delivery: reference.delivery.email,
    messaging_delivery: false,
  };
}

const escapeHtml = (value: unknown): string => String(value ?? "").replace(/[&<>"']/gu, character =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character]!));

const kindLabels: Record<string, string> = {
  report: "تقرير", document: "مستند", receipt: "إيصال", transcript: "نص مكالمة", audio: "صوت", other: "ملف",
};

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return bytes + " بايت";
  return (bytes / 1024).toFixed(1) + " كيلوبايت";
}

export function artifactCardHtml(reference: ArtifactReference, options: { dir?: "rtl" | "ltr" } = {}): string {
  const model = artifactCardModel(reference);
  const dir = options.dir ?? "rtl";
  const created = new Date(reference.created_at * 1000).toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const download = model.download.available && model.download.href
    ? `<a class="mz-cta" rel="noopener" href="${escapeHtml(model.download.href)}">تنزيل الملف</a>`
    : `<span class="mz-off">التنزيل غير متاح</span>`;
  const preview = model.preview.available && model.preview.href
    ? `<a class="mz-cta mz-secondary" rel="noopener" target="_blank" href="${escapeHtml(model.preview.href)}">معاينة</a>`
    : `<span class="mz-off">المعاينة غير متاحة</span>`;
  const email = model.email_delivery
    ? `<span class="mz-note">تسليم البريد متاح من خلال الواجهة البرمجية بعد تأكيد المستلم.</span>`
    : `<span class="mz-note">تسليم البريد غير متاح حاليًا.</span>`;
  return `<article class="mz-artifact" dir="${dir}" data-mizan-artifact="1" data-artifact-id="${escapeHtml(model.id)}" data-artifact-contract="${escapeHtml(model.contract)}" data-artifact-version="${model.version}" data-artifact-kind="${escapeHtml(model.kind)}" data-artifact-checksum="${escapeHtml(model.checksum)}">
<style>
.mz-artifact{--mz-ink:#102a43;--mz-muted:#526273;--mz-line:#d9e2ec;--mz-brand:#0b2d4b;box-sizing:border-box;max-width:34rem;border:1px solid var(--mz-line);border-radius:14px;background:#fff;color:var(--mz-ink);font:15px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px 18px;overflow-wrap:anywhere}
.mz-artifact *{box-sizing:border-box}
.mz-artifact header{display:flex;gap:10px;align-items:flex-start;justify-content:space-between}
.mz-artifact h3{margin:0;font-size:1.02rem;line-height:1.5}
.mz-badge{flex:none;border:1px solid var(--mz-line);border-radius:999px;padding:1px 9px;font-size:.75rem;color:var(--mz-muted)}
.mz-meta{margin:8px 0 0;padding:0;list-style:none;font-size:.8rem;color:var(--mz-muted)}
.mz-meta li{margin:2px 0}
.mz-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:12px}
.mz-cta{display:inline-block;border-radius:9px;background:var(--mz-brand);color:#fff;padding:7px 14px;font-size:.85rem;text-decoration:none}
.mz-secondary{background:transparent;color:var(--mz-brand);border:1px solid var(--mz-brand)}
.mz-off{font-size:.8rem;color:var(--mz-muted)}
.mz-note{display:block;margin-top:8px;font-size:.76rem;color:var(--mz-muted)}
.mz-checksum{margin-top:8px;font:11px/1.5 ui-monospace,monospace;color:var(--mz-muted);direction:ltr;text-align:left}
@media (prefers-color-scheme:dark){.mz-artifact{background:#0f1c2b;color:#e6eef5;--mz-line:#294156;--mz-muted:#a9bccd;--mz-brand:#7cc4d6}.mz-cta{color:#06202b}.mz-secondary{color:#7cc4d6}}
</style>
<header><h3>${escapeHtml(model.title)}</h3><span class="mz-badge">${escapeHtml(kindLabels[model.kind] ?? model.kind)}</span></header>
<ul class="mz-meta">
<li>تاريخ الإنشاء: ${escapeHtml(created)}</li>
<li>الحجم: ${escapeHtml(sizeLabel(model.size_bytes))} · النوع: ${escapeHtml(model.mime)}</li>
<li>المصدر: ${escapeHtml(model.source.type)} · ${escapeHtml(model.source.id)}</li>
<li>التحقق: ${model.verification === "verified" ? "بصمة المحتوى مطابقة" : escapeHtml(model.verification)}</li>
</ul>
<div class="mz-actions">${download}${preview}</div>
${email}
<div class="mz-checksum">SHA-256: ${escapeHtml(model.checksum)}</div>
</article>`;
}
