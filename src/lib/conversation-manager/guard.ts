// ============================================================================
// Mizan Conversation Manager — Output Guard, Title Policy & Speech Chunker
// ============================================================================
// Deterministic safeguard between the LLM and ElevenLabs TTS.
// Combines Mizan Voice Gateway's caller title/gender policy with the archive's
// diacritic-insensitive honorific sanitizer, MSA detector, SpeechChunker, and
// unconfirmed-action claim blocker. Pure TypeScript (no Workers runtime APIs).
// ============================================================================

export type CallerGender = "male" | "female" | "unknown";

export interface PersonTitleContext {
  role?: "caller" | "manager";
  callerName?: string | null;
  callerTitle?: string | null;
  callerGender?: CallerGender;
}

export interface ConversationTurn {
  idx: number;
  role: "user" | "assistant";
  content: string;
  ts: number;
  state?: string;
  interrupted?: boolean;
}

export interface ConversationState {
  callId: string;
  tenantId: string;
  caller: {
    phone: string;
    name?: string;
    title?: string;
    gender: CallerGender;
    isReturning: boolean;
  };
  transcript: ConversationTurn[];
  outcome?: "completed" | "caller_hung_up" | "handoff" | "error";
  intentId?: string | null;
  intentResolved?: boolean;
  handedOff?: boolean;
  honorificHits?: number;
  msaHits?: number;
  llmErrors?: number;
}

export interface SanitizeResult {
  text: string;
  violations: string[];
}

// Arabic letters only (excludes punctuation like ، U+060C, harakat, digits).
// \b does not work for Arabic, so we use explicit Arabic letter lookarounds.
const AR = "\\u0621-\\u063A\\u0641-\\u064A\\u0671-\\u06D3";
const L = `(?<![${AR}])`;
const R = `(?![${AR}])`;
const re = (src: string) => new RegExp(src, "gu");

const MARKS = /[\u064B-\u065F\u0670\u0640]/gu; // harakat + tatweel
export const stripMarks = (s: string): string => String(s ?? "").replace(MARKS, "");

const norm = (s: string): string =>
  stripMarks(s)
    .replace(/[أإآ]/gu, "ا")
    .replace(/ى/gu, "ي")
    .replace(/ة/gu, "ه");

// Deepgram can drop the final letter in the spoken request "بالمصري".
const VOICE_LANGUAGE_NAMES = "english|egyptian arabic|arabic|المصر|(?:ال)?(?:انجليزيه?|انجلش|مصريه?|عربيه?)";
const ENGLISH_LANGUAGE_REQUEST = new RegExp(
  `^(?:(?:please )?(?:(?:can|could|would) (?:you|we) (?:please )?)?(?:speak|talk|answer|reply|respond|continue|switch)(?: to me)? (?:in |to )?|(?:please )?in )(${VOICE_LANGUAGE_NAMES})(?=$|[\\s،,.!?؟])`, "u"
);
const POLITE_LANGUAGE_REQUEST = new RegExp(`^(?:(?:please|لو سمحت|من فضلك) (${VOICE_LANGUAGE_NAMES})|(${VOICE_LANGUAGE_NAMES})[،,]? (?:please|لو سمحت|من فضلك))[.!?؟]*$`, "u");
const ARABIC_LANGUAGE_REQUEST = new RegExp(
  `^(?:(?:لو سمحت|من فضلك) )?(?:ممكن )?(?:(?:اتكلم|تكلم(?:ني)?|ب?تتكلم(?:ي)?|رد|ترد|جاوب(?:ني)?|تجاوب|كمل|نكمل|نتكلم|حول|تحول|خلي الرد) (?:(?:معايا|عليا) )?ب?|ب)(${VOICE_LANGUAGE_NAMES})(?=$|[\\s،,.!?؟])`, "u"
);
// Recover common clipped short requests without switching on a full conditional sentence.
const BARE_LANGUAGE_REQUEST = /^(english|arabic)[.!?؟]*$/u;
const REPEATED_LANGUAGE_REQUEST = /^(english)[،,]? english[,.!?؟]*$/u;
const CLIPPED_LANGUAGE_REQUEST = /^when you speak (english)[,؟.!?]+$/u;

/** A language mention in a question or an isolated greeting does not change the call's language. */
export function requestedVoiceLanguage(text: string): { language: "ar" | "en"; standalone: boolean } | undefined {
  const request = norm(text).toLowerCase().trim().replace(/\s+/gu, " ")
    .replace(/^(?:(?:good morning|good afternoon|good evening|hello|hi|okay|ok|and|اهلا|طيب|تمام|ماشي)[،,.!?؟]? )+/u, "");
  const match = ENGLISH_LANGUAGE_REQUEST.exec(request) ?? ARABIC_LANGUAGE_REQUEST.exec(request) ?? POLITE_LANGUAGE_REQUEST.exec(request)
    ?? BARE_LANGUAGE_REQUEST.exec(request) ?? REPEATED_LANGUAGE_REQUEST.exec(request) ?? CLIPPED_LANGUAGE_REQUEST.exec(request);
  if (!match) return undefined;
  const language = /english|انجليزي|انجلش/u.test(match[1] ?? match[2]) ? "en" : "ar";
  const rest = request.slice(match[0].length).replace(/^[\s،,.!؟?]+|[\s،,.!؟?]+$/gu, "");
  return { language, standalone: !rest || /^(?:please|لو سمحت|من فضلك)$/u.test(rest) };
}

const TITLES = [
  "دكتورة", "دكتوره", "دكتور", "باشمهندسة", "باشمهندسه",
  "باشمهندس", "مهندسة", "مهندسه", "مهندس", "أستاذة",
  "أستاذه", "استاذة", "استاذه", "أستاذ", "استاذ", "مستر",
  "كابتن", "شيخ"
] as const;

// Procedural / filler words that must never be mistaken for a caller's name (REG-03 / REG-04)
const NON_NAME_WORDS = new Set([
  "في", "من", "على", "عن", "العيادة", "الشركة", "المكتب", "معاك", "معاكي",
  "عايز", "عايزة", "عاوز", "عاوزة", "محتاج", "محتاجة", "بحجز", "احجز",
  "أحجز", "اكتبهم", "أكتبهم", "اقولهم", "أقولهم", "سامعني", "سامعاني",
  "الو", "آلو", "ألو", "ايوه", "أيوه", "تمام", "ماشي", "طيب", "شكرا", "شكراً",
  "عندي", "عندنا", "شغال", "شغالة", "موجود", "موجودة", "كويس", "كويسة",
  "مش", "بس", "كنت", "عاوزه", "هنا", "بقول", "بكلمك", "حابب", "حابة", "اسمي", "إسمي",
  "معاكم", "معاكو", "معانا", "اسمى", "اسمك", "الخير", "أهلا", "اهلا", "بيك", "يا", "ميزان", "المساعد", "اتفضل", "تفضل", "نعم", "لا", "حلو", "إزيك", "ازيك", "أنا", "انا", "حضرتك",
  "unknown", "undefined", "null", "caller", "user", "hello", "hi", "yes", "okay", "ok"
]);
const ORDINARY_VOCATIVES=new Set(["ريت","سلام","رب","ترى"]);

/** A context field is not evidence that a greeting/filler word is a name. */
function verifiedFirstName(value: unknown): string | null {
  const word=stripMarks(typeof value === "string" ? value : "").trim().split(/\s+/u)[0];
  return word && /^[\p{L}][\p{L}'’-]{1,39}$/u.test(word) && !NON_NAME_WORDS.has(word.toLowerCase()) && !canonicalTitle(word) ? word : null;
}

export function isProceduralPhrase(text: string): boolean {
  const cleaned = stripMarks(String(text ?? "")).trim();
  if (!cleaned) return true;
  if (/(?:اكتبهم\s+ولا\s+[أا]قولهم|[أا]قولهم\s+ولا\s+اكتبهم|سامعني|سامعاني|الصوت\s+واضح|ألو\s+ألو|آلو\s+سامعني)/iu.test(cleaned)) {
    return true;
  }
  if (/^(?:(?:okay|ok|go ahead|hello|hi|yes|no|sure|test|testing)[\s.!?,]*)+$/iu.test(cleaned)) {
    return true;
  }
  if (/[؟?]/u.test(cleaned)) {
    return true;
  }
  return false;
}

function canonicalTitle(value: string | null | undefined): string | null {
  const title = stripMarks(String(value ?? "")).trim().replace(/^ال/u, "");
  if (/^دكتورة?$|^دكتوره$/u.test(title)) return title.includes("ة") || title === "دكتوره" ? "دكتورة" : "دكتور";
  if (/^(باش)?مهندس$/u.test(title)) return title.startsWith("باش") ? "باشمهندس" : "مهندس";
  if (/^(باش)?مهندسة$|^(باش)?مهندسه$/u.test(title)) return title.startsWith("باش") ? "باشمهندسة" : "مهندسة";
  if (/^(أستاذة|أستاذه|استاذة|استاذه)$/u.test(title)) return "أستاذة";
  if (/^(أستاذ|استاذ)$/u.test(title)) return "أستاذ";
  if (title === "مستر" || title === "كابتن" || title === "شيخ") return title;
  return null;
}

function inferGender(title: string | null, fallback: CallerGender = "unknown"): CallerGender {
  if (title && /دكتورة|مهندسة|أستاذة/u.test(title)) return "female";
  if (title && /دكتور|مهندس|أستاذ|مستر|كابتن|شيخ/u.test(title)) return "male";
  return fallback;
}

export function extractCallerTitleAndName(
  utterance: string,
  existing: PersonTitleContext = {},
  nameRequested = false
): { title: string | null; name: string | null; gender: CallerGender } {
  const result = {
    title: existing.callerTitle ?? null,
    name: verifiedFirstName(existing.callerName),
    gender: existing.callerGender ?? ("unknown" as CallerGender)
  };
  const text = stripMarks(String(utterance ?? "")).trim();
  if (!text) return result;

  // Detect explicit gender markers in caller self-reference
  if (result.gender === "unknown") {
    if (/(?:^|\s)(?:أنا|انا)\s+(?:عايزة|عاوزة|محتاجة|كنت\s+عايزة)/u.test(text)) {
      result.gender = "female";
    } else if (/(?:^|\s)(?:أنا|انا)\s+(?:عايز|عاوز|محتاج|كنت\s+عايز)/u.test(text)) {
      result.gender = "male";
    }
  }

  const titles = TITLES.join("|");
  const titleMatch = text.match(new RegExp(
    String.raw`(?:^|\s)(?:أنا|انا|معاك|معاكي|كلامك مع|بتكلمك|اسمي)\s+(?:ال)?(${titles})(?:\s+([\u0621-\u064A]{2,18})(?:\s+([\u0621-\u064A]{2,18}))?)?`,
    "u"
  ));
  if (titleMatch) {
    const title = canonicalTitle(titleMatch[1]);
    const first = titleMatch[2]?.replace(/[،,.\s!?؟]+/gu, "") || null;
    if (title) result.title = title;
    if (first && !NON_NAME_WORDS.has(first)) {
      result.name = first;
    }
    result.gender = inferGender(result.title, result.gender);
    return result;
  }

  // Explicit introductions and corrections replace an earlier name. A bare
  // response is identity only after the assistant actually requested a name.
  const nameMatch = text.match(/(?:^|\s)(?:أنا\s+اسمي|انا\s+اسمي|اسمي|إسمي)\s+([\u0621-\u064A]{2,18})/u)
    ?? text.match(/(?:^|\s)(?:أنا|انا|معاك|معاكي)\s+([\u0621-\u064A]{2,18})/u);
  if (nameMatch) {
    const first = nameMatch[1]?.replace(/[،,.\s!?؟]+/gu, "") || null;
    if (first && !NON_NAME_WORDS.has(first)) {
      result.name = first;
    }
  } else if (nameRequested && !isProceduralPhrase(text)) {
    const bare = text.replace(/[،,.!]+$/gu, "").trim();
    const words = bare.split(/\s+/u);
    if (words.length <= 3 && words.every(word => /^[\u0621-\u064A]{2,18}$/u.test(word) && !NON_NAME_WORDS.has(word))) {
      result.name = words[0];
    }
  }

  return result;
}

export function resolvePersonAddressPolicy(context: PersonTitleContext = {}): {
  gender: CallerGender;
  preferredAddress: string;
  canonicalTitle: string | null;
  firstName: string | null;
} {
  const firstName = verifiedFirstName(context.callerName);
  const title = canonicalTitle(context.callerTitle);
  const gender = inferGender(title, context.callerGender ?? "unknown");
  const preferredAddress = title && firstName
      ? `يا ${title} ${firstName}`
      : title
        ? `يا ${title}`
        : firstName
          ? `يا ${firstName}`
          : gender === "female"
            ? "ضمير المخاطب المباشر (إنتي / معاكي / ليكي) بدون ألقاب"
            : "ضمير المخاطب المباشر (إنت / معاك / ليك) بدون ألقاب";
  return { gender, preferredAddress, canonicalTitle: title, firstName };
}

const BANNED_PATTERNS = [
  re(`${L}يا\\s*(?:أ|ا)?فندم${R}`),
  re(`${L}(?:أ|ا)?فندم${R}`),
  re(`${L}([وف]?)حضرتك(?:م)?${R}`),
  re(`${L}[لب]حضرتك(?:م)?${R}`),
  re(`${L}([وف]?)(?:سيادتك|سعادتك|سيادتكم|سعادتكم)${R}`),
  re(`${L}يا\\s*(?:باشا|بيه|بك|هانم|معلم|زعيم|غالي|ريس)${R}`),
  /طال\s*عمرك/u,
  /تحت\s*أمرك/u,
  /أؤمرني/u
];

const NON_EGYPTIAN_PHRASES = [
  "شلونك", "وش تبي", "ابتغي", "هلا والله", "يعطيك العافية",
  "تكرم عينك", "شو بدك", "كيفك", "هلق", "هلأ", "حياك الله",
  "طال عمرك", "ماذا تريد", "كيف يمكنني مساعدتك", "يرجى الانتظار",
  "سوف أقوم", "حسناً", "لا تتردد"
];

const MSA_WORDS = [
  "ماذا", "لماذا", "كيف", "سوف", "الآن", "أريد", "تريد", "أستطيع", "يمكنني", "بالطبع",
  "يسعدني", "هل", "ليس", "نعم", "عزيزي", "عزيزتي"
];
const MSA_RX: Array<[string, RegExp]> = MSA_WORDS.map((w) => [w, new RegExp(`${L}${norm(w)}${R}`, "u")]);

export function containsBannedAddress(text: string, context: PersonTitleContext = {}): boolean {
  const value = stripMarks(String(text ?? ""));
  if (BANNED_PATTERNS.some((pattern) => new RegExp(pattern.source, pattern.flags.replace("g", "")).test(value))) {
    return true;
  }

  const allowed = resolvePersonAddressPolicy(context);
  const titles = TITLES.join("|");
  const vocative = new RegExp(`${L}يا\\s+(${titles})(?:\\s+([\\u0621-\\u064A]{2,18}))?${R}`, "gu");
  for (const match of value.matchAll(vocative)) {
    const normalized = canonicalTitle(match[1]);
    if (!allowed.canonicalTitle || normalized !== allowed.canonicalTitle) return true;
    if (match[2] && match[2] !== allowed.firstName) return true;
  }
  for(const match of value.matchAll(new RegExp(`${L}يا\\s+([\\p{L}'’-]{2,40})${R}`,"gu"))){
    const word=match[1];
    if(!ORDINARY_VOCATIVES.has(word) && word !== allowed.firstName && !(allowed.canonicalTitle && canonicalTitle(word) === allowed.canonicalTitle))return true;
  }
  return false;
}

export function detectNonEgyptian(text: string): string[] {
  const raw = stripMarks(String(text ?? ""));
  const normalized = norm(raw);
  const found = new Set<string>();

  // Whole phrases, not substrings: "أهلاً" must not read as the Levantine
  // "هلأ" (now). Arabic letters have no \b, so use the same letter
  // lookarounds as the rest of this file.
  for (const marker of NON_EGYPTIAN_PHRASES) {
    const escaped = norm(marker).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    if (new RegExp(`${L}${escaped}${R}`, "u").test(normalized)) {
      found.add(marker);
    }
  }
  for (const [word, rx] of MSA_RX) {
    if (rx.test(normalized)) {
      found.add(word);
    }
  }
  return [...found];
}

/**
 * Sanitize agent text for speech and return both the cleaned string and the list of
 * rule labels that fired (used by CallMetrics.honorificHits and tests).
 */
export function sanitizeForSpeechWithViolations(
  raw: string,
  context: PersonTitleContext = {}
): SanitizeResult {
  let value = stripMarks(String(raw ?? ""));
  if (!value) return { text: "", violations: [] };

  const policy = resolvePersonAddressPolicy(context);
  const feminine = policy.gender === "female";
  const violations: string[] = [];

  value = value
    .replace(/\*([^*]*)\*/gu, "$1")
    .replace(/\[[^\]]*\]/gu, "")
    .replace(/\([^)]*(?:ضحك|تنهد|صمت|نبرة|بهدوء|بحماس|pause|laugh|sigh)[^)]*\)/giu, "")
    .replace(/[#_`~>]/gu, "");

  const applyRule = (label: string, rx: RegExp, replacer: string | ((...args: any[]) => string)) => {
    const next = typeof replacer === "function" ? value.replace(rx, replacer) : value.replace(rx, replacer);
    if (next !== value) violations.push(label);
    value = next;
  };

  let usedPreferredAddress = false;
  applyRule("ya_fandem", re(`${L}يا\\s*(?:أ|ا)?فندم([،,]?)${R}`), (_match: string, punctuation: string) => {
    if (policy.firstName && !usedPreferredAddress) {
      usedPreferredAddress = true;
      return policy.preferredAddress + (punctuation || "");
    }
    return "";
  });

  applyRule("fandem", re(`${L}(?:أ|ا)?فندم${R}`), "");
  applyRule("hadretak_me3ak", re(`مع\\s+حضرتك`), feminine ? "معاكي" : "معاك");
  applyRule("hadretak_3ndak", re(`عند\\s+حضرتك`), feminine ? "عندك" : "عندك");
  applyRule("hadretak_mennak", re(`من\\s+حضرتك`), "منك");
  applyRule("hadretak_3annak", re(`عن\\s+حضرتك`), "عنك");
  applyRule("hadretak_lak", re(`${L}لحضرتك${R}`), feminine ? "ليكي" : "ليك");
  applyRule("hadretak_bak", re(`${L}بحضرتك${R}`), feminine ? "بيكي" : "بيك");
  applyRule("hadretak_om", re(`${L}حضرتكم${R}`), "إنتو");
  applyRule("hadretak_base", re(`${L}([وف]?)حضرتك${R}`), `$1${feminine ? "إنتي" : "إنت"}`);
  applyRule("sayadtak_pl", re(`${L}(?:سيادتكم|سعادتكم)${R}`), "إنتو");
  applyRule("sayadtak_sg", re(`${L}([وف]?)(?:سيادتك|سعادتك)${R}`), `$1${feminine ? "إنتي" : "إنت"}`);
  applyRule("servile_phrase", /طال\s*عمرك|تحت\s*أمرك|أؤمرني|أمرك\s*يا/gu, "");
  applyRule("vocative_slang", re(`${L}يا\\s*(?:باشا|بيه|بك|هانم|معلم|زعيم|غالي|ريس)${R}`), "");

  const vocative = new RegExp(
    `${L}يا\\s+(دكتورة|دكتوره|دكتور|باشمهندسة|باشمهندسه|باشمهندس|مهندسة|مهندسه|مهندس|أستاذة|أستاذه|استاذة|استاذه|أستاذ|استاذ|مستر|كابتن|شيخ)(?:\\s+([\\u0621-\\u064A]{2,18}))?${R}`,
    "gu"
  );
  const beforeVocative = value;
  value = value.replace(vocative, (_match, rawTitle: string, rawName?: string) => {
    const title = canonicalTitle(rawTitle);
    const titleMatches = title && policy.canonicalTitle === title;
    const nameMatches = !rawName || Boolean(policy.firstName && rawName === policy.firstName);
    if (titleMatches && nameMatches) return `يا ${title}${rawName ? ` ${rawName}` : ""}`;
    if (titleMatches) return `يا ${title}`;
    if (rawName && policy.firstName && rawName === policy.firstName) return `يا ${rawName}`;
    return "";
  });
  if (value !== beforeVocative) violations.push("vocative_title");

  // Bare personal addresses need the same explicit evidence as titled addresses.
  // Keep ordinary Egyptian expressions such as "يا ريت" and "يا سلام".
  applyRule("unverified_caller_name",new RegExp(`${L}يا\\s+([\\p{L}'’-]{2,40})${R}`,"gu"),(_match:string,word:string)=>{
    if(ORDINARY_VOCATIVES.has(word) || word === policy.firstName || canonicalTitle(word) === policy.canonicalTitle && Boolean(policy.canonicalTitle))return `يا ${word}`;
    return "";
  });
  applyRule("unverified_greeting_name",/(صباح الخير|مساء الخير|أهلا|اهلا)\s+([\p{L}'’-]{2,40})(?=[،,.!?؟]|$)/gu,(match:string,greeting:string,word:string)=>{
    if(word === policy.firstName || NON_NAME_WORDS.has(word))return match;
    return greeting;
  });
  applyRule("unverified_english_greeting_name",/\b(hello|hi|good morning|good evening)\s+([a-z][a-z'’-]{1,39})(?=[,.!?]|$)/giu,(match:string,greeting:string,word:string)=>{
    if(word.toLowerCase() === policy.firstName?.toLowerCase() || /^(?:there|again|everyone|all)$/iu.test(word))return match;
    return greeting;
  });

  value = value
    .replace(/[ \t]{2,}/gu, " ")
    .replace(/\s+([،,.!?؟؛])/gu, "$1")
    .replace(/^[\s،,]+/gu, "")
    .trim();

  return { text: value, violations };
}

/**
 * Backward-compatible string sanitizer used by existing voice agent & test suite.
 */
export function sanitizeForSpeech(raw: string, context: PersonTitleContext = {}): string {
  return sanitizeForSpeechWithViolations(raw, context).text;
}

/**
 * Prevents the model from claiming a business action (booking/registration/ticket) succeeded
 * when `actionConfirmed` is false (REG-01 / REG-02 and state machine action guard).
 */
export function guardUnconfirmedActionClaim(
  speech: string,
  opts: {
    actionConfirmed: boolean;
    hasValidPhone: boolean;
    awaitingConfirmationLabels?: string[];
    missingSlotLabels?: string[];
    informational?: boolean;
    language?: "ar" | "en";
  }
): { text: string; blockedClaim: boolean } {
  const cleaned = String(speech ?? "").trim();
  if (!cleaned) return { text: "", blockedClaim: false };
  if (opts.actionConfirmed && opts.hasValidPhone) {
    return { text: cleaned, blockedClaim: false };
  }

  const falseCompletionPattern =
    /(?:تم\s+(?:تسجيل|تأكيد|حجز)|اتسجل(?:ت|ك)?|اتحجز(?:لك|ت)?|(?:سجلت|حجزت|أكدت)\s*لك|(?:سجلت|سجلنا|اتسجل)\s+(?:الطلب|طلبك)|(?:سجلت|سجلنا|اتسجلت?)[،,.!؟\s]+(?:و?هنتواصل|و?هنكلم|و?حد هيتواصل)|أكدت\s+الحجز|الحجز\s+اتأكد)/u;
  const englishClaim = ENGLISH_BOOKING_CLAIM.test(cleaned) || /\b(?:(?:i(?: have|'ve|’ve)?|we(?: have|'ve|’ve)?) (?:registered|recorded|logged|scheduled|confirmed|created) your (?:request|ticket|complaint|callback)|your (?:request|ticket|complaint|callback) (?:is|was|has been) (?:registered|recorded|logged|scheduled|confirmed|created))\b/iu.test(cleaned);
  const english = opts.language === "en";

  // A promise of future execution ("I'll do it and get back to you") is the same
  // false claim one tense later: nothing was queued, so nothing will come back.
  // Offer a proposal instead of an unkept promise.
  const falsePromisePattern = /(?:هنفذ|هعمل|هجهز|هبعت|هكلم|هتصل|هحجز|هتابع|هرد)[^.!؟?\n]{0,60}(?:وأرجعلك|وأبلغك|وابلغك|وأبعتلك|وهرد عليك|وهرجعلك)/u;
  const englishPromise = /\b(?:i|we)(?:'ll| will| am going to| are going to)\s+(?:do|send|handle|follow up|prepare|call|book)\b[^.!?\n]{0,60}\b(?:and (?:get back|report back|let you know|send it))\b/iu;
  if (!opts.actionConfirmed && (falsePromisePattern.test(cleaned) || englishPromise.test(cleaned))) {
    return {
      text: english
        ? "I cannot run that in the background and come back on my own. I can prepare it now and show it to you for approval before anything runs."
        : "مش بنفذ في الخلفية من غيرك. أقدر أجهزها دلوقتي وأعرضها عليك للموافقة قبل أي تنفيذ.",
      blockedClaim: true,
    };
  }

  if (!falseCompletionPattern.test(cleaned) && !englishClaim) {
    return { text: cleaned, blockedClaim: false };
  }

  if (opts.informational) {
    // Explaining a hypothetical workflow is not a request for the listener's
    // phone number. Still block an unqualified claim that we performed an action.
    const hypothetical = /(?:مثال|مثلا|سيناريو|افترض|لو\s|\b(?:for example|for instance|suppose|hypothetically)\b)/iu.test(cleaned);
    const callerSpecificClaim = /(?:تم\s+(?:تسجيل|تأكيد|حجز)\s+(?:طلبك|موعدك|حجزك|شكواك)|(?:سجلت|حجزت|أكدت)\s*(?:لك|طلبك|حجزك|الطلب)|(?:سجلت|سجلنا|اتسجلت?)[،,.!؟\s]+(?:و?هنتواصل|و?هنكلم|و?حد هيتواصل)|(?:طلبك|حجزك|موعدك|شكواك)\s+(?:اتسجل|اتأكد|اتحجز)|اتحجزلك|اتسجل(?:ت|ك)?\s+(?:طلبك|حجزك|شكواك))/u.test(cleaned);
    return hypothetical || (!callerSpecificClaim && !englishClaim)
      ? { text: cleaned, blockedClaim: false }
      : { text: english ? "To clarify, no request has been completed on this call." : "للتوضيح، مفيش طلب اتنفذ في المكالمة دي.", blockedClaim: true };
  }

  if (!opts.hasValidPhone) {
    return {
      text: english ? "Please enter your mobile number in the private contact form before I can submit this request." : "عشان أسجل الطلب بشكل صحيح، محتاج رقم الموبايل المكون من حداشر رقم الأول.",
      blockedClaim: true
    };
  }

  if (opts.missingSlotLabels && opts.missingSlotLabels.length > 0) {
    return {
      text: english ? "I still need a detail before I can submit the request." : `لسه محتاج أعرف ${opts.missingSlotLabels[0]} عشان أكمل التسجيل.`,
      blockedClaim: true
    };
  }

  if (opts.awaitingConfirmationLabels && opts.awaitingConfirmationLabels.length > 0) {
    return {
      text: english ? "Can you confirm those details before I submit the request?" : "قبل ما أأكد التسجيل، البيانات دي مظبوطة كده صح؟",
      blockedClaim: true
    };
  }

  return {
    text: english ? "I still need to verify the request before I can confirm it." : "ثواني أراجع البيانات وأأكدلك الطلب.",
    blockedClaim: true
  };
}

/** Prevent false definitive booking claims when the request is only locally recorded. */
const ENGLISH_BOOKING_CLAIM = /\b(?:you(?: are|'re|’re) booked|i(?: have|'ve|’ve)? booked (?:you|your appointment)|(?:(?:your|the) )?(?:booking|appointment|reservation) (?:is|was|has been) (?:confirmed|booked))\b/iu;

export function guardUnconfirmedBookingClaim(speech: string, bookingConfirmed: boolean, language: "ar" | "en" = "ar", requestRecorded = false): string {
  if (bookingConfirmed) return speech;
  if (ENGLISH_BOOKING_CLAIM.test(speech) || /(?:اتحجز(?:لك|ت)?|الحجز\s+اتأكد|موعدك\s+اتأكد|أكدت\s+الحجز|تم\s+(?:تأكيد|حجز)\s*(?:ال?موعد|الحجز)?)/u.test(speech)) {
    return requestRecorded
      ? (language === "en" ? "Your appointment request was recorded and is waiting for the business to confirm it." : "طلب الموعد اتسجل، ولسه محتاج تأكيد من المنشأة.")
      : (language === "en" ? "An appointment has not been recorded yet." : "لسه مفيش طلب موعد اتسجل.");
  }
  return speech;
}

/**
 * Buffers streamed LLM deltas and releases them at natural prosodic boundaries so TTS
 * receives complete phrases while multi-word banned expressions never split across chunks.
 */
export class SpeechChunker {
  #buf = "";
  private readonly onChunk: (text: string) => void;

  constructor(onChunk: (text: string) => void) {
    this.onChunk = onChunk;
  }

  push(delta: string): void {
    this.#buf += delta;
    for (;;) {
      const cut = this.#findCut();
      if (cut < 0) return;
      const piece = this.#buf.slice(0, cut + 1);
      this.#buf = this.#buf.slice(cut + 1);
      if (piece.trim()) this.onChunk(piece);
    }
  }

  flush(): void {
    const rest = this.#buf;
    this.#buf = "";
    if (rest.trim()) this.onChunk(rest);
  }

  discard(): void {
    this.#buf = "";
  }

  #findCut(): number {
    const b = this.#buf;
    for (let i = 0; i < b.length; i++) {
      const c = b[i];
      if (c === "!" || c === "?" || c === "؟" || c === "\n") return i;
      if (c === "." && i + 1 < b.length && /\s/.test(b[i + 1])) return i;
      if ((c === "،" || c === "," || c === "؛") && i >= 45) return i;
    }
    return -1;
  }
}
