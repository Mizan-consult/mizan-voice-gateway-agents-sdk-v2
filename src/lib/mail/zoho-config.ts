import type { SmtpConfig } from "./smtp";
import { validAddress } from "./types";

export interface ZohoMailEnv {
  ZOHO_SMTP_HOST?: string;
  ZOHO_SMTP_PORT?: string;
  ZOHO_SMTP_USER?: string;
  ZOHO_SMTP_PASSWORD?: string;
  ZOHO_MAIL_FROM?: string;
  ZOHO_MAIL_FROM_NAME?: string;
}

export function zohoMailConfig(env: ZohoMailEnv): SmtpConfig | null {
  const user = typeof env.ZOHO_SMTP_USER === "string" ? env.ZOHO_SMTP_USER.trim() : "";
  const password = typeof env.ZOHO_SMTP_PASSWORD === "string" ? env.ZOHO_SMTP_PASSWORD : "";
  const from = typeof env.ZOHO_MAIL_FROM === "string" && env.ZOHO_MAIL_FROM.trim() ? env.ZOHO_MAIL_FROM.trim() : user;
  if (!validAddress(user) || !validAddress(from) || !password || password.length > 512) return null;
  const port = Number(env.ZOHO_SMTP_PORT ?? 465);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const host = typeof env.ZOHO_SMTP_HOST === "string" && env.ZOHO_SMTP_HOST.trim() ? env.ZOHO_SMTP_HOST.trim() : "smtp.zoho.com";
  const fromName = typeof env.ZOHO_MAIL_FROM_NAME === "string" ? env.ZOHO_MAIL_FROM_NAME.trim() : "";
  return {
    host,
    port,
    username: user,
    password,
    from,
    ...(fromName ? { fromName } : {}),
    secure: port === 465 ? "tls" : "starttls",
  };
}
