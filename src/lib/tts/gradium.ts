// ============================================================================
// Gradium TTS adapter (cloud WebSocket)
// ============================================================================
// Streaming text-to-speech over Gradium's WebSocket API:
//   wss://api.gradium.ai/api/speech/tts
// Wire protocol (https://docs.gradium.ai/api-reference/endpoint/tts-websocket):
// the client sends `setup`, then `text` chunks, then `end_of_stream`; the
// server answers `ready`, `audio` (base64), `text` (segment timestamps) and a
// terminal `end_of_stream` or `error`.
//
// The master API key travels only from the Worker, in the `x-api-key` header.
// It is never put in a URL, a log line or an error message: every message this
// adapter throws is credential-free by construction.
//
// Only mono 16-bit PCM output formats are accepted, because each audio chunk is
// handed to the caller as an independent WAV packet (the browser and the
// Android gateway decode every packet on its own).

import { WAV_HEADER_BYTES, pcm16ToWav } from "./wav";

export const GRADIUM_TTS_URL = "wss://api.gradium.ai/api/speech/tts";
export const GRADIUM_DEFAULT_MODEL = "default";
export const GRADIUM_DEFAULT_OUTPUT_FORMAT = "pcm_24000";
const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const DEFAULT_COMPLETION_TIMEOUT_MS = 30_000;
const DEFAULT_IDLE_TIMEOUT_MS = 15_000;

/** PCM output formats Gradium offers, and the sample rate of each. */
export const GRADIUM_PCM_SAMPLE_RATES: Readonly<Record<string, number>> = {
  pcm_8000: 8000,
  pcm_16000: 16000,
  pcm_22050: 22050,
  pcm_24000: 24000,
  pcm_44100: 44100,
  pcm_48000: 48000,
};

export interface GradiumTextSegment {
  text: string;
  startS: number;
  stopS: number;
}

export interface GradiumTtsOptions {
  voiceId: string;
  model?: string;
  outputFormat?: string;
  firstAudioTimeoutMs?: number;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  pronunciationId?: string;
  jsonConfig?: Record<string, unknown>;
  signal?: AbortSignal;
  /** Segment-level timestamps, as the server reports them. */
  onText?: (segment: GradiumTextSegment) => void;
}

/** The WebSocket surface shared by workerd, browsers and the Node client. */
export interface GradiumSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}

export type GradiumConnect = (url: string, headers: Record<string, string>) => Promise<GradiumSocket>;

/**
 * Worker-side connector: the documented Cloudflare pattern, a fetch upgrade
 * whose response carries the accepted WebSocket. Headers (the API key) are
 * sent on the upgrade request and never appear in the URL.
 */
export function fetchGradiumConnect(fetcher: typeof fetch = fetch): GradiumConnect {
  return async (url, headers) => {
    const response = await fetcher(url.replace(/^ws/, "http"), {
      headers: { ...headers, Upgrade: "websocket" },
    });
    const socket = (response as Response & { webSocket?: (GradiumSocket & { accept(): void }) | null }).webSocket;
    if (!socket) throw new Error(`Gradium TTS upgrade failed (HTTP ${response.status})`);
    socket.accept();
    return socket;
  };
}

/**
 * Node-side connector for local tests and the Arabic evaluation script.
 * Node's WebSocket takes non-standard `headers` in its init object; the
 * Worker runtime does not, which is why it uses fetchGradiumConnect instead.
 */
export function nodeGradiumConnect(): GradiumConnect {
  return (url, headers) =>
    new Promise<GradiumSocket>((resolve, reject) => {
      const Socket = (globalThis as { WebSocket?: new (url: string, init?: unknown) => GradiumSocket }).WebSocket;
      if (!Socket) {
        reject(new Error("No WebSocket implementation available"));
        return;
      }
      const socket = new Socket(url, { headers });
      socket.addEventListener("open", () => resolve(socket));
      socket.addEventListener("error", () => reject(new Error("Gradium TTS connection failed")));
    });
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** Shorten a provider message to something safe to log: no key, no long tokens. */
function safeMessage(raw: unknown, key: string): string {
  let message = typeof raw === "string" ? raw : "unknown error";
  if (key) message = message.split(key).join("[redacted]");
  return message.replace(/[A-Za-z0-9_-]{32,}/gu, "[redacted]").replace(/\s+/gu, " ").trim().slice(0, 160);
}

function sampleRateFor(outputFormat: string): number {
  const rate = GRADIUM_PCM_SAMPLE_RATES[outputFormat];
  if (!rate) {
    throw new Error(
      "Unsupported Gradium output format: " + outputFormat +
      "; use one of " + Object.keys(GRADIUM_PCM_SAMPLE_RATES).join(", ")
    );
  }
  return rate;
}

/**
 * Speak `text` through Gradium, delivering WAV-wrapped PCM packets as they
 * arrive. Resolves when the provider ends the stream; rejects on provider
 * error, timeout, abort or a closed socket.
 */
export async function streamGradiumSpeech(
  text: string,
  apiKey: string,
  options: GradiumTtsOptions,
  onAudio: (wav: ArrayBuffer) => void | Promise<void>,
  connect: GradiumConnect = fetchGradiumConnect()
): Promise<{ bytes: number; chunks: number; durationMs?: number }> {
  const key = (apiKey || "").trim();
  if (!key) throw new Error("GRADIUM_API_KEY is not configured");
  const transcript = (text || "").trim();
  if (!transcript) throw new Error("Gradium TTS received empty text");
  const voiceId = (options.voiceId || "").trim();
  if (!voiceId) throw new Error("GRADIUM_VOICE_ID is not configured");
  const outputFormat = (options.outputFormat || GRADIUM_DEFAULT_OUTPUT_FORMAT).trim();
  const sampleRate = sampleRateFor(outputFormat);
  const model = (options.model || "").trim() || GRADIUM_DEFAULT_MODEL;

  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const interrupted = () => {
    const reason = options.signal?.reason;
    return reason instanceof Error && reason.name !== "AbortError"
      ? reason
      : new Error("Gradium TTS interrupted");
  };

  let socket: GradiumSocket | null = null;
  let settled = false;
  let phase = "connect";
  let bytes = 0;
  let chunks = 0;
  let carry: number | undefined;
  let firstAudio = false;
  let durationMs: number | undefined;
  let chain: Promise<void> = Promise.resolve();
  let resolveDone!: (value: { bytes: number; chunks: number; durationMs?: number }) => void;
  let rejectDone!: (reason: unknown) => void;
  const done = new Promise<{ bytes: number; chunks: number; durationMs?: number }>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });

  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let firstTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearTimers = () => {
    clearTimeout(totalTimer);
    clearTimeout(firstTimer);
    clearTimeout(idleTimer);
  };
  const fail = (error: Error) => {
    if (settled) return;
    settled = true;
    clearTimers();
    try { socket?.close(1000, "client error"); } catch { /* already closed */ }
    rejectDone(error);
  };
  const succeed = () => {
    if (settled) return;
    settled = true;
    clearTimers();
    try { socket?.close(1000, "done"); } catch { /* already closed */ }
    resolveDone({ bytes, chunks, durationMs });
  };
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(
      () => fail(new Error("Gradium TTS timed out (audio stalled)")),
      options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    );
  };
  const onAbort = () => fail(interrupted());

  const handleMessage = async (data: unknown) => {
    if (settled) return;
    if (typeof data !== "string") return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (message.type) {
      case "ready": {
        phase = "synthesis";
        socket!.send(JSON.stringify({ type: "text", text: transcript }));
        socket!.send(JSON.stringify({ type: "end_of_stream" }));
        return;
      }
      case "audio": {
        const pcm = base64ToBytes(String(message.audio ?? ""));
        let aligned = pcm;
        if (carry !== undefined) {
          aligned = new Uint8Array(pcm.length + 1);
          aligned[0] = carry;
          aligned.set(pcm, 1);
          carry = undefined;
        }
        const even = aligned.length - (aligned.length % 2);
        if (even !== aligned.length) carry = aligned[even];
        if (!even) return;
        bytes += even;
        if (bytes > MAX_AUDIO_BYTES) throw new Error("Gradium TTS audio limit exceeded");
        if (!firstAudio) {
          firstAudio = true;
          clearTimeout(firstTimer);
        }
        armIdle();
        chunks++;
        await onAudio(pcm16ToWav(aligned.subarray(0, even), sampleRate));
        return;
      }
      case "text": {
        const startS = Number(message.start_s ?? 0);
        const stopS = Number(message.stop_s ?? 0);
        if (Number.isFinite(stopS)) durationMs = Math.max(durationMs ?? 0, Math.round(stopS * 1000));
        options.onText?.({ text: String(message.text ?? ""), startS, stopS });
        return;
      }
      case "log":
        return;
      case "end_of_stream": {
        if (carry !== undefined) throw new Error("Gradium TTS stream ended with an incomplete PCM sample");
        if (!chunks) throw new Error("Gradium TTS returned no audio");
        succeed();
        return;
      }
      case "error":
        throw new Error(
          "Gradium TTS error " + String(message.code ?? "") + ": " + safeMessage(message.message, key)
        );
      default:
        return;
    }
  };

  try {
    if (signal.aborted) throw interrupted();

    totalTimer = setTimeout(
      () => fail(new Error("Gradium TTS timed out (" + phase + ")")),
      options.timeoutMs ?? DEFAULT_COMPLETION_TIMEOUT_MS
    );
    if (options.firstAudioTimeoutMs !== undefined) {
      firstTimer = setTimeout(
        () => fail(new Error("Gradium TTS timed out (first audio)")),
        options.firstAudioTimeoutMs
      );
    }

    socket = await connect(GRADIUM_TTS_URL, { "x-api-key": key });
    if (signal.aborted) throw interrupted();
    signal.addEventListener("abort", onAbort, { once: true });

    socket.addEventListener("message", (event) => {
      // Serialize handling: an audio packet is delivered completely before the
      // terminal message that follows it is read.
      chain = chain.then(() => handleMessage(event.data)).catch((error) =>
        fail(error instanceof Error ? error : new Error("Gradium TTS failed"))
      );
    });
    socket.addEventListener("error", () => fail(new Error("Gradium TTS connection error")));
    socket.addEventListener("close", () => fail(new Error("Gradium TTS connection closed")));

    phase = "setup";
    socket.send(JSON.stringify({
      type: "setup",
      voice_id: voiceId,
      model_name: model,
      output_format: outputFormat,
      ...(options.pronunciationId ? { pronunciation_id: options.pronunciationId } : {}),
      ...(options.jsonConfig ? { json_config: options.jsonConfig } : {}),
    }));

    return await done;
  } catch (error) {
    fail(error instanceof Error ? error : new Error("Gradium TTS failed"));
    throw await done;
  } finally {
    clearTimers();
    signal.removeEventListener?.("abort", onAbort);
    try { socket?.close(); } catch { /* already closed */ }
  }
}

/**
 * Buffered synthesis for the non-streaming path: the same stream, collected
 * into one WAV file.
 */
export async function synthesizeGradiumSpeech(
  text: string,
  apiKey: string,
  options: GradiumTtsOptions,
  connect: GradiumConnect = fetchGradiumConnect()
): Promise<{ audio: ArrayBuffer; mimeType: string }> {
  const outputFormat = (options.outputFormat || GRADIUM_DEFAULT_OUTPUT_FORMAT).trim();
  const sampleRate = sampleRateFor(outputFormat);
  const parts: Uint8Array[] = [];
  let total = 0;
  await streamGradiumSpeech(text, apiKey, options, (wav) => {
    const pcm = new Uint8Array(wav, WAV_HEADER_BYTES);
    parts.push(pcm);
    total += pcm.length;
  }, connect);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.length;
  }
  return { audio: pcm16ToWav(merged, sampleRate), mimeType: "audio/wav" };
}
