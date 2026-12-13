// ============================================================================
// On-device (Phonon) TTS provider contract
// ============================================================================
// The future local execution mode of the voice runtime, kept behind the same
// call shape as the cloud adapters so the agent never learns where audio is
// made. This module only defines the contract and honest capability
// detection: it ships no weights, downloads nothing and synthesizes nothing.
//
// Licensing: Phonon 40m checkpoints are distributed under CC BY-NC 4.0
// (https://github.com/gradium-ai/xn-ptts). Do not ship them commercially until
// Mizan holds an appropriate commercial license from Gradium. The runtime
// must not download or bundle the model by itself.
//
// Device path (future): the Android gateway would implement `LocalTtsEngine`
// over the ptts C interface (libptts_ffi.so, ptts-ffi) with a model folder
// installed by the user, and report its version through `detect()`.

export type TtsExecutionMode = "cloud" | "local";

export interface LocalTtsCapability {
  available: boolean;
  engine: "phonon";
  modelVersion?: string;
  voiceVersion?: string;
  reason?: string;
}

export interface LocalTtsRequest {
  text: string;
  language: "ar" | "en";
  voice?: string;
  signal?: AbortSignal;
  onAudio?: (wav: ArrayBuffer) => void | Promise<void>;
}

export interface LocalTtsEngine {
  readonly id: "phonon";
  detect(): Promise<LocalTtsCapability>;
  synthesize(request: LocalTtsRequest): Promise<{ bytes: number; chunks: number }>;
}

/**
 * The engine this runtime can offer. There is no installed model in the
 * Worker: detection says so instead of pretending, and `synthesize` refuses.
 */
export function phononEngine(): LocalTtsEngine {
  return {
    id: "phonon",
    async detect() {
      return { available: false, engine: "phonon", reason: "no on-device Phonon model installed" };
    },
    async synthesize() {
      throw new Error("Phonon on-device TTS is not installed");
    },
  };
}

/** The explicitly requested execution mode; `cloud` unless configured. */
export function requestedExecutionMode(env: { TTS_EXECUTION_MODE?: string }): TtsExecutionMode | "auto" {
  const value = env.TTS_EXECUTION_MODE?.trim().toLowerCase();
  return value === "local" || value === "auto" ? value : "cloud";
}

/**
 * The mode to run now. `auto` takes local only when the device reports a
 * usable engine, and falls back to cloud otherwise, with the reason kept for
 * the execution event. `local` without a usable engine also falls back rather
 * than leaving the call silent.
 */
export async function selectExecutionMode(
  env: { TTS_EXECUTION_MODE?: string },
  engine: LocalTtsEngine = phononEngine()
): Promise<{ mode: TtsExecutionMode; capability: LocalTtsCapability; fallback: boolean }> {
  const requested = requestedExecutionMode(env);
  if (requested === "cloud") {
    return { mode: "cloud", capability: { available: false, engine: engine.id }, fallback: false };
  }
  const capability = await engine.detect();
  if (capability.available) return { mode: "local", capability, fallback: false };
  return { mode: "cloud", capability, fallback: true };
}
