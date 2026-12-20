// Focused verification for voice-call consent receipts: the recorded hash is
// the exact notice shown, a retry returns the same receipt, tenants cannot read
// each other's receipts, and no caller-identifying field is stored.
// Real migration-040 in in-memory SQLite and the real TypeScript module.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {memoryDb, bundleModule} from './security-helpers.mjs';

const {
  recordVoiceConsent, listVoiceConsentReceipts, getVoiceConsentReceipt,
  voiceNoticeText, VOICE_NOTICE_VERSION,
} = await bundleModule('src/lib/voice-consent.ts');
const {d1} = memoryDb();

const session = '11111111-1111-4111-8111-111111111111';
const receipt = await recordVoiceConsent(d1, {tenantSlug: 'alpha', sessionId: session, locale: 'ar-EG', source: 'embed'});
assert.match(receipt.id, /^vc_[0-9a-f-]{36}$/u);
assert.equal(receipt.notice_version, VOICE_NOTICE_VERSION);
assert.equal(receipt.notice_sha256, createHash('sha256').update(voiceNoticeText()).digest('hex'),
  'the receipt binds the exact notice text');
assert.equal(receipt.locale, 'ar-EG');
assert.equal(receipt.source, 'embed');
assert.equal(receipt.privacy_url, 'https://ai.mizanconsult.com/privacy');
assert.equal(receipt.terms_url, 'https://ai.mizanconsult.com/terms');

const row = await d1.prepare('SELECT * FROM voice_consent_receipts WHERE id = ?').bind(receipt.id).first();
assert.deepEqual(Object.keys(row).sort(), [
  'accepted_at', 'id', 'locale', 'notice_sha256', 'notice_version', 'privacy_url',
  'session_id', 'source', 'tenant_slug', 'terms_url',
], 'no IP address, user agent, phone or transcript is stored');

const retried = await recordVoiceConsent(d1, {tenantSlug: 'alpha', sessionId: session});
assert.equal(retried.id, receipt.id, 'a retry cannot create a second receipt for the same call');
assert.equal((await listVoiceConsentReceipts(d1, 'alpha')).length, 1);

assert.equal(await getVoiceConsentReceipt(d1, 'beta', receipt.id), null, 'receipts never cross tenants');
assert.equal((await listVoiceConsentReceipts(d1, 'beta')).length, 0);

const second = await recordVoiceConsent(d1, {
  tenantSlug: 'alpha', sessionId: '22222222-2222-4222-8222-222222222222',
  locale: '<script>alert(1)</script>', source: 'carrier-pigeon',
});
assert.equal(second.locale, 'ar', 'an invalid locale falls back instead of being stored');
assert.equal(second.source, 'web_call', 'an unknown channel falls back to the web call');

await assert.rejects(() => recordVoiceConsent(d1, {tenantSlug: '../x', sessionId: session}));
await assert.rejects(() => recordVoiceConsent(d1, {tenantSlug: 'alpha', sessionId: 'not-a-uuid'}));
assert.equal(await getVoiceConsentReceipt(d1, 'alpha', 'vc_not-a-receipt'), null);

console.log('voice consent receipts: ok');
