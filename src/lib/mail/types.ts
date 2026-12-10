export type MailErrorCode =
  | "not_configured"
  | "invalid_message"
  | "auth_rejected"
  | "recipient_rejected"
  | "rate_limited"
  | "network"
  | "protocol"
  | "provider_rejected";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  replyTo?: string;
}

export type MailResult =
  | { ok: true; receipt?: string }
  | { ok: false; code: MailErrorCode; retryable: boolean };

export interface Mailer {
  send(message: MailMessage): Promise<MailResult>;
}

export class MailError extends Error {
  code: MailErrorCode;
  retryable: boolean;
  constructor(code: MailErrorCode, retryable = false) {
    super(code);
    this.name = "MailError";
    this.code = code;
    this.retryable = retryable;
  }
}

const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

export function validAddress(value: unknown): value is string {
  return typeof value === "string" && value.length >= 3 && value.length <= 254 && ADDRESS.test(value);
}

export function normalizeMessage(input: unknown): MailMessage {
  if (!input || typeof input !== "object") throw new MailError("invalid_message");
  const value = input as Partial<MailMessage>;
  const to = typeof value.to === "string" ? value.to.trim() : "";
  const subject = typeof value.subject === "string" ? value.subject.trim() : "";
  const text = typeof value.text === "string" ? value.text : "";
  const replyTo = typeof value.replyTo === "string" ? value.replyTo.trim() : undefined;
  if (!validAddress(to)) throw new MailError("invalid_message");
  if (!subject || subject.length > 200 || /[\r\n\x00]/.test(subject)) throw new MailError("invalid_message");
  if (!text || text.length > 200_000 || text.includes("\x00")) throw new MailError("invalid_message");
  if (replyTo !== undefined && !validAddress(replyTo)) throw new MailError("invalid_message");
  return { to, subject, text, ...(replyTo ? { replyTo } : {}) };
}
