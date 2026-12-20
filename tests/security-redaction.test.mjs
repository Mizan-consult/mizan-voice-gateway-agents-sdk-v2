// Focused regression for the central PII redaction (src/lib/crypto.ts).
// Every sensitive family the product relies on must be removed before
// storage, logs, traces and tool delegation, while ordinary numbers survive.
import assert from 'node:assert/strict';
import {redactPII} from '../src/lib/crypto.ts';

const sensitive = [
  ['01012345678', '[رقم موبايل]'],
  ['+20 101 234 5678', '[رقم موبايل]'],
  ['00201012345678', '[رقم موبايل]'],
  ['٠١٠١٢٣٤٥٦٧٨', '[رقم موبايل]'],
  ['0223456789', '[رقم هاتف]'],
  ['+1 (415) 555-2671', '[رقم هاتف]'],
  ['+44 20 7946 0958', '[رقم هاتف]'],
  ['0044 20 7946 0958', '[رقم هاتف]'],
  ['user.name+tag@example.co.uk', '[بريد إلكتروني]'],
  ['29801011234567', '[رقم قومي]'],
  ['298 01 01 12345 67', '[رقم قومي]'],
  ['passport no: A12345678', '[جواز سفر]'],
  ['رقم الجواز A12345678', '[جواز سفر]'],
  ['EG380019000500000000263180002', '[IBAN]'],
  ['EG38 0019 0005 0000 0000 2631 8000 2', '[IBAN]'],
  ['EG38\t0019\t0005\t0000\t0000\t2631\t8000\t2', '[IBAN]'],
  ['4111111111111111', '[بطاقة بنكية]'],
  ['5500 0055 5555 5559', '[بطاقة بنكية]'],
  ['378282246310005', '[بطاقة بنكية]'],
];

const digits = value => value.replace(/[٠-٩۰-۹]/gu, c => String(c.charCodeAt(0) - (c <= '٩' ? 0x660 : 0x6f0)));

for (const [input, expected] of sensitive) {
  const output = redactPII(input);
  assert.equal(output, expected, input);
  // No run of four or more original digits may survive in any form.
  for (const run of digits(input).match(/\d{4,}/gu) ?? []) {
    assert.ok(!output.includes(run), `${input} leaked ${run}`);
  }
}

// Contextual validation: look-alike values with a failed checksum are not
// sensitive identifiers and must not be destroyed.
const ordinary = [
  'الطلب رقم 42 وصل',
  'invoice 12345 total 2500 EGP',
  '2024-01-15 12:30:45',
  '4111 1111 1111 1112',
  'EG390019000500000000263180002',
];
for (const input of ordinary) assert.equal(redactPII(input), input, input);

// Mixed text: sensitive values are removed, surrounding speech is kept.
const mixed = 'اتصل بي على 01012345678 أو user@example.com، رقم قومي 29801011234567، IBAN EG380019000500000000263180002، فيزا 4111 1111 1111 1111.';
const output = redactPII(mixed);
for (const secret of ['01012345678', 'user@example.com', '29801011234567', 'EG380019000500000000263180002', '4111']) {
  assert.ok(!output.includes(secret), secret);
}
assert.equal(output, 'اتصل بي على [رقم موبايل] أو [بريد إلكتروني]، رقم قومي [رقم قومي]، IBAN [IBAN]، فيزا [بطاقة بنكية].');

// A card followed by an expiry date is still fully removed.
const withExpiry = redactPII('card 4111111111111111 12/25');
assert.ok(withExpiry.includes('[بطاقة بنكية]'), withExpiry);
assert.ok(!withExpiry.includes('4111111111111111'), withExpiry);

// Redaction keeps the surrounding words separated.
assert.equal(redactPII('الرقم القومي 29801011234567 والموبايل'), 'الرقم القومي [رقم قومي] والموبايل');
assert.ok(output.includes('اتصل بي على'), output);
assert.ok(output.includes('[رقم موبايل]'), output);
assert.ok(output.includes('[بريد إلكتروني]'), output);
assert.ok(output.includes('[رقم قومي]'), output);
assert.ok(output.includes('[IBAN]'), output);
assert.ok(output.includes('[بطاقة بنكية]'), output);

// Redaction is idempotent: already-redacted text is unchanged.
assert.equal(redactPII(output), output);
// Non-string input never throws.
assert.equal(redactPII(undefined), '');
assert.equal(redactPII(''), '');

console.log('central PII redaction: ok');
