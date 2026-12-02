// ============================================================================
// Mizan Voice Gateway — Worker Entry Point (Agents SDK v2)
// ============================================================================

import { MizanVoiceAgent, routeAgentRequest, type BackgroundMessage } from "./agent";
import { resolveTenant, resolveTenantByDomain, getTenantKnowledge, invalidateTenantCache, invalidateGlobalCache, DEFAULT_MIZAN_VOICE_ID } from "./lib/tenant";
import { getSessionUser, createSessionResponse, clearSessionCookie, canAccessTenant, hashPassword, verifyPassword } from "./lib/auth";
import { ensureSupportSchema, listSupportMessages, addSupportMessage, tenantMessagesToday, listSupportThreads, validateSupportBody, generateSupportReply } from "./lib/support";
import { ensureTelegramSchema, telegramSecretOk, parseTelegramUpdate, tenantForChat, linkChat, sendTelegramMessage, setTelegramWebhook } from "./lib/telegram";
import { encryptPII, decryptPII, redactPII } from "./lib/crypto";
import { EMBEDDED_UI_ASSETS } from "./lib/ui-assets";
import { parseSearchInput, searchClientData, searchAdminData } from "./lib/search";
import { loginRateKey, loginThrottleCheck, recordFailedLogin } from "./lib/login-throttle";
import { summarizeLatency } from "./lib/operational-metrics";
import {operationsApi,runOperationsCron} from './lib/operations';
import {zohoApi} from './lib/zoho/api';
import { isRequestStatus, listTenantRequests, updateTenantRequestStatus } from "./lib/crm";
import {MIZAN_PROFILE} from "./lib/mizan-profile";
import {submitQuote,listQuotes,updateQuote} from "./lib/quote-requests";
import {readCallContact} from "./lib/private-contact";
import { processBackgroundMessage } from "./lib/background";
import { recoverLearningObservations } from "./lib/learning-observation";
import { learningReviewApi, learningReviewKeyPath } from "./lib/learning-review";
import { getTenantMonthlyUsage, getUtcMonthBounds } from "./lib/billing";

export { MizanVoiceAgent }; 
import { UUID, privateVoiceKey, reserveVoiceCall, verifyCallTicket, verifyEndTicket, claimVoiceCall, releaseVoiceCall, cleanupVoiceCalls } from "./lib/voice-access";
import { InputError, readJsonBody, validateFields, text, integer, oneOf, domain, logo } from "./lib/request-validation";
import { migrateLegacyCrmContacts } from "./lib/secure-crm";

import {messengerWebhook} from './lib/messenger';
import {whatsappWebhook} from './lib/whatsapp';
import {companyApi,runCompany,type FleetBindings} from './lib/company';

interface Env extends FleetBindings {
  META_VERIFY_TOKEN?: string;
  META_GRAPH_VERSION?:string;
  COMPANY_OPERATIONS?:string;
  LEARNING_OBSERVATION_TENANT?: string;
  DB: D1Database;
  TENANT_CONFIG: KVNamespace;
  AUDIO_BUCKET?: R2Bucket;
  AI: Ai;
  VOICE_METRICS: AnalyticsEngineDataset;
  BACKGROUND_QUEUE: Queue<BackgroundMessage>;
  ASSETS: Fetcher;
  SESSION_SECRET: string;
  CONTACT_ENC_KEY: string;
  ADMIN_PASSKEY_HASH: string;
  DEEPGRAM_API_KEY?: string;
  ELEVENLABS_TTS_KEY?: string;
  MIZAN_VOICE_ID?: string;
  VOICE_WS_BASE: string;
  PRIMARY_LLM: string;
  FALLBACK_LLM: string;
  ENVIRONMENT: string;
}

const tenantLearningRoute = new RegExp(`^/api/client/learning${learningReviewKeyPath}$`, 'u');
const adminLearningRoute = new RegExp(`^/api/admin/tenants/([a-z0-9][a-z0-9-]{1,62})/learning${learningReviewKeyPath}$`, 'u');

