// ============================================================================
// Google TTS (Gemini API / AI Studio key)
// ============================================================================
// Uses the Generative Language API, which is the same surface an AI Studio API
// key unlocks. No Cloud billing account is required for the free tier, which is
// why this provider exists: it is the fallback when an ElevenLabs balance runs
// out and a card cannot be charged.
//
// Response shape: candidates[0].content.parts[0].inlineData.data is base64 raw
// PCM (mime type `audio/L16;codec=pcm;rate=24000`). We wrap it in WAV because
// the browser cannot decode headerless PCM.

import { pcm16ToWav, parsePcmSampleRate } from "./wav";

export const DEFAULT_GOOGLE_TTS_MODEL = "gemini-2.5-flash-preview-tts";
export const DEFAULT_GOOGLE_TTS_VOICE = "Kore";
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const INTERACTIONS_TTS_MODELS = new Set(["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"]);
const EGYPTIAN_STYLE = "Use a natural conversational Cairo Egyptian accent and short natural pauses.";

export interface GoogleTtsOptions {
  language: "ar" | "en";
  voiceName?: string;
  model?: string;
  timeoutMs?: number;
  firstAudioTimeoutMs?: number;
}

export interface GoogleTtsResult {
  audio: ArrayBuffer;
  mimeType: string;
}

interface InlineAudioPart {
  inlineData?: { data?: unknown; mimeType?: unknown };
}

interface GoogleSpeechEvent {
  candidates?: Array<{ content?: { parts?: InlineAudioPart[] }; finishReason?: string }>;
  event_type?: string;
  delta?: { type?: string; data?: unknown; mime_type?: string };
  interaction?: { status?: string };
}

/**
 * Speak `text` through Google's TTS models.
 *
 * Throws with a short, credential-free message on failure so the caller can fall
 * back to another provider without leaking anything into logs.
 */
export async function synthesizeGoogleSpeech(
  text: string,
  apiKey: string,
  options: GoogleTtsOptions,
  fetcher: typeof fetch = fetch
): Promise<GoogleTtsResult> {
  const key = (apiKey || "").trim();
  if (!key) throw new Error("GOOGLE_TTS_API_KEY is not configured");
  const clean = text.trim();
  if (!clean) throw new Error("Google TTS received empty text");

  const spokenPrompt = options.language === "ar"
    ? "Read only the transcript below, verbatim, in a natural conversational Cairo Egyptian accent. Use Egyptian pronunciation and short natural pauses.\n\nTranscript:\n" + clean
    : clean;

  const model = options.model || DEFAULT_GOOGLE_TTS_MODEL;
  const endpoint =
    "https://generativelanguage.googleapis.com/v1beta/models/" +
    encodeURIComponent(model) +
    ":generateContent";

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 12000);
  try {
    let response: Response;
    try {
      response = await fetcher(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // Header auth keeps the key out of URLs, logs and proxies.
          "x-goog-api-key": key,
        },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: spokenPrompt }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: {
                  voiceName: options.voiceName || DEFAULT_GOOGLE_TTS_VOICE,
                },
              },
            },
          },
        }),
      });
    } catch {
      throw new Error("Google TTS network/timeout error");
    }

    if (!response.ok) {
      await response.body?.cancel();
      // Provider bodies can echo the key back: never surface them.
      throw new Error(`Google TTS HTTP ${response.status}`);
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new Error("Google TTS returned invalid JSON");
    }

    const candidates = (payload as { candidates?: { content?: { parts?: InlineAudioPart[] } }[] })?.candidates;
    const parts = candidates?.[0]?.content?.parts ?? [];
    const audioPart = parts.find((part) => typeof part?.inlineData?.data === "string");
    const data = audioPart?.inlineData?.data;
    if (typeof data !== "string" || !data) throw new Error("Google TTS returned no audio");

    const mimeType = String(audioPart?.inlineData?.mimeType ?? "");
    let pcm: Uint8Array;
    try {
      pcm = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    } catch {
      throw new Error("Google TTS returned undecodable audio");
    }
    if (pcm.byteLength < 200) throw new Error("Google TTS returned incomplete audio");
    if (pcm.byteLength > MAX_AUDIO_BYTES) throw new Error("Google TTS audio limit exceeded");

    // Raw PCM (or an unlabelled payload) gets a WAV header so decodeAudioData works.
    if (!mimeType || /pcm|l16/i.test(mimeType)) {
      const sampleRate = parsePcmSampleRate(mimeType);
      return { audio: pcm16ToWav(pcm, sampleRate), mimeType: "audio/wav" };
    }

    // Anything already in a container the browser understands is passed through.
    return {
      audio: pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength) as ArrayBuffer,
      mimeType,
    };
  } finally {
    clearTimeout(timeout);
  }
}


/**
 * Deliver Gemini SSE audio chunks as independent, browser-decodable WAV packets.
 * No response.json()/arrayBuffer() on the full upstream response.
 * Each callback must finish sending before reading more data (backpressure).
 * Gemini 3.8 models use the stateless Interactions API. Earlier models keep
 * their GenerateContent transport.
 */
export async function streamGoogleSpeech(
  text: string,
  apiKey: string,
  options: GoogleTtsOptions,
  onAudio: (wav: ArrayBuffer) => void | Promise<void>,
  fetcher: typeof fetch = fetch
): Promise<{ bytes: number; chunks: number }> {
  const key = apiKey.trim();
  if (!key) throw new Error("GOOGLE_TTS_API_KEY is not configured");
  const transcript = text.trim();
  if (!transcript) throw new Error("Google TTS received empty text");
  const model = options.model?.trim() || DEFAULT_GOOGLE_TTS_MODEL;
  const voice = options.voiceName || DEFAULT_GOOGLE_TTS_VOICE;
  const style = options.language === "ar" ? EGYPTIAN_STYLE : "";
  const usesInteractions = INTERACTIONS_TTS_MODELS.has(model);
  const apiBase = "https://generativelanguage.googleapis.com/v1beta";
  const url = usesInteractions
    ? apiBase + "/interactions"
    : apiBase + "/models/" + encodeURIComponent(model) + ":streamGenerateContent?alt=sse";
  const request = usesInteractions
    ? {
        model,
        input: [{ type: "user_input", content: [{
          type: "text", text: transcript,
          ...(style ? { annotations: [{ type: "speech_metadata", style }] } : {}),
        }] }],
        response_format: { type: "audio", mime_type: "audio/l16", sample_rate: 24000 },
        generation_config: { speech_config: [{ voice }] },
        stream: true,
        store: false,
      }
    : {
        contents: [{ role: "user", parts: [{
          text: style ? "Read only the following transcript verbatim. " + style + "\nTranscript:\n" + transcript : transcript,
        }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        },
      };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 30000);
  let firstAudioTimedOut = false;
  const firstAudioTimeout = options.firstAudioTimeoutMs === undefined ? undefined : setTimeout(() => {
    firstAudioTimedOut = true;
    controller.abort();
  }, options.firstAudioTimeoutMs);
  let bytes = 0;
  let chunks = 0;
  let carried: number | null = null;
  let sampleRate = 24000;
  const emit = async (encoded: string, mime: string) => {
    if (mime && !/pcm|l16/i.test(mime)) throw new Error("Google TTS streaming returned unsupported audio");
    sampleRate = parsePcmSampleRate(mime);
    let decoded: Uint8Array;
    try {
      decoded = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    } catch {
      throw new Error("Google TTS streaming returned invalid audio");
    }
    if (bytes + decoded.byteLength > MAX_AUDIO_BYTES) throw new Error("Google TTS streaming audio limit exceeded");
    bytes += decoded.byteLength;
    if (carried !== null) {
      const joined = new Uint8Array(decoded.byteLength + 1);
      joined[0] = carried;
      joined.set(decoded, 1);
      decoded = joined;
      carried = null;
    }
    if (decoded.byteLength % 2) {
      carried = decoded[decoded.byteLength - 1];
      decoded = decoded.subarray(0, decoded.byteLength - 1);
    }
    if (decoded.byteLength === 0) return;
    if (chunks === 0) clearTimeout(firstAudioTimeout);
    // Avoid allocating a single large response: dispatch no more than 200ms per packet.
    const packetBytes = Math.max(2, Math.floor(sampleRate / 5) * 2);
    for (let offset = 0; offset < decoded.byteLength; offset += packetBytes) {
      const packet = decoded.subarray(offset, Math.min(offset + packetBytes, decoded.byteLength));
      await onAudio(pcm16ToWav(packet, sampleRate));
      chunks++;
    }
  };
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      signal: controller.signal,
      body: JSON.stringify(request),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("Google streaming TTS HTTP " + response.status);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventLines: string[] = [];
    let eventLength = 0;
    const processEvent = async () => {
      const data = eventLines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      eventLines = [];
      eventLength = 0;
      if (!data || data === "[DONE]") return;
      let payload: GoogleSpeechEvent;
      try { payload = JSON.parse(data); } catch { throw new Error("Google streaming TTS invalid SSE JSON"); }
      if (payload.event_type === "error" || payload.interaction?.status === "failed") {
        throw new Error("Google streaming TTS interaction failed");
      }
      const delta = payload.delta;
      if (payload.event_type === "step.delta" && delta?.type === "audio" && typeof delta.data === "string") {
        await emit(delta.data, delta.mime_type ?? "audio/l16");
      }
      const candidate = payload.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        const audio = part.inlineData;
        if (typeof audio?.data === "string") await emit(audio.data, String(audio.mimeType ?? ""));
      }
      if (candidate?.finishReason && candidate.finishReason !== "STOP") {
        throw new Error("Google streaming TTS ended early");
      }
    };
    try {
      while (true) {
        const { value, done } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end).replace(/\r$/, "");
          buffer = buffer.slice(end + 1);
          if (!line) await processEvent();
          else if (line.startsWith("data:")) {
            eventLength += line.length;
            if (eventLength > 12 * 1024 * 1024) throw new Error("Google streaming TTS SSE event exceeded");
            eventLines.push(line);
          }
        }
        if (done) break;
        if (buffer.length > 12 * 1024 * 1024) throw new Error("Google streaming TTS SSE buffer exceeded");
      }
      if (buffer.trim()) eventLines.push(buffer.trim());
      await processEvent();
    } finally {
      reader.releaseLock();
    }
    if (!chunks) throw new Error("Google streaming TTS returned no audio");
    if (carried !== null) throw new Error("Google streaming TTS incomplete PCM sample");
    return { bytes, chunks };
  } catch (error) {
    if (firstAudioTimedOut) throw new Error("Google streaming TTS timed out before first audio");
    if (controller.signal.aborted) throw new Error("Google streaming TTS timed out");
    if (!(error instanceof Error) || !error.message.startsWith("Google ")) {
      throw new Error("Google streaming TTS interrupted");
    }
    throw error;
  } finally {
    clearTimeout(firstAudioTimeout);
    clearTimeout(timeout);
    controller.abort();
  }
}
