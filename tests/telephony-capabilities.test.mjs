// Telephony capability status report — provider-independent, no carrier needed.
// Run: node --import ./tests/ts-register.mjs --test tests/telephony-capabilities.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { reportTelephonyCapabilities, productionReadyCapabilities, blockedCapabilities, capabilityStatus, isProductionReady } from '../src/lib/telephony/capabilities.ts';

test('reportTelephonyCapabilities returns every capability with a real status', () => {
  const caps = reportTelephonyCapabilities();
  assert.ok(caps.length > 0);
  for (const c of caps) {
    assert.ok(typeof c.capability === 'string' && c.capability.length > 0);
    assert.ok(['implemented','lab-only','blocked-external','blocked-policy'].includes(c.status));
    assert.ok(typeof c.evidence === 'string' && c.evidence.length > 0);
    assert.ok(Boolean(c.tenantIsolated));
  }
});

test('provider-independent capabilities are implemented, not mocked', () => {
  const implemented = productionReadyCapabilities();
  assert.ok(implemented.includes('call_admission'));
  assert.ok(implemented.includes('call_rejection'));
  assert.ok(implemented.includes('call_termination'));
  assert.ok(implemented.includes('call_cleanup'));
  assert.ok(implemented.includes('human_handoff_decision'));
  assert.ok(implemented.includes('human_handoff_reason_recorded'));
  assert.ok(implemented.includes('human_handoff_destination_authorized'));
  assert.ok(implemented.includes('human_handoff_initiated'));
  assert.ok(implemented.includes('return_to_ai'));
  assert.ok(implemented.includes('callback_request_distinct_from_transfer'));
});

test('production PSTN/SIP capabilities are blocked externally, never claimed implemented', () => {
  const blocked = blockedCapabilities();
  const names = new Set(blocked.map((c) => c.capability));
  for (const c of ['live_pstn_ingress','sip_ingress','phone_number_provisioning','carrier_provider_failover','human_phone_transfer_bridge','caller_number_capture_at_ingress']) {
    assert.ok(names.has(c), c + ' should be blocked');
    const detail = capabilityStatus(c);
    assert.ok(detail.blocker, c + ' must name its external blocker');
    assert.ok(detail.blocker.length > 0);
  }
  assert.ok(!isProductionReady('live_pstn_ingress'));
  assert.ok(!isProductionReady('sip_ingress'));
  assert.ok(!isProductionReady('phone_number_provisioning'));
  assert.ok(isProductionReady('call_admission'));
});

test('blocked capabilities carry an external blocker and evidence', () => {
  for (const c of blockedCapabilities()) {
    assert.ok(c.blocker && c.blocker.length > 0, c.capability + ' must name a blocker');
    assert.ok(c.evidence && c.evidence.length > 0);
  }
});
