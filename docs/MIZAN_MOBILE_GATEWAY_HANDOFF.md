# Mizan Mobile Gateway handoff

## Scope

This pilot links an Android SIM to the existing Mizan Voice Worker. It uses the upstream GPL Android gateway (v0.4.3 ancestry), Android Telecom and Shizuku. The `mizan` Android flavor has package ID `io.github.sparkcyf.voicesipagent.mizan`. The `sip` flavor retains the upstream SIP path and package ID. Root, a SIP carrier and an additional media server are unnecessary for the Mizan path.

## Android build

On Linux install a compatible JDK (25 was used in Codespaces), Android SDK command-line tools, build tools, NDK, Git, make, C/C++ tools and SWIG 4.3.1. Install Android platform 37.0 and build tools 36.0.0 with SDK Manager. The Gradle 9.6.0 wrapper and AGP version come from the checkout. Set `ANDROID_HOME` to your SDK and accept the Android SDK licenses. From the Android repository:

```sh
sdkmanager 'platforms;android-37.0' 'build-tools;36.0.0' 'build-tools;37.0.0' 'ndk;28.2.13676358' platform-tools
ABIS=arm64-v8a APP_PLATFORM=android-30 sip-pjsua2/native/build-pjsua2.sh
./gradlew :sip:test :gateway:test :app:assembleMizanDebug
apksigner verify --print-certs app/build/outputs/apk/mizan/debug/app-mizan-debug.apk
```

The debug APK is signed by Gradle for test installation. Persistent updates or public distribution require a release key. Build with `:app:assembleMizanRelease` and the existing `vsa.signing.*` Gradle properties; keep signing material outside the repository. Preserve `LICENSE` and `THIRD_PARTY_NOTICES.md`. Publish matching Android source, dependency notices, build scripts and the corresponding source for the shipped GPL components and patches alongside any distributed binary. The shared native SIP module is still packaged in this debug build.

## Worker pilot and enrollment

The original PR #91 parallel registry is archived at `archive/pr91-original-mobile-gateway-c23d1c3`. This reconciled branch uses the existing `voice_devices`, `voice_device_nonces` and `voice_device_events` schema from main and #92/#94. Do not apply the archived migration-015 or create mobile_gateway_* tables.

Current verification commands are `npm run typecheck`, `npm run build`, and focused tests such as `node --import ./tests/ts-register.mjs --test tests/test-call-cycle.test.mjs tests/security-voice-devices.test.mjs`. The historical `test:voice-devices`, `test:call-cleanup`, `test:hardening`, `test:browser` and `release:gate` scripts are retired and not present in the current `package.json`. See [Dummy test-call cycle](CALL_CYCLE.md) for the end-to-end flow, explicit `completed` / `failed` / `callback` / `transfer` classification, and exact proof-test coverage. Configure the existing `VOICE_DEVICE_TENANTS` allowlist; the current implementation defaults to its pilot tenant when no nonempty list is configured. Do not treat an empty value as disabling all enrollment. Use the same HTTPS origin for control requests and WebSocket tickets. No ADB or shell listener is part of the application.

1. As the current authorized tenant administrator, open **أجهزة بوابة ميزان** in the tenant portal and create credentials. The existing route is `/api/client/voice-devices`. Copy the HTTPS origin, device ID and one-time displayed secret into the application.
2. Install the Android APK. Start Shizuku locally, grant the app permission and set **Advanced settings → Call access → Default dialer**, **Audio method → Direct Telephony**, and **Mute earpiece → off** for the reported HONOR X6c configuration. Save credentials with takeover off.
3. Enable takeover only for an authorized, non-sensitive test call. Check Mizan connection, Shizuku and audio access. If testing local loopback, disable it before testing the actual gateway.
4. Verify both voice directions, Egyptian Arabic, tenant isolation, revoked credentials, failure before answer, hangup during setup, network interruption, ordinary ringing and dialer restoration.

## Wire and lifecycle

- Android captures signed mono PCM16 in 20 ms frames (8 kHz for this Mizan edition). The upstream Telecom capture clock drives both directions through `MediaBridge`. Android resamples to 16 kHz little-endian PCM for each uplink binary WebSocket message.
- Device control requests to `/api/voice/device/{heartbeat,call,end,event}` use a per-device bearer secret and HMAC-SHA256 over `mizan-device-v1\nMETHOD\nPATH\nTIMESTAMP\nNONCE\nSHA256(body)` using the exact UTF-8 body bytes. The Worker validates freshness and atomically consumes the nonce. D1 stores a digest of the random 256-bit secret. Enrollment, rotation and revocation require current tenant-admin membership. The signed request never selects the tenant. Rotation changes a version bound to pending tickets. A successful heartbeat gives device health; it does not guarantee a future call will be admitted.
- A signed mobile reservation reuses D1 capacity, billing and the existing short-lived single-use voice ticket. The device opens an outbound WSS session at `/agents/mizan-voice-agent/{slug}?session_id=…&call_token=…`. Mobile tickets include device identity and credential version and are checked on claim. D1 permits one concurrent session per device and applies its existing tenant caps. The browser cookie-protected API keeps its own reservation path.
- `audio_format` declares linear16. For mobile, `status: ready` waits for recognition readiness. Telecom answers only after that message. If reservation, socket or readiness fails before answer, Android releases bridge ownership and leaves the call ringing in the phone UI. A connection failure after answer can end that call. A later call can establish a new session after heartbeat recovery.
- Downlink binary frames are standalone PCM WAV containers for streamed speech (commonly 24 kHz) or buffered MP3. The advertised status format is advisory. Android parses WAV, decodes MP3 access units with MediaExtractor/MediaCodec, resamples to the cellular rate, and drains bounded audio on the modem clock. Uplink queue and socket backlog have fixed caps. A local speech threshold can send `interrupt_audio` and discard buffered output; physical echo and threshold behavior require measurement.
- The existing agent handles claimed-session close and usage settlement. Device `end` releases an unclaimed reservation without closing a claimed WebSocket lease. The existing scheduled cleanup bounds lost close events. Session IDs, event IDs and usage settlement are idempotent. Device event data excludes caller numbers and audio. The cellular mode disables browser contact forms and skips transcript recording and learning evaluation for its calls.
- Human intervention is a tenant-authenticated dashboard event that an operator can acknowledge. Any callback is manual using separately authorized contact information or the handset's call history. There is no live transfer, automated dial-out or contact collection. Missed calls are Telecom-observed events received while the app is online. An offline phone can miss events, and transport labels report Android validation rather than measured media quality.

## Recovery

Turn off Takeover and let any active call end. The app attempts to restore the previous dialer. If needed use its **Choose dialer in Settings** action to select the original Phone app. After reboot, restart non-root Shizuku as Android permits and reopen the gateway. If a device is lost, revoke it in the portal. Revoke and rotation block pending and future admissions; already connected calls can finish. Explicitly revoke the pilot device or roll back the authorized Worker release. Do not assume removing the allowlist disables the default pilot tenant. Leave additive D1 tables intact for audit history. No production deployment is needed to review these source changes.

## Physical acceptance gate

Upstream two-way loopback on the HONOR X6c (Android 15, Orange Egypt, Shizuku 13.6) is prior device evidence supplied by the operator. It covers the upstream build only. For this edition, outgoing and incoming sound, Egyptian Arabic playback, echo, hangup cleanup, network transition, failure-before-answer and restoration need a physical phone and an authorized deployed test Worker. The integration test uses the actual Worker router with isolated SQLite D1 and a mocked WebSocket upgrade. It does not use live AI providers.

## Reconciliation evidence (2026-12-06)

- #92 merged into main; #93 booking, notification and Zoho corrections retained.
- #94 at `8980c2522ca36373c4ba962625c1e1b8872c1448` passed local TypeScript, 18 voice-device test groups, private-contact fixture, browser acceptance (mocked providers) and embedded asset checks in the Codespace. These are recorded results from the preceding review, not new execution on this reconciliation branch.
- Existing portal supports enrollment, rotation, revocation, heartbeat/audio readiness and persistent callback review. Network quality and active-session metadata are provided by the existing API; their full dashboard presentation remains a UI follow-up.
- Original #91 device request signature and Android protocol are retained through the compatible registry. Old portal routes and old SQL are intentionally superseded. The original source and test history are preserved in the archive branch.
- Full release gate result and physical Android call acceptance have not been verified for this revision. No production deployment, database migration or real customer call was performed during reconciliation.
- Owner wants production-only deployment after successful checks; do not create another preview Worker.
