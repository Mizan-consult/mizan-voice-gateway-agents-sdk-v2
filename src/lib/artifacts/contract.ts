// Versioned artifact-reference contract.
//
// An artifact reference is metadata only. Content is retrieved through the
// authorized retrieval route and is never embedded in history listings.
// The artifact id is content-addressed per tenant + source + checksum, so it
// is stable for unchanged content, changes when content changes, and cannot
// be guessed from another tenant's identifiers.

export const ARTIFACT_CONTRACT = "mizan.artifact-reference";
export const ARTIFACT_CONTRACT_VERSION = 1;
export const ARTIFACT_ID_PREFIX = "art1_";
export const ARTIFACT_ID_PATTERN = /^art1_[a-f0-9]{64}$/u;
export const ARTIFACT_MAX_BYTES = 512 * 1024;
export const ARTIFACT_MAX_TITLE = 200;

export type ArtifactKind = "report" | "document" | "receipt" | "transcript" | "audio" | "other";
export type ArtifactSourceType = "task" | "subagent" | "tool";
export type ArtifactVerificationStatus = "verified" | "unverified" | "unavailable";
export type ArtifactPreviewMode = "sandboxed_html" | "text" | "none";

export interface ArtifactSourceRef {
  type: ArtifactSourceType;
  id: string;
  label?: string;
}

export interface ArtifactChecksum {
  algorithm: "sha-256";
  value: string;
}

export interface ArtifactRetrieval {
  available: boolean;
  href: string | null;
  method: "GET";
  auth: "session";
  cache: "no-store";
}

export interface ArtifactPreview {
  available: boolean;
  mode: ArtifactPreviewMode;
  mime: string;
  href: string | null;
}

export interface ArtifactDelivery {
  supported: Array<"download" | "email">;
  email: boolean;
  messaging: false;
  note: string;
}

export interface ArtifactCustomerScope {
  kind: "tenant" | "customer";
  ref?: string;
}

/**
 * Cross-workstream references. `execution_id` is the same value as
 * mizan.workspace.v1 `execution.id` and Glass Box `execution_id`; null means
 * the link is not known, never that the artifact is unrelated.
 */
export interface ArtifactLinks {
  execution_id: string | null;
  trace_id: string | null;
}

export interface ArtifactReference {
  contract: typeof ARTIFACT_CONTRACT;
  version: typeof ARTIFACT_CONTRACT_VERSION;
  id: string;
  tenant_scope: string;
  customer_scope: ArtifactCustomerScope;
  kind: ArtifactKind;
  mime: string;
  title: string;
  size_bytes: number;
  checksum: ArtifactChecksum;
  created_at: number;
  source: ArtifactSourceRef;
  links: ArtifactLinks;
  verification: { status: ArtifactVerificationStatus; method: "content-sha256" | "source-record"; checked_at: number };
  retrieval: ArtifactRetrieval;
  preview: ArtifactPreview;
  delivery: ArtifactDelivery;
}

export interface ArtifactContent {
  mime: string;
  body: string;
  filename: string;
}

export interface ArtifactBuildInput {
  tenant: string;
  kind: ArtifactKind;
  title: string;
  createdAt: number;
  source: ArtifactSourceRef;
  content: { mime: string; body: string };
  delivery: ArtifactDelivery;
  customerRef?: string | null;
}

export interface BuiltArtifact {
  reference: ArtifactReference;
  content: ArtifactContent;
}

export class ArtifactTooLargeError extends Error {
  constructor() {
    super("artifact_too_large");
    this.name = "ArtifactTooLargeError";
  }
}

const encoder = new TextEncoder();

export function utf8Size(value: string): number {
  return encoder.encode(value).byteLength;
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function isArtifactId(value: unknown): value is string {
  return typeof value === "string" && ARTIFACT_ID_PATTERN.test(value);
}

export function artifactContentHref(id: string): string {
  return `/api/client/artifacts/${id}/content`;
}

export function artifactPreviewHref(id: string): string {
  return `/api/client/artifacts/${id}/preview`;
}

export function artifactCardHref(id: string): string {
  return `/api/client/artifacts/${id}/card`;
}

// Deterministic, tenant-scoped id. Version 1 of the contract uses the art1_
// prefix; a future incompatible id derivation must use a new prefix.
export async function artifactId(input: {
  tenant: string;
  source: ArtifactSourceRef;
  checksum: string;
}): Promise<string> {
  const digest = await sha256Hex(JSON.stringify([
    ARTIFACT_CONTRACT, ARTIFACT_CONTRACT_VERSION, input.tenant,
    input.source.type, input.source.id, input.checksum,
  ]));
  return ARTIFACT_ID_PREFIX + digest;
}

export function cleanTitle(value: string): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/gu, " ").replace(/\s+/gu, " ").trim();
  return (cleaned || "Artifact").slice(0, ARTIFACT_MAX_TITLE);
}

function extensionFor(mime: string): string {
  const base = mime.split(";")[0].trim().toLowerCase();
  if (base === "text/html") return "html";
  if (base === "text/markdown") return "md";
  if (base === "text/plain") return "txt";
  if (base === "application/json") return "json";
  if (base === "audio/mpeg") return "mp3";
  if (base === "audio/wav") return "wav";
  return "bin";
}

export function artifactFilename(id: string, mime: string): string {
  return `mizan-artifact-${id.slice(ARTIFACT_ID_PREFIX.length, ARTIFACT_ID_PREFIX.length + 16)}.${extensionFor(mime)}`;
}

export function previewModeFor(mime: string): ArtifactPreviewMode {
  const base = mime.split(";")[0].trim().toLowerCase();
  if (base === "text/html") return "sandboxed_html";
  if (base.startsWith("text/") || base === "application/json") return "text";
  return "none";
}

// The workspace join key is only provable for task-backed sources. A generic
// "tool" source has no workspace kind, so the link stays null instead of guessed.
export function artifactExecutionLink(source: ArtifactSourceRef): string | null {
  if (source.type !== "task" && source.type !== "subagent") return null;
  const id = String(source.id ?? "").trim();
  return /^[A-Za-z0-9_.:-]{1,160}$/u.test(id) ? `task:${id}` : null;
}

export async function buildArtifactReference(input: ArtifactBuildInput): Promise<BuiltArtifact> {
  const size = utf8Size(input.content.body);
  if (size > ARTIFACT_MAX_BYTES) throw new ArtifactTooLargeError();
  if (!Number.isFinite(input.createdAt) || input.createdAt < 0) throw new Error("invalid_artifact_created_at");
  const checksum = await sha256Hex(input.content.body);
  const tenant = input.tenant;
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/u.test(tenant)) throw new Error("invalid_artifact_tenant");
  if (!input.source.id || input.source.id.length > 200) throw new Error("invalid_artifact_source");
  const id = await artifactId({ tenant, source: input.source, checksum });
  const createdAt = Math.floor(input.createdAt);
  const previewMode = previewModeFor(input.content.mime);
  const reference: ArtifactReference = {
    contract: ARTIFACT_CONTRACT,
    version: ARTIFACT_CONTRACT_VERSION,
    id,
    tenant_scope: tenant,
    customer_scope: input.customerRef ? { kind: "customer", ref: input.customerRef } : { kind: "tenant" },
    kind: input.kind,
    mime: input.content.mime,
    title: cleanTitle(input.title),
    size_bytes: size,
    checksum: { algorithm: "sha-256", value: checksum },
    created_at: createdAt,
    source: input.source,
    links: { execution_id: artifactExecutionLink(input.source), trace_id: null },
    verification: { status: "verified", method: "content-sha256", checked_at: Math.floor(Date.now() / 1000) },
    retrieval: { available: true, href: artifactContentHref(id), method: "GET", auth: "session", cache: "no-store" },
    preview: previewMode === "none"
      ? { available: false, mode: "none", mime: input.content.mime, href: null }
      : { available: true, mode: previewMode, mime: input.content.mime, href: artifactPreviewHref(id) },
    delivery: input.delivery,
  };
  return { reference, content: { mime: input.content.mime, body: input.content.body, filename: artifactFilename(id, input.content.mime) } };
}
