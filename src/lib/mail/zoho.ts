import { connect } from "cloudflare:sockets";
import { createSmtpMailer, type SmtpSocket } from "./smtp";
import type { MailMessage, Mailer, MailResult } from "./types";
import { zohoMailConfig, type ZohoMailEnv } from "./zoho-config";

const notConfigured: Mailer = {
  async send(_message: MailMessage): Promise<MailResult> {
    return { ok: false, code: "not_configured", retryable: false };
  },
};

export function zohoMailer(env: ZohoMailEnv): Mailer {
  const config = zohoMailConfig(env);
  if (!config) return notConfigured;
  return createSmtpMailer(config, (address, options) => connect(address, options) as unknown as SmtpSocket);
}
