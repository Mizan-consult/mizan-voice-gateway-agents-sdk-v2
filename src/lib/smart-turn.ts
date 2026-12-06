import { pcm16ToWav } from "./tts/wav";

export const SMART_TURN_MODEL = "@cf/pipecat-ai/smart-turn-v2";
const SAMPLE_RATE = 16_000;
const WINDOW_BYTES = SAMPLE_RATE * 2 * 3;
const QUIET_BYTES = SAMPLE_RATE * 2 * 0.16;
const MIN_SPEECH_BYTES = SAMPLE_RATE * 2 * 0.12;
const MAX_ASSIST_MS = 250;
const MIN_ASSIST_PROBABILITY = 0.9;

type Mode = "shadow" | "assist";
interface Prediction {
  is_complete?: boolean;
  probability?: number;
}

interface Result {
  outcome: "complete" | "incomplete" | "stale" | "assisted" | "error";
  latencyMs: number;
  isComplete?: boolean;
  probability?: number;
}

interface SmartTurnEnv {
  SMART_TURN_TENANT?: string;
  SMART_TURN_MODE?: string;
}

export function smartTurnMode(env: SmartTurnEnv, tenant: string): Mode | undefined {
  const mode = env.SMART_TURN_MODE;
  if (tenant && env.SMART_TURN_TENANT?.trim() === tenant && (mode === "shadow" || mode === "assist")) {
    return mode;
  }
}

export class SmartTurnDetector {
  private frames: Uint8Array[] = [];
  private bufferedBytes = 0;
  private quietBytes = 0;
  private speechBytes = 0;
  private sampledPause = false;
  private inFlight = false;
  private generation = 0;
  private readonly mode: Mode;
  private readonly predict: (audio: string) => Promise<Prediction>;
  private readonly finalize: () => boolean;
  private readonly report: (result: Result) => void;

  constructor(
    mode: Mode,
    predict: (audio: string) => Promise<Prediction>,
    finalize: () => boolean,
    report: (result: Result) => void,
  ) {
    this.mode = mode;
    this.predict = predict;
    this.finalize = finalize;
    this.report = report;
  }

  reset(): void {
    this.frames = [];
    this.bufferedBytes = 0;
    this.quietBytes = 0;
    this.speechBytes = 0;
    this.sampledPause = false;
    this.generation++;
  }

  accept(pcm: Uint8Array, rms: number): Promise<void> | undefined {
    if (rms >= 0.012) {
      if (this.quietBytes) this.generation++;
      this.quietBytes = 0;
      this.sampledPause = false;
      this.speechBytes = Math.min(MIN_SPEECH_BYTES, this.speechBytes + pcm.byteLength);
    } else {
      if (!this.speechBytes) return;
      this.quietBytes += pcm.byteLength;
    }

    const frame = pcm.slice(-WINDOW_BYTES);
    this.frames.push(frame);
    this.bufferedBytes += frame.byteLength;
    while (this.bufferedBytes > WINDOW_BYTES) {
      const overflow = this.bufferedBytes - WINDOW_BYTES;
      const first = this.frames[0];
      if (first.byteLength <= overflow) {
        this.frames.shift();
        this.bufferedBytes -= first.byteLength;
      } else {
        this.frames[0] = first.subarray(overflow);
        this.bufferedBytes = WINDOW_BYTES;
      }
    }

    if (this.inFlight || this.sampledPause || this.speechBytes < MIN_SPEECH_BYTES || this.quietBytes < QUIET_BYTES) return;
    this.sampledPause = true;
    return this.classify();
  }

  private async classify(): Promise<void> {
    this.inFlight = true;
    const startedAt = Date.now();
    const generation = this.generation;
    let result: Result;
    try {
      const audio = new Uint8Array(this.bufferedBytes);
      let offset = 0;
      for (const frame of this.frames) {
        audio.set(frame, offset);
        offset += frame.byteLength;
      }
      const wav = new Uint8Array(pcm16ToWav(audio, SAMPLE_RATE));
      let bytes = "";
      for (let i = 0; i < wav.byteLength; i += 8192) {
        bytes += String.fromCharCode(...wav.subarray(i, i + 8192));
      }
      const {is_complete, probability} = await this.predict(btoa(bytes));
      const latencyMs = Date.now() - startedAt;
      if (typeof is_complete !== "boolean" || typeof probability !== "number" ||
          !Number.isFinite(probability) || probability < 0 || probability > 1) {
        result = {outcome: "error", latencyMs};
      } else if (generation !== this.generation || latencyMs > MAX_ASSIST_MS) {
        result = {outcome: "stale", latencyMs, isComplete: is_complete, probability};
      } else if (this.mode === "assist" && is_complete && probability >= MIN_ASSIST_PROBABILITY && this.finalize()) {
        result = {outcome: "assisted", latencyMs, probability};
      } else {
        result = {outcome: is_complete ? "complete" : "incomplete", latencyMs, probability};
      }
    } catch {
      result = {outcome: "error", latencyMs: Date.now() - startedAt};
    } finally {
      this.inFlight = false;
    }
    this.report(result);
  }
}
