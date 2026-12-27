/**
 * Telephony capability status report.
 *
 * Provider-independent: every entry is backed by real code in this package,
 * never by mocked or claimed carrier connectivity. Capabilities that require
 * a live carrier/SIP integration are marked blocked-external (or blocked-policy
 * where product policy decides they are not a Mizan requirement) with the
 * exact external blocker named.
 *
 * The telephony media adapter (`src/lib/telephony/adapter.ts`) and trusted-PBX
 * router (`src/lib/telephony/routing.ts`) remain lab-only BYON components and
 * are NOT counted as production telephony.
 */
export type TelephonyCapabilityStatus = 'implemented' | 'lab-only' | 'blocked-external' | 'blocked-policy';

export interface TelephonyCapability {
  capability: string;
  status: TelephonyCapabilityStatus;
  /** Code reference backing the claim (never a claimed carrier result). */
  evidence: string;
  /** External dependency still required when status is not 'implemented'. */
  blocker?: string;
  tenantIsolated: boolean;
}

export const TELEPHONY_CAPABILITIES: TelephonyCapability[] = [
  // ------------------------------------------------------------------
  // Call admission & rejection — provider-independent, implemented.
  // ------------------------------------------------------------------
  {
    capability: 'call_admission',
    status: 'implemented',
    evidence: 'src/lib/voice-access.ts reserveVoiceCall — atomic D1 capacity/entitlement check inside a single serializing statement; issues a signed single-use call ticket.',
    tenantIsolated: true,
  },
  {
    capability: 'call_rejection',
    status: 'implemented',
    evidence: 'src/lib/voice-access.ts reserveVoiceCall refusal (returns null when counters/entitlements refuse) plus voiceAdmissionDiagnostics, which names the refusing counter; src/index.ts /api/voice/token answers 409 on refusal.',
    tenantIsolated: true,
  },
  // ------------------------------------------------------------------
  // Call termination & cleanup — provider-independent, implemented.
  // ------------------------------------------------------------------
  {
    capability: 'call_termination',
    status: 'implemented',
    evidence: 'src/lib/voice-access.ts releaseVoiceCall — closes the admission, marks the call session completed, and runs usage settlement; src/agent.ts onClose performs the same settlement on WS close.',
    tenantIsolated: true,
  },
  {
    capability: 'call_cleanup',
    status: 'implemented',
    evidence: 'src/lib/voice-access.ts cleanupVoiceCalls — abandons stale active sessions, closes expired admissions, settles unstarted reservations to zero, and purges closed admissions older than one day.',
    tenantIsolated: true,
  },
  // ------------------------------------------------------------------
  // Human handoff lifecycle — decision/reason/destination/initiate are
  // provider-independent and implemented; carrier-leg completion is blocked.
  // ------------------------------------------------------------------
  {
    capability: 'human_handoff_decision',
    status: 'implemented',
    evidence: 'src/lib/conversation-manager/manager.ts transfer_to_human tool plus markHandoff; emergency override (REG-06, ambulance 123) in src/agent.ts respondToTranscript.',
    tenantIsolated: true,
  },
  {
    capability: 'human_handoff_reason_recorded',
    status: 'implemented',
    evidence: 'src/lib/conversation-manager/manager.ts Session.handoff.reason; src/agent.ts persists the escalation target in call_operations, handed_off on call_sessions, and the reason in the call outcome endReason.',
    tenantIsolated: true,
  },
  {
    capability: 'human_handoff_destination_authorized',
    status: 'implemented',
    evidence: 'src/agent.ts loads escalation_phone from tenant_voice_config.escalation_phone and validates it before use as the handoff target.',
    tenantIsolated: true,
  },
  {
    capability: 'human_handoff_initiated',
    status: 'implemented',
    evidence: 'src/agent.ts sends {type:\"handoff\",status:\"human_required\",target,auto_dial:false} to the caller and records call_operations/call_sessions.handed_off.',
    tenantIsolated: true,
  },
  {
    capability: 'human_handoff_outcome_verified',
    status: 'implemented',
    evidence: 'src/lib/telephony/handoff.ts plus call_handoff_events records provider-verifiable stages (transfer_initiated, returned_to_ai). Carrier-leg completion (human_connected / transfer_failed) requires an authenticated bridge and is not claimed here.',
    blocker: 'human_connected / transfer_failed outcomes require an authenticated carrier/SIP media bridge (not present).',
    tenantIsolated: true,
  },
  {
    capability: 'callback_request_distinct_from_transfer',
    status: 'implemented',
    evidence: 'src/lib/telephony/handoff.ts isCallbackStage / isTransferStage keep callback_requested/callback_completed strictly separate from transfer_requested/transfer_initiated/human_connected/transfer_failed; a callback is never reported as a completed transfer.',
    tenantIsolated: true,
  },
  {
    capability: 'return_to_ai',
    status: 'implemented',
    evidence: 'src/agent.ts syncOperations ai_resumed path — when the hold clears, aiPaused flips back off, STT restarts, and {type:\"handoff\",status:\"ai_resumed\"} is sent; call infrastructure permitting, the AI resumes the call.',
    tenantIsolated: true,
  },
  // ------------------------------------------------------------------
  // Production PSTN/SIP — blocked externally (no carrier credentials).
  // ------------------------------------------------------------------
  {
    capability: 'live_pstn_ingress',
    status: 'blocked-external',
    evidence: 'No carrier DID or PSTN termination contract is configured; src/lib/telephony/adapter.ts is a lab-only media boundary, not a carrier ingress.',
    blocker: 'Carrier account, DID phone number, and SIP/PSTN termination credentials are required before live PSTN calls can ingress.',
    tenantIsolated: true,
  },
  {
    capability: 'sip_ingress',
    status: 'blocked-external',
    evidence: 'No SIP REGISTER/INVITE endpoint exists; Workers are not SIP/RTP UDP endpoints (DECISIONS D-006, D-011). src/lib/telephony/routing.ts is trusted-PBX lab routing only, not SIP authentication.',
    blocker: 'A separate authenticated SIP/RTP gateway outside the Worker, plus carrier/SIP credentials, is required.',
    tenantIsolated: true,
  },
  {
    capability: 'phone_number_provisioning',
    status: 'blocked-policy',
    evidence: 'DECISIONS D-005: Bring Your Own Number only; phone-number provisioning is not a Mizan requirement.',
    blocker: 'Product policy (BYON only); not a Mizan requirement. No number sales or live carrier provisioning is implemented.',
    tenantIsolated: true,
  },
  {
    capability: 'carrier_provider_failover',
    status: 'blocked-external',
    evidence: 'No carrier integration exists to fail over between.',
    blocker: 'At least two carrier/SIP provider integrations with credentials are required before failover can be implemented.',
    tenantIsolated: true,
  },
  {
    capability: 'human_phone_transfer_bridge',
    status: 'blocked-external',
    evidence: 'transfer_to_human marks the session and notifies the client, but no audio bridge to a human phone line exists (OPERATIONS_UPGRADE explicitly: no telephone transfer or human audio channel is claimed).',
    blocker: 'An authenticated carrier/SIP bridge capable of transferring the live media leg is required.',
    tenantIsolated: true,
  },
  {
    capability: 'caller_number_capture_at_ingress',
    status: 'blocked-external',
    evidence: 'No PSTN/SIP ingress leg exists to capture caller number from; admission keys on an IP-derived voice key, not caller ID.',
    blocker: 'Live carrier ingress with caller ID / ANI is required before caller number capture at ingress is meaningful.',
    tenantIsolated: true,
  },
];

export function reportTelephonyCapabilities(): TelephonyCapability[] {
  return structuredClone(TELEPHONY_CAPABILITIES);
}

export function capabilityStatus(capability: string): TelephonyCapability | undefined {
  return TELEPHONY_CAPABILITIES.find((c) => c.capability === capability);
}

export function productionReadyCapabilities(): string[] {
  return TELEPHONY_CAPABILITIES.filter((c) => c.status === 'implemented').map((c) => c.capability);
}

export function blockedCapabilities(): TelephonyCapability[] {
  return TELEPHONY_CAPABILITIES.filter((c) => c.status !== 'implemented');
}

export function isProductionReady(capability: string): boolean {
  const c = capabilityStatus(capability);
  return c != null && c.status === 'implemented';
}
