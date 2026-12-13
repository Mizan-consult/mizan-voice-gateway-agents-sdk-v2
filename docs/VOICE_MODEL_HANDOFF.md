# Voice model handoff - testing only

**This note is a delivery marker.** The voice model currently configured is a
test voice, not the final commercial one.

## Where it is configured

- Cloud TTS voice: `wrangler.toml` `[vars]` -> `GRADIUM_VOICE_ID`
  (currently `OBGuDWadgJGq6KaG`, "Amr", an Egyptian Arabic catalog voice from
  the live Gradium catalog).
- Provider routing: `TTS_PROVIDER = "gradium"` and
  `TTS_FALLBACK_PROVIDER = "google"` in the same `[vars]` block.
- The key itself is a Worker secret: `GRADIUM_API_KEY` (never in this file).

## Required before the first tenant subscription

1. Replace `GRADIUM_VOICE_ID` with the approved commercial voice (any `ar-eg`
   voice from `GET https://api.gradium.ai/api/voices/?include_catalog=true&language=ar`,
   or a Gradium Studio custom voice owned by Mizan).
2. Re-run the Egyptian Arabic evaluation:
   `GRADIUM_API_KEY=... npm run eval:gradium:ar -- --out <dir>` and have a
   human listen to the WAV files; the script measures latency, duration and
   timestamp coverage, not dialect quality.
3. Confirm the voice license/terms for commercial use in Gradium Studio.

## On-device (Phonon)

`src/lib/tts/phonon.ts` is an interface only. Phonon 40m checkpoints are
CC BY-NC 4.0: they must not be shipped commercially until Mizan holds a
commercial license from Gradium, and this runtime never downloads them.

## Why this note exists

Until the first subscription, the current voice is used for testing only
(`TTS_PROVIDER=gradium` with the test voice above). Keeping this file next to
the integration docs makes the swap explicit and traceable.
