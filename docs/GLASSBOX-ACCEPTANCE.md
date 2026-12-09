# Glass Box acceptance follow-up
Owner clarification (2026-12-09): caller record is redacted transcript, no caller microphone recording. Optionally retain original outgoing TTS frames of Mizan only; never regenerate audio. Capture after WebSocket send, not proof of actual listener playback. No provider changes.
- Customer-approved local business outputs only, with explicit 19-role eligibility, tenant scope, PII redaction, and external publication receipt kept separate.
- Projects owner_business_actions from #112, grouped by call/service; authoritative current provider receipt and same revision, with attempts separate from completed operations. No external write changes.
- Customer integration UI is status-only; administration owns configuration.
- Voice events explicitly local-1 with tenant_slug; no shared export until canonical identity mapping.
- Existing migration-020 and Intelligence migration-021 remain unchanged. Migration-022 is now an optional TTS-only policy/index, not full-call recording. No production deletion or mutation.
- Remaining: authenticated tenant A/B and call-to-delivery verification, canonical mapping, transcript retention/rights review, deployment readiness after owner resumes builds. No new paid resources or retired tests.

Optional TTS archive: defaults off without tenant opt-in and existing AUDIO_BUCKET. No bucket binding added or resource created. Captures supported WAV frames or buffered ElevenLabs MP3, skips library clips, unsupported formats and oversized parts; caps 2 MiB per speech part and 32 indexed parts per call. Seven-day retention chosen as conservative default; disabling policy blocks retrieval and scheduled cleanup removes clips. Only tenant admin download, no caller input. Admin policy enablement must follow documented notice/lawful basis and review of TTS content sensitivity; no enable UI or production activation provided. No authenticated runtime/build verification. Device-native speech outside server TTS not covered.
