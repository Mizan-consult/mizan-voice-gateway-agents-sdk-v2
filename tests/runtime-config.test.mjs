import test from 'node:test';
import assert from 'node:assert/strict';
import {
  companyFeature, adminFeature, sessionFeature, voiceMetricsFeature, audioArchiveFeature,
  deviceTenantsFeature, retentionFeature, messengerPersonalFeature, runtimeDiagnostics, redactedEnvKeys,
} from '../src/lib/runtime-config.ts';

const core = {SESSION_SECRET: 's', CONTACT_ENC_KEY: 'k'};

test('company fleet reports configuration_required when executors are missing', () => {
  const status = companyFeature({COMPANY_OPERATIONS: 'enabled', ...core, DB: {}, AI: {}});
  assert.equal(status.state, 'configuration_required');
  assert.deepEqual(status.missing.sort(), ['COMPANY_CODE', 'COMPANY_PI', 'COMPANY_THINK']);
});

test('company fleet is available only with every executor bound', () => {
  const status = companyFeature({COMPANY_OPERATIONS: 'enabled', ...core, DB: {}, AI: {}, COMPANY_THINK: {}, COMPANY_PI: {}, COMPANY_CODE: {}});
  assert.equal(status.state, 'available');
  assert.equal(status.enabled, true);
});

test('company fleet is disabled when the switch is off', () => {
  assert.equal(companyFeature({COMPANY_OPERATIONS: 'disabled'}).state, 'disabled');
});

test('admin passkey is reported unavailable when unset', () => {
  assert.equal(adminFeature({}).state, 'unavailable');
  assert.equal(adminFeature({ADMIN_PASSKEY_HASH: 'h'}).state, 'available');
  assert.equal(sessionFeature({}).state, 'unavailable');
});

test('voice metrics and audio archive are optional configuration', () => {
  assert.equal(voiceMetricsFeature({}).state, 'configuration_required');
  assert.equal(voiceMetricsFeature({VOICE_METRICS: {}}).state, 'available');
  assert.equal(audioArchiveFeature({}).state, 'configuration_required');
  assert.equal(audioArchiveFeature({AUDIO_BUCKET: {}}).state, 'available');
});

test('device tenants default to mizan-hq and reject malformed lists', () => {
  assert.deepEqual(deviceTenantsFeature({}).tenants, ['mizan-hq']);
  assert.equal(deviceTenantsFeature({}).state, 'configuration_required');
  assert.deepEqual(deviceTenantsFeature({VOICE_DEVICE_TENANTS: 'mizan-hq, acme'}).tenants, ['mizan-hq', 'acme']);
  assert.equal(deviceTenantsFeature({VOICE_DEVICE_TENANTS: 'mizan-hq,acme'}).state, 'available');
  const invalid = deviceTenantsFeature({VOICE_DEVICE_TENANTS: 'Bad Slug'});
  assert.equal(invalid.state, 'failed');
  assert.deepEqual(invalid.tenants, ['mizan-hq']);
});

test('retention days are validated against the supported bounds', () => {
  assert.equal(retentionFeature({}).days, 180);
  assert.equal(retentionFeature({}).state, 'configuration_required');
  assert.equal(retentionFeature({MESSAGE_RETENTION_DAYS: '30'}).days, 30);
  assert.equal(retentionFeature({MESSAGE_RETENTION_DAYS: '30'}).state, 'available');
  assert.equal(retentionFeature({MESSAGE_RETENTION_DAYS: '1'}).state, 'failed');
  assert.equal(retentionFeature({MESSAGE_RETENTION_DAYS: 'abc'}).state, 'failed');
  assert.equal(retentionFeature({MESSAGE_RETENTION_DAYS: '99999'}).state, 'failed');
});

test('personal messenger needs the encryption and signing secrets', () => {
  assert.equal(messengerPersonalFeature({}).state, 'disabled');
  assert.equal(messengerPersonalFeature({MIZAN_MESSENGER_PERSONAL: 'enabled'}).state, 'unavailable');
  assert.equal(messengerPersonalFeature({MIZAN_MESSENGER_PERSONAL: 'enabled', ...core}).state, 'available');
});

test('diagnostics and secret summary never include secret values', () => {
  const env = {SESSION_SECRET: 'super-secret-value', CONTACT_ENC_KEY: 'enc-key-value', ADMIN_PASSKEY_HASH: 'hash-value'};
  const diagnostics = runtimeDiagnostics(env);
  const summary = redactedEnvKeys(env);
  const rendered = JSON.stringify({diagnostics, summary});
  assert.ok(!rendered.includes('super-secret-value'));
  assert.ok(!rendered.includes('enc-key-value'));
  assert.ok(!rendered.includes('hash-value'));
  assert.equal(summary.SESSION_SECRET, true);
  assert.equal(summary.DEEPGRAM_API_KEY, false);
});
