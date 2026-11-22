// طبقة المكتبة الصوتية: قبل طلب التوليد الحي، نطابق الرد مع جملة معتمدة جاهزة.
import type { TtsResult } from "../tts/types";
import { matchClipSlug, pickClipVariant } from "./registry";

const CLIPS_URL = "https://mizanconsult.com/clips/";

/** صوت جاهز لو النص جملة معتمدة، أو null عشان التوليد الحي يكمّل عادي. */
export async function libraryClipForSpeech(
  env: { ASSETS?: Fetcher },
  tenantSlug: string,
  sessionId: string,
  text: string,
  played: Set<string>
): Promise<TtsResult | null> {
  // These recordings describe Mizan HQ and must come from this deployment.
  if (tenantSlug !== "mizan-hq" || !sessionId || !env.ASSETS) return null;
  const slug = matchClipSlug(text, false);
  if (!slug) return null;
  const variant = pickClipVariant(slug, sessionId, played);
  if (!variant) return null;
  try {
    const request = new Request(CLIPS_URL + variant + ".wav");
    const response = await env.ASSETS.fetch(request);
    if (!response.ok) return null;
    const wav = await response.arrayBuffer();
    if (wav.byteLength < 1000) return null;
    const header = new DataView(wav);
    if (header.getUint32(0) !== 0x52494646 || header.getUint32(8) !== 0x57415645) return null;
    if (played.has(variant)) return null;
    played.add(variant);
    return { audio: wav, mimeType: "audio/wav", provider: "library", attempts: [{ provider: "library", ok: true }] };
  } catch {
    return null;
  }
}
