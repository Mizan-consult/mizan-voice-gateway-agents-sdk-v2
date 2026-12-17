# Voice model handoff

The voice model is Gradium TTS, running in the Voice worker (Cloudflare) and
reached through the official Gradium API. Configuration:

- `wrangler.toml` `[vars]` -> `TTS_PROVIDER = "gradium"`,
  `TTS_FALLBACK_PROVIDER = "google"`, `GRADIUM_VOICE_ID` (currently
  `OBGuDWadgJGq6KaG`, "Amr", an Egyptian Arabic catalog voice).
- Worker secret: `GRADIUM_API_KEY` (never in the repository).
- Fallback: Google TTS via `GOOGLE_TTS_API_KEY`.

## Before the first tenant subscription

The current `GRADIUM_VOICE_ID` is a catalog voice used for testing. Pick the
approved voice (any `ar-eg` voice from the Gradium catalog
`GET https://api.gradium.ai/api/voices/?include_catalog=true&language=ar` or a
Gradium Studio custom voice owned by Mizan) and update the one line in
`wrangler.toml`; no code change is needed.

Re-run the Egyptian Arabic evaluation when the voice changes:

```
GRADIUM_API_KEY=... npm run eval:gradium:ar -- --out <dir>
```

and have a human listen to the WAV files: the script measures latency,
duration and timestamp coverage, not dialect quality.
