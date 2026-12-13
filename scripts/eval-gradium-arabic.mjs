#!/usr/bin/env node
// ============================================================================
// Egyptian Arabic evaluation suite for Gradium TTS
// ============================================================================
// Speaks a fixed set of Egyptian Arabic and mixed Arabic/English prompts and
// records what actually came back: time to first audio, audio duration,
// segment timestamps and how much of the input the timestamps cover. When
// --out is given, it also writes the audio so a human can listen.
//
// It does NOT grade dialect quality: no script can. It only reports what is
// measurable, and the report says so.
//
// Usage (needs a real key; never commit it):
//   GRADIUM_API_KEY=... node --import ./tests/ts-register.mjs \
//     scripts/eval-gradium-arabic.mjs [--out DIR] [--voice VOICE_ID] [--cases file.json]
//
// Without --voice, the first Egyptian Arabic voice the live catalog lists is
// used, so no voice ID is assumed: the catalog is asked.

import fs from 'node:fs';
import path from 'node:path';
import { nodeGradiumConnect, streamGradiumSpeech } from '../src/lib/tts/gradium.ts';
import { pcm16ToWav, WAV_HEADER_BYTES } from '../src/lib/tts/wav.ts';

const API = 'https://api.gradium.ai/api';
const key = process.env.GRADIUM_API_KEY?.trim() ?? '';

const CASES = [
  { id: 'egyptian-natural', category: 'natural-colloquial', lang: 'ar',
    text: 'إزيك يا فندم، أنا ميزان، مساعدك الصوتي. تحب أحجزلك ميعاد ولا أقدر أساعدك في حاجة تانية؟' },
  { id: 'egyptian-pronunciation', category: 'pronunciation', lang: 'ar',
    text: 'النهارده عندنا عرض خاص على الباقات السنوية، لو حابب تعرف تفاصيل أكتر قولي وأنا أشرحلك.' },
  { id: 'punctuation', category: 'punctuation-boundaries', lang: 'ar',
    text: 'تمام. هو حضرتك عايز تجدد الاشتراك؟ ولا نلغي الطلب خالص؟' },
  { id: 'mixed-ar-en', category: 'mixed-arabic-english', lang: 'ar',
    text: 'العرض ده متاح على منصة Mizan Voice، وسعره 200 دولار في الشهر.' },
  { id: 'names-phone-address', category: 'names-phone-address', lang: 'ar',
    text: 'اسمي محمود عبد الرحمن، رقمي 01012345678، وساكن في 15 شارع التحرير، الدقي.' },
  { id: 'prices-dates-currency', category: 'prices-dates-currency', lang: 'ar',
    text: 'الفاتورة ألف ومئتين وخمسين جنيه مصري، ومستحقة يوم 31 ديسمبر 2026.' },
  { id: 'short-response', category: 'short-conversational', lang: 'ar',
    text: 'أيوه، حاضر.' },
  { id: 'long-response', category: 'long-response', lang: 'ar',
    text: 'أهلاً بيك في ميزان كونسلت. بنساعد الشركات في تنظيم شغلهم اليومي، من متابعة العملاء وتوثيق المكالمات، لحد إعداد التقارير وإدارة المهام. لو حضرتك شركة صغيرة أو كبيرة، عندنا باقة مناسبة ليك. تحب نبدأ بتجربة مجانية؟ كل اللي محتاجه تسجل بياناتك على الموقع، وفريقنا هيتواصل معاك في خلال يوم عمل واحد. وممكن كمان تحجز مكالمة استشارية مجانية مع أحد المتخصصين عندنا في أي وقت يناسبك.' },
];

const words = (text) =>
  text.toLowerCase()
    .replace(/[.,!?؟،؛:;()"'«»\-–—]/gu, ' ')
    .split(/\s+/u)
    .filter(Boolean);

/** Share of the input words, in order, the provider's segments account for. */
function coverage(input, segments) {
  const expected = words(input);
  const got = new Set(words(segments.map((s) => s.text).join(' ')));
  if (!expected.length) return 1;
  return expected.filter((word) => got.has(word)).length / expected.length;
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--out') options.out = argv[++index];
    else if (arg === '--voice') options.voice = argv[++index];
    else if (arg === '--cases') options.cases = argv[++index];
    else throw new Error('Unknown argument: ' + arg);
  }
  return options;
}

async function egyptianVoices() {
  const response = await fetch(API + '/voices/?include_catalog=true&language=ar', {
    headers: { 'x-api-key': key },
  });
  if (!response.ok) throw new Error('Voice catalog request failed: HTTP ' + response.status);
  const voices = await response.json();
  return voices.filter((voice) => voice.locale === 'ar-eg');
}

async function evaluateCase(testCase, voiceId) {
  const pcm = [];
  const segments = [];
  let firstChunkAt = null;
  const startedAt = Date.now();
  let failure = null;
  try {
    const stats = await streamGradiumSpeech(
      testCase.text, key,
      {
        voiceId,
        firstAudioTimeoutMs: 10_000,
        timeoutMs: 60_000,
        onText: (segment) => segments.push(segment),
      },
      (wav) => { firstChunkAt ??= Date.now(); pcm.push(new Uint8Array(wav, WAV_HEADER_BYTES)); },
      nodeGradiumConnect()
    );
    const durationS = segments.length ? segments[segments.length - 1].stopS : 0;
    return {
      id: testCase.id,
      category: testCase.category,
      ok: stats.chunks > 0 && segments.length > 0,
      ttfaMs: firstChunkAt === null ? null : firstChunkAt - startedAt,
      totalMs: Date.now() - startedAt,
      chunks: stats.chunks,
      bytes: stats.bytes,
      durationS,
      segments: segments.length,
      coverage: Number(coverage(testCase.text, segments).toFixed(3)),
      pcm,
    };
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    return { id: testCase.id, category: testCase.category, ok: false, error: failure, pcm, segments };
  }
}

async function evaluateInterruption(voiceId) {
  const controller = new AbortController();
  let chunks = 0;
  const long = CASES.find((c) => c.id === 'long-response').text;
  try {
    await streamGradiumSpeech(
      long, key,
      { voiceId, firstAudioTimeoutMs: 10_000, timeoutMs: 60_000, signal: controller.signal },
      () => { chunks++; if (chunks === 3) controller.abort(); },
      nodeGradiumConnect()
    );
    return { id: 'interruption', ok: false, error: 'stream completed instead of stopping', chunks };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const chunksAtStop = chunks;
    await new Promise((resolve) => setTimeout(resolve, 300));
    return {
      id: 'interruption',
      ok: /interrupted/.test(message) && chunks === chunksAtStop,
      chunks: chunksAtStop,
      error: /interrupted/.test(message) ? undefined : message,
    };
  }
}

async function main() {
  if (!key) {
    console.error('GRADIUM_API_KEY is not set');
    process.exit(1);
  }
  const options = parseArgs(process.argv.slice(2));
  const cases = options.cases ? JSON.parse(fs.readFileSync(options.cases, 'utf8')) : CASES;

  let voiceId = options.voice?.trim() || '';
  if (!voiceId) {
    const voices = await egyptianVoices();
    if (!voices.length) throw new Error('The catalog lists no Egyptian Arabic voice');
    voiceId = voices[0].uid;
    console.log('Voice: ' + voices[0].name + ' (' + voiceId + ', ar-eg), first in the live catalog');
  } else {
    console.log('Voice: ' + voiceId + ' (given with --voice)');
  }

  if (options.out) fs.mkdirSync(options.out, { recursive: true });
  const results = [];
  for (const testCase of cases) {
    const result = await evaluateCase(testCase, voiceId);
    if (options.out && result.pcm.length) {
      const total = result.pcm.reduce((sum, part) => sum + part.length, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const part of result.pcm) { merged.set(part, offset); offset += part.length; }
      fs.writeFileSync(path.join(options.out, testCase.id + '.wav'), new Uint8Array(pcm16ToWav(merged, 24000)));
    }
    delete result.pcm;
    results.push(result);
    console.log(
      (result.ok ? 'PASS ' : 'FAIL ') + result.id.padEnd(26) +
      ' ttfa=' + String(result.ttfaMs ?? '-').padStart(5) + 'ms' +
      ' audio=' + String(result.durationS ?? '-').padStart(6) + 's' +
      ' segs=' + String(result.segments ?? '-').padStart(2) +
      ' coverage=' + String(result.coverage ?? '-') +
      (result.error ? ' error=' + result.error : '')
    );
  }
  const interruption = await evaluateInterruption(voiceId);
  results.push(interruption);
  console.log((interruption.ok ? 'PASS ' : 'FAIL ') + 'interruption'.padEnd(26) + ' chunks=' + interruption.chunks);

  const report = {
    generatedAt: new Date().toISOString(),
    voiceId,
    note: 'Measured behaviour only. Egyptian dialect quality needs a human listener; these numbers do not grade it.',
    passed: results.filter((r) => r.ok).length,
    total: results.length,
    results,
  };
  if (options.out) {
    fs.writeFileSync(path.join(options.out, 'report.json'), JSON.stringify(report, null, 2));
    console.log('Report and audio in ' + options.out);
  }
  const failed = report.total - report.passed;
  console.log(report.passed + '/' + report.total + ' checks passed' + (failed ? ' (' + failed + ' failed)' : ''));
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
