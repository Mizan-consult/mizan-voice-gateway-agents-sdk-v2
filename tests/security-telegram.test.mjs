// Focused regression: the Telegram webhook must validate its secret in
// constant time, reject oversized/invalid payloads before use, and keep
// accepting legitimate updates.
import assert from 'node:assert/strict';
import {bundleModule} from './security-helpers.mjs';

const {telegramSecretOk, readTelegramUpdate, parseTelegramUpdate, telegramSecret} = await bundleModule('src/lib/telegram.ts');
const env = {TELEGRAM_WEBHOOK_SECRET: 'abc-DEF_123'};
const post = (body, headers = {}) => new Request('https://voice.example.test/webhooks/telegram', {method: 'POST', body, headers});

assert.equal(telegramSecret(env), 'abc-DEF_123');
assert.equal(telegramSecret({TELEGRAM_WEBHOOK_SECRET: 'a b/c?d'}), 'abcd');
assert.equal(telegramSecretOk(post('{}', {'X-Telegram-Bot-Api-Secret-Token': 'abc-DEF_123'}), env), true);
assert.equal(telegramSecretOk(post('{}', {'X-Telegram-Bot-Api-Secret-Token': 'abc-DEF_124'}), env), false);
assert.equal(telegramSecretOk(post('{}'), env), false);
assert.equal(telegramSecretOk(post('{}', {'X-Telegram-Bot-Api-Secret-Token': 'a'.repeat(500)}), env), false);
assert.equal(telegramSecretOk(post('{}', {'X-Telegram-Bot-Api-Secret-Token': 'anything'}), {TELEGRAM_WEBHOOK_SECRET: ''}), false);

const update = {update_id: 1, message: {message_id: 2, from: {id: 42, is_bot: false}, chat: {id: 42, type: 'private'}, text: ' إزيك '}};
assert.deepEqual(await readTelegramUpdate(post(JSON.stringify(update))), {chatId: '42', text: 'إزيك', privateSender: '42'});
assert.equal(await readTelegramUpdate(post(JSON.stringify({update_id: 3, edited_message: {}}))), null);
assert.equal(parseTelegramUpdate({update_id: 1, message: {chat: {id: 42, type: 'private'}, from: {id: 42}, text: 'x'.repeat(4097)}}), null);
assert.equal(parseTelegramUpdate({update_id: 1, message: {chat: {id: 'not-a-chat'}, text: 'hi'}}), null);
assert.equal(parseTelegramUpdate({update_id: 1, message: {chat: {id: 42, type: 'group'}, from: {id: 42}, text: 'hi'}})?.privateSender, null);
assert.equal(parseTelegramUpdate({update_id: 1, message: {chat: {id: 42, type: 'private'}, from: {id: 42, is_bot: true}, text: 'hi'}})?.privateSender, null);

await assert.rejects(readTelegramUpdate(post('{not json')), error => error.status === 400);
await assert.rejects(readTelegramUpdate(post(JSON.stringify({message: update.message}))), error => error.status === 400);
await assert.rejects(readTelegramUpdate(post(JSON.stringify({update_id: 1, message: update.message, padding: 'x'.repeat(5000)})), 100),
  error => error.status === 413);

console.log('telegram webhook security: ok');
