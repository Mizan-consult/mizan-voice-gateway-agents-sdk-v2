// ============================================================================
// Google TTS (Gemini API / AI Studio key)
// ============================================================================
// Gemini uses the stateless Interactions API with the AI Studio key. The
// GenerateContent path remains available for explicitly configured older
// models. The optional Chirp service uses its own authentication.

import { pcm16ToWav, parsePcmSampleRate } from "./wav";

export const DEFAULT_GOOGLE_TTS_MODEL = "gemini-3.8-flash-lite-tts";
export const FALLBACK_GOOGLE_TTS_MODEL = "gemini-3.8-flash-tts";
export const GOOGLE_CHIRP_TTS_MODEL = "chirp3-hd";
export const DEFAULT_GOOGLE_TTS_VOICE = "Kore";
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const INTERACTIONS_TTS_MODELS = new Set([DEFAULT_GOOGLE_TTS_MODEL, FALLBACK_GOOGLE_TTS_MODEL]);
const EGYPTIAN_STYLE = "Use a natural conversational Cairo Egyptian accent and short natural pauses. Pronounce English terms and names naturally in English within the same sentence, without translating them.";
const workerFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

export interface GoogleTtsOptions {
  language: "ar" | "en";
  voiceName?: string;
  model?: string;
  timeoutMs?: number;
  firstAudioTimeoutMs?: number;
  signal?: AbortSignal;
  chirp?: { url: string; token: string };
}

export interface GoogleTtsResult {
  audio: ArrayBuffer;
  mimeType: string;
}

interface InlineAudioPart {
  inlineData?: { data?: unknown; mimeType?: unknown };
}

interface InteractionAudio {
  type?: string;
  data?: unknown;
  mime_type?: string;
}

interface GoogleSpeechEvent {
  candidates?: Array<{ content?: { parts?: InlineAudioPart[] }; finishReason?: string }>;
  event_type?: string;
  delta?: InteractionAudio;
  steps?: Array<{ type?: string; content?: InteractionAudio[] }>;
  interaction?: { status?: string };
}


function interactionsSpeechRequest(text: string, model: string, options: GoogleTtsOptions, stream: boolean) {
  return {
    model,
    input: [{ type: "user_input", content: [{
      type: "text", text,
      ...(options.language === "ar" ? { annotations: [{ type: "speech_metadata", style: EGYPTIAN_STYLE }] } : {}),
    }] }],
    response_format: { type: "audio" },
    generation_config: { speech_config: [{ voice: options.voiceName || DEFAULT_GOOGLE_TTS_VOICE }] },
    stream,
    store: false,
  };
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
  fetcher: typeof fetch = workerFetch
): Promise<GoogleTtsResult> {
  const key = (apiKey || "").trim();
  if (!key) throw new Error("GOOGLE_TTS_API_KEY is not configured");
  const clean = text.trim();
  if (!clean) throw new Error("Google TTS received empty text");

  const spokenPrompt = options.language === "ar"
    ? "Read only the transcript below, verbatim. " + EGYPTIAN_STYLE + "\n\nTranscript:\n" + clean
    : clean;

  const model = options.model?.trim() || DEFAULT_GOOGLE_TTS_MODEL;
  const usesInteractions = INTERACTIONS_TTS_MODELS.has(model);
  const apiBase = "https://generativelanguage.googleapis.com/v1beta";
  const endpoint = usesInteractions
    ? apiBase + "/interactions"
    : apiBase + "/models/" + encodeURIComponent(model) + ":generateContent";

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
        signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
        body: JSON.stringify(usesInteractions ? interactionsSpeechRequest(clean, model, options, false) : {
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

    let payload: GoogleSpeechEvent;
    try {
      payload = await response.json();
    } catch {
      throw new Error("Google TTS returned invalid JSON");
    }

    const audioPart = usesInteractions
      ? payload.steps?.filter(step => step.type === "model_output").flatMap(step => step.content ?? [])
        .find(part => part.type === "audio" && typeof part.data === "string")
      : payload.candidates?.[0]?.content?.parts?.find(part => typeof part.inlineData?.data === "string")?.inlineData;
    const data = audioPart?.data;
    if (typeof data !== "string" || !data) throw new Error("Google TTS returned no audio");

    const mimeType = String(audioPart && ("mime_type" in audioPart ? audioPart.mime_type
      : "mimeType" in audioPart ? audioPart.mimeType : undefined) || "");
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
 * Deliver Google PCM chunks as independent, browser-decodable WAV packets.
 * No response.json()/arrayBuffer() on the full upstream response.
 * Each callback must finish sending before reading more data (backpressure).
 * Gemini 3.8 models use the stateless Interactions API. Earlier models keep
 * their GenerateContent transport. The optional Chirp service returns raw PCM.
 */
export async function streamGoogleSpeech(
  text: string,
  apiKey: string,
  options: GoogleTtsOptions,
  onAudio: (wav: ArrayBuffer) => void | Promise<void>,
  fetcher: typeof fetch = workerFetch
): Promise<{ bytes: number; chunks: number }> {
  const key = apiKey.trim();
  if (!key && !options.chirp) throw new Error("GOOGLE_TTS_API_KEY is not configured");
  const transcript = text.trim();
  if (!transcript) throw new Error("Google TTS received empty text");
  const model = options.model?.trim() || DEFAULT_GOOGLE_TTS_MODEL;
  const voice = options.voiceName || DEFAULT_GOOGLE_TTS_VOICE;
  const style = options.language === "ar" ? EGYPTIAN_STYLE : "";
  const usesInteractions = INTERACTIONS_TTS_MODELS.has(model);
  const apiBase = "https://generativelanguage.googleapis.com/v1beta";
  const url = options.chirp?.url ?? (usesInteractions
    ? apiBase + "/interactions"
    : apiBase + "/models/" + encodeURIComponent(model) + ":streamGenerateContent?alt=sse");
  if (options.chirp) {
    const endpoint = new URL(url);
    if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error("Google Chirp service requires an HTTPS URL without credentials or query parameters");
    }
  }

  const request = options.chirp
    ? { text: transcript, language: options.language }
    : usesInteractions
    ? interactionsSpeechRequest(transcript, model, options, true)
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
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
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
  let phase = "request";
  const emit = async (decoded: Uint8Array) => {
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
  const emitEncoded = (encoded: string, mime: string) => {
    if (mime && !/pcm|l16/i.test(mime)) throw new Error("Google TTS streaming returned unsupported audio");
    if (/rate=/i.test(mime)) sampleRate = parsePcmSampleRate(mime);
    let decoded: Uint8Array;
    try {
      const raw = atob(encoded);
      decoded = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) decoded[i] = raw.charCodeAt(i);
    } catch {
      throw new Error("Google TTS streaming returned invalid audio");
    }
    return emit(decoded);
  };
  try {
    const response = await fetcher(url, {
      method: "POST",
      headers: options.chirp
        ? { "Content-Type": "application/json", "Accept": "application/octet-stream", "Authorization": "Bearer " + options.chirp.token }
        : { "Content-Type": "application/json", "Accept": "text/event-stream", "x-goog-api-key": key },
      redirect: "manual",
      signal,
      body: JSON.stringify(request),
    });
    phase = "response";
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error("Google streaming TTS HTTP " + response.status);
    }
    if (options.chirp) {
      if (response.headers.get("content-type")?.split(";")[0] !== "application/octet-stream") {
        await response.body.cancel();
        throw new Error("Google Chirp service returned an unexpected audio format");
      }
      const reader = response.body.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          await emit(value);
        }
      } finally {
        reader.releaseLock();
      }
      if (!chunks) throw new Error("Google Chirp service returned no audio");
      if (carried !== null) throw new Error("Google Chirp service returned an incomplete PCM sample");
      return { bytes, chunks };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventLines: string[] = [];
    let eventLength = 0;
    let completed = false;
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
      if (payload.event_type === "interaction.completed") {
        if (payload.interaction?.status !== "completed") throw new Error("Google streaming TTS ended early");
        completed = true;
      }
      const delta = payload.delta;
      if (payload.event_type === "step.delta" && delta?.type === "audio" && typeof delta.data === "string") {
        await emitEncoded(delta.data, delta.mime_type ?? "audio/l16");
      }
      const candidate = payload.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        const audio = part.inlineData;
        if (typeof audio?.data === "string") await emitEncoded(audio.data, String(audio.mimeType ?? ""));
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
    if (usesInteractions && !completed) throw new Error("Google streaming TTS ended before completion");
    if (carried !== null) throw new Error("Google streaming TTS incomplete PCM sample");
    return { bytes, chunks };
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    if (firstAudioTimedOut) throw new Error("Google streaming TTS timed out before first audio");
    if (controller.signal.aborted) throw new Error("Google streaming TTS timed out");
    if (!(error instanceof Error) || !error.message.startsWith("Google ")) {
      const message = error instanceof Error ? error.message : "";
      const cause = /illegal invocation/i.test(message) ? "fetch invocation"
        : /different request|I\/O context/i.test(message) ? "Worker I/O context"
        : /network|connection|socket|TLS/i.test(message) ? "connection"
        : error instanceof TypeError ? "type error" : "unexpected error";
      throw new Error(`Google streaming TTS ${phase} interrupted (${cause})`);
    }
    throw error;
  } finally {
    clearTimeout(firstAudioTimeout);
    clearTimeout(timeout);
    controller.abort();
  }
}
