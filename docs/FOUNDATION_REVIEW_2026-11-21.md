# Voice foundation review — 2026-11-21

Baseline: `7efb0bf63b0d3e40b5657c4e157ec8d4911dbe3b`.
Branch: `work/mizan-voice-foundation-20261121`.

## Findings and change

The baseline clip test fails locally and in GitHub Actions run `44908161369`:
`matchClipSlug` returns `s01_t3`, but the expected canonical group is `s01`.
Identical text from later takes overwrote the group's lookup key. That also
prevented the loader from finding the full alternate pool. Matching now uses base
groups, preserving the existing shared s15/c05 pool.

The old no-repeat regression selected the same deterministic take three times
before updating the played set. The test now records each selection immediately.
Loader tests also play all three variants, then check live-synthesis fallback.

The registry claimed 71 files but only 70 WAV files exist in Git. `s20.wav` is
missing. Its entry is removed from the available recording list and stock prompt.
Every registered file is now checked against the complete WAV directory.

HQ recordings describe Mizan's services. Their loader previously ran for every
tenant. It now requires `mizan-hq` before any asset read. The current ASSETS binding
is required; a preview cannot fall back to the production domain for recordings.
An unavailable binding/file returns null so the existing live TTS path can run.

## Verification

| Command | Result |
|---|---|
| `npm ci --no-audit --no-fund` | PASS |
| Baseline `node tests/clip-library.test.mjs` | FAIL, reproduced `s01_t3 !== s01` |
| Updated `node tests/clip-library.test.mjs` | PASS, all 70 assets, canonical groups, rotation, isolation, failure/retry and fallback |
| `env OTEL_TRACES_SAMPLER=always_on npm run release:gate` | PASS: TypeScript, complete configured regression suite, asset sync and Wrangler dry-run bundle |
| `git diff --check` | PASS |
| `npm run test:browser` | BLOCKED locally: Playwright Chromium is absent; browser download returns HTTP 403. The installed system Chromium also cannot launch because the environment denies its socket operation. Browser acceptance must pass in CI. |

The host injects `OTEL_TRACES_SAMPLER=parentbased_traceidratio` with a 0.01 ratio.
The first unmodified gate attempt failed its tracing test because expected test
spans were not sampled. Explicit always-on sampling for the test invocation
restored deterministic span capture. No tracing production behavior was changed.

The gate includes mocked providers and SQLite fixtures, not a real Cloudflare
voice call. Its bundle uses temporary isolated fixture IDs and does not deploy.
SIP and payment integrations remain disabled in the release configuration.

## Remaining work

See [the prioritized expansion backlog](PRODUCT_EXPANSION_2026-11-21.md).
Voice listening approval, streaming, first-audio p50/p95, complete operator UI,
OAuth lifecycle, live bookings, CRM synchronization, payment collection and the
PBX audio bridge are not implemented or proven by this patch. No main push,
production deployment, live provider call, database migration or external
customer notification is performed here.
