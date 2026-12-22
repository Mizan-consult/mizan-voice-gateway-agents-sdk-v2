// Focused verification for the future-promise guard.
// Run: node --import ./tests/ts-register.mjs --test tests/guard-future-promise.test.mjs
//
// The defect: the agent promised future execution ("I'll do it and get back to
// you") with nothing queued, so nothing ever came back. The guard must replace
// that promise with a proposal, while leaving ordinary conversation alone.
import test from "node:test";
import assert from "node:assert/strict";
import { guardUnconfirmedActionClaim } from "../src/lib/conversation-manager/guard.ts";

const noAction = { actionConfirmed: false, hasValidPhone: false };

test("an unqueued future promise becomes a proposal, not a promise", () => {
  const arabic = guardUnconfirmedActionClaim("تمام، هنفذ الطلب وأرجعلك بالنتيجة.", noAction);
  assert.equal(arabic.blockedClaim, true);
  assert.doesNotMatch(arabic.text, /وأرجعلك|هنفذ/u);
  assert.match(arabic.text, /موافقة/u);

  const english = guardUnconfirmedActionClaim("Sure, I'll handle it and get back to you.", { ...noAction, language: "en" });
  assert.equal(english.blockedClaim, true);
  assert.doesNotMatch(english.text, /get back to you/i);

  // A promise hidden behind an ordinary sentence is still caught.
  const mixed = guardUnconfirmedActionClaim("هجهز الفواتير وأبعتلك النتيجة بكرة", noAction);
  assert.equal(mixed.blockedClaim, true);
});

test("ordinary conversation and confirmed actions are untouched", () => {
  const hello = "أهلاً بيك، أقدر أساعدك في إيه النهاردة؟";
  assert.deepEqual(guardUnconfirmedActionClaim(hello, noAction), { text: hello, blockedClaim: false });

  const confirmed = "هنفذ الطلب وأرجعلك بالنتيجة.";
  assert.equal(guardUnconfirmedActionClaim(confirmed, { actionConfirmed: true, hasValidPhone: true }).blockedClaim, false);
});
