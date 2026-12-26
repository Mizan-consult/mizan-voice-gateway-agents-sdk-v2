# Conversation control: what the code does and what has been measured

Review date: 2026-12-19. This is a code-and-evidence review, not a voice-quality
claim. No live STT, LLM or TTS provider call was made while writing it: this
environment has no provider credentials. Where a control exists but was not
measured, it says so.

No "Prompt 5" measurement artifact was found in this repository. The evidence
that does exist here is: the Egyptian Arabic TTS evaluation harness
(`scripts/eval-gradium-arabic.mjs`, which measures TTS latency and timestamp
coverage, not dialogue), per-call first-audio metrics stored in D1, and the
bounded-reconnect regression test. Nothing below treats an assumption as a
measurement.

## Controls

| Area | Implementation | Where | Evidence |
| --- | --- | --- | --- |
| Egyptian Arabic default | Persona and voice prompts lead in Egyptian Arabic; English only on request | `src/agent.ts`, `src/lib/mizan-persona.ts` | Code inspection; prompt text is model-facing |
| Dialect consistency signal | `detectNonEgyptian` counts MSA/other-dialect markers per reply into call metrics | `src/lib/conversation-manager/guard.ts` | `tests/conversation-control.test.mjs` (MSA and Gulf flagged, Egyptian clean) |
| Dialect detector false positive | Phrase matching now uses Arabic word boundaries, so "أهلاً" is no longer read as Levantine "هلأ" | `src/lib/conversation-manager/guard.ts` | Same test |
| Speech cleanup | Honorific/title policy, MSA filler removal, markdown and stage-direction stripping before TTS | `sanitizeForSpeechWithViolations` in `guard.ts` | Code inspection; no model call |
| Language switching | Only an explicit request ("اتكلم انجليزي", "speak English") switches; a question or mention does not; the choice persists across turns | `requestedVoiceLanguage` in `guard.ts`, `src/agent.ts` | `tests/conversation-control.test.mjs` |
| End of utterance | Deepgram endpointing 200 ms, `utterance_end_ms` 1000 ms fallback | `src/agent.ts` (Deepgram config), `src/lib/deepgram-stt.ts` | Code inspection; 200 ms is a configured value, not a measured optimum |
| Smart-turn | Workers AI smart-turn v2 can run in shadow or assist, and is inert unless `SMART_TURN_MODE` and the tenant match; shipped `wrangler.toml` value is `off` | `src/lib/smart-turn.ts`, `wrangler.toml` | `tests/conversation-control.test.mjs` (assist only when confident, never after reset) |
| Overlapping speech | A final transcript that arrives while a turn is processing is queued (bounded) and handled after, not discarded; caller audio is not sent while the agent speaks unless the break-in gate is on | `FinalTranscriptQueue`, `src/agent.ts` | Code inspection; queue behaviour has no live measurement |
| Barge-in | Explicit interrupt control aborts generation/TTS; optional caller break-in gate keeps ~0.5 s of pre-speech audio (`?gate=1`, off by default because of echo leak) | `src/agent.ts`, call page in `src/index.ts` | Code inspection; gate remains opt-in |
| Noise handling | Browser echo cancellation, noise suppression and AGC are requested; Deepgram VAD events and a minimum-speech threshold gate the smart-turn sample | `src/index.ts`, `src/lib/deepgram-stt.ts`, `src/lib/smart-turn.ts` | Code inspection; no acoustic measurement |
| Provider outage | STT reconnects three times with backoff, then reports unavailable once; TTS falls back to the configured provider; LLM has a primary and a fallback | `src/lib/deepgram-stt.ts`, `src/agent.ts` | `tests/deepgram-reconnect.test.mjs` |
| Truthful turn outcome | An unconfirmed booking is never spoken as confirmed; a failed action is reported as failed | `guardUnconfirmedBookingClaim`, `src/agent.ts` | `tests/conversation-control.test.mjs` |
| Text alternative | Agent and caller turns are shown in a live transcript; a typed turn enters the same pipeline as a final transcript | call page in `src/index.ts`, `src/agent.ts` | `tests/ui-static.test.mjs`; no browser test |

## What is a measured result

- `tests/deepgram-reconnect.test.mjs`: a transient connect failure reconnects
  and reports connected again; three failed reconnects report unavailable
  exactly once and stop; `close()` cancels a pending reconnect.
- `tests/conversation-control.test.mjs`: language requests, dialect signals,
  unconfirmed-booking guard and smart-turn decision logic.
- Per-call `turn_to_first_audio_ms` and related metrics are stored by the
  running service and reported in the dashboard; no values from real calls were
  available for this review.

## What is not measured

- Word error rate, end-of-utterance false cuts and barge-in success for Egyptian
  Arabic on real calls.
- Whether 200 ms endpointing is the best value for Egyptian Arabic. The comment
  in `src/agent.ts` already says it is the first number to restore if callers
  report half-answered questions.
- Smart-turn reliability: it logs only in shadow mode and is off in the
  shipped configuration. Enabling `assist` without shadow evidence could cut
  callers off mid-sentence.
- Latency or quality of any TTS/LLM provider in this environment.

## Recommended next measurements (need real calls and credentials)

1. Run smart-turn in `shadow` for a sample of Egyptian Arabic calls and compare
   its "complete" decisions with the Deepgram endpointing outcome before ever
   enabling `assist`.
2. Record false-cut rate and per-turn latency at endpointing 150/200/300 ms.
3. Measure barge-in: how often a caller's first words are lost without the gate,
   and how often the gate self-interrupts on speaker echo.
4. Re-run the dialect signal on a labelled sample and treat it as a metric, not
   a gate.
