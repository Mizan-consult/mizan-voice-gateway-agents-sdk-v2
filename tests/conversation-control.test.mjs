// Focused verification for conversation control: language switching only on a
// real request, Egyptian-Arabic dialect signal, refusal to speak an unconfirmed
// booking as confirmed, and smart-turn assisting only when confident and only
// for the turn it was asked about.
import test from 'node:test';
import assert from 'node:assert/strict';
import {bundleModule} from './security-helpers.mjs';

const {requestedVoiceLanguage, detectNonEgyptian, guardUnconfirmedBookingClaim} =
  await bundleModule('src/lib/conversation-manager/guard.ts');
const {SmartTurnDetector} = await bundleModule('src/lib/smart-turn.ts');

test('the call language changes only on a language request, not a mention', () => {
  assert.deepEqual(requestedVoiceLanguage('اتكلم انجليزي'), {language: 'en', standalone: true});
  assert.deepEqual(requestedVoiceLanguage('speak English please'), {language: 'en', standalone: true});
  assert.deepEqual(requestedVoiceLanguage('ممكن نتكلم عربي'), {language: 'ar', standalone: true});
  const mixed = requestedVoiceLanguage('speak English and tell me the price');
  assert.equal(mixed.language, 'en');
  assert.equal(mixed.standalone, false, 'a request with more to say is not a whole turn');
  assert.equal(requestedVoiceLanguage('هل تتكلم انجليزي؟'), undefined, 'a question does not switch language');
  assert.equal(requestedVoiceLanguage('hello'), undefined);
});

test('the dialect guard flags MSA and Gulf phrasing but not Egyptian', () => {
  assert.deepEqual(detectNonEgyptian('أهلاً يا فندم، إزيك؟ تحب أحجزلك ميعاد؟'), []);
  assert.ok(detectNonEgyptian('سوف أقوم بمساعدتك، يرجى الانتظار').length >= 2);
  assert.ok(detectNonEgyptian('شلونك؟ وش تبي؟').length >= 1);
});

test('an unconfirmed booking is never spoken as confirmed', () => {
  assert.equal(guardUnconfirmedBookingClaim('تم حجز الموعد بنجاح', false, 'ar', false), 'لسه مفيش طلب موعد اتسجل.');
  assert.equal(guardUnconfirmedBookingClaim('تم حجز الموعد بنجاح', false, 'ar', true), 'طلب الموعد اتسجل، ولسه محتاج تأكيد من المنشأة.');
  assert.equal(guardUnconfirmedBookingClaim('your appointment is confirmed', false, 'en', false), 'An appointment has not been recorded yet.');
  assert.equal(guardUnconfirmedBookingClaim('الميعاد بكرة الساعة عشرة', false, 'ar', false), 'الميعاد بكرة الساعة عشرة');
  assert.equal(guardUnconfirmedBookingClaim('تم حجز الموعد', true, 'ar', false), 'تم حجز الموعد');
});

const speech = new Uint8Array(96_000);
const pause = new Uint8Array(6_000);

async function runTurn(mode, prediction, resetWhilePredicting = false) {
  const reports = [];
  let finalized = 0;
  const detector = new SmartTurnDetector(mode, async () => {
    if (resetWhilePredicting) detector.reset();
    return prediction;
  }, () => { finalized += 1; return true; }, report => reports.push(report));
  await detector.accept(speech, 0.2);
  const pending = detector.accept(pause, 0);
  if (pending) await pending;
  return {reports, finalized};
}

test('smart turn assists only when confident, and never for a stale turn', async () => {
  const assisted = await runTurn('assist', {is_complete: true, probability: 0.95});
  assert.equal(assisted.finalized, 1);
  assert.equal(assisted.reports[0].outcome, 'assisted');

  const unsure = await runTurn('assist', {is_complete: true, probability: 0.5});
  assert.equal(unsure.finalized, 0, 'low confidence never ends the caller turn');
  assert.equal(unsure.reports[0].outcome, 'complete');

  const shadow = await runTurn('shadow', {is_complete: true, probability: 0.99});
  assert.equal(shadow.finalized, 0, 'shadow mode changes nothing');
  assert.equal(shadow.reports[0].outcome, 'complete');

  const stale = await runTurn('assist', {is_complete: true, probability: 0.99}, true);
  assert.equal(stale.finalized, 0, 'a prediction that arrives after a reset is ignored');
  assert.equal(stale.reports[0].outcome, 'stale');
});
