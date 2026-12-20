import type { IntegrationActionRecord, IntegrationStoreEnv, StoredConnection } from '../store';
import type { IntegrationAuthKind, IntegrationProviderId } from '../types';

export interface AdapterEnv extends IntegrationStoreEnv {
  COMPOSIO_API_KEY?: string;
  COMPOSIO_ALLOWED_TOOLS?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
  META_GRAPH_VERSION?: string;
}

export interface PreparedConnection {
  authKind: IntegrationAuthKind;
  config: Record<string, unknown>;
  /** Undefined on an update preserves the existing encrypted grant. */
  credentials?: Record<string, unknown>;
  accountId: string;
  accountLabel: string | null;
  scopes: readonly string[];
}

export interface VerifyResult {
  accountId?: string | null;
  accountLabel?: string | null;
}

export interface ExecuteContext {
  idempotencyKey?: string;
  fetcher?: typeof fetch;
}

export interface AdapterExecuteResult {
  status: 'confirmed' | 'failed' | 'uncertain';
  data?: unknown;
  externalId?: string | null;
  errorCode?: string;
  retryable?: boolean;
  replayed?: boolean;
}

/**
 * Read-only provider lookup for one in-doubt action. It must never send the
 * original write again. `evidence` is bounded, redacted text (no payloads).
 */
export interface ReconcileResult {
  state: 'confirmed' | 'failed' | 'uncertain';
  externalId?: string | null;
  errorCode?: string;
  evidence: string;
}

export interface TenantAdapter {
  provider: IntegrationProviderId;
  prepare(
    env: AdapterEnv, config: Record<string, unknown>,
    credentials: Record<string, unknown> | undefined, existing: StoredConnection | null,
  ): Promise<PreparedConnection>;
  verify(env: AdapterEnv, row: StoredConnection, fetcher?: typeof fetch): Promise<VerifyResult>;
  execute(
    env: AdapterEnv, row: StoredConnection, operation: string,
    params: Record<string, unknown>, context?: ExecuteContext,
  ): Promise<AdapterExecuteResult>;
  /** Optional: only providers with a safe read-back implement this. */
  reconcile?(
    env: AdapterEnv, row: StoredConnection, action: IntegrationActionRecord, fetcher?: typeof fetch,
  ): Promise<ReconcileResult>;
}
