import {
  MailError,
  normalizeMessage,
  validAddress,
  type Mailer,
  type MailMessage,
  type MailResult,
} from "./types";

export interface SmtpConfig {
  host: string;
  port: number;
  username: string;
  password: string;
  from: string;
  fromName?: string;
  secure: "tls" | "starttls";
  timeoutMs?: number;
}

export interface SmtpSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  opened: Promise<unknown>;
  close(): Promise<void>;
  startTls?(): SmtpSocket;
}

export type SmtpConnector = (
  address: { hostname: string; port: number },
  options: { secureTransport: "on" | "starttls"; allowHalfOpen: boolean },
) => SmtpSocket;

const DEFAULT_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;
const MAX_RESPONSE_LINES = 50;
const MAX_LINE_LENGTH = 998;
const MAX_READ_BUFFER = 16_384;
const MAX_BODY_CHARS = 200_000;

type NormalizedConfig = SmtpConfig & { timeoutMs: number };

function base64Bytes(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 8192) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }
  return btoa(binary);
}

function base64Text(value: string): string {
  return base64Bytes(new TextEncoder().encode(value));
}

function encodeHeader(value: string, force = false): string {
  if (!force && /^[\x20-\x7E]*$/.test(value)) return value;
  const encoded = base64Text(value);
  const parts: string[] = [];
  for (let index = 0; index < encoded.length; index += 60) {
    parts.push(`=?UTF-8?B?${encoded.slice(index, index + 60)}?=`);
  }
  return parts.join("\r\n ");
}

function formatAddress(name: string | undefined, address: string): string {
  const safe = name?.replace(/[\r\n\x00]/g, "").trim();
  if (!safe) return address;
  const asciiSafe = /^[\x20-\x7E]*$/.test(safe) && !/[<>()\[\]\\,;:"]/.test(safe);
  return `${asciiSafe ? safe : encodeHeader(safe, true)} <${address}>`;
}

function wrap76(value: string): string {
  const lines: string[] = [];
  for (let index = 0; index < value.length; index += 76) {
    lines.push(value.slice(index, index + 76));
  }
  return lines.join("\r\n");
}

function dotStuff(data: string): string {
  return data
    .split("\r\n")
    .map((line) => (line.startsWith(".") ? "." + line : line))
    .join("\r\n");
}

function buildMessage(config: NormalizedConfig, message: MailMessage): { data: string; from: string; to: string } {
  const domain = config.from.split("@")[1] || "mizan.local";
  const headers = [
    `Date: ${new Date().toUTCString()}`,
    `From: ${formatAddress(config.fromName, config.from)}`,
    `To: ${message.to}`,
    `Subject: ${encodeHeader(message.subject)}`,
    ...(message.replyTo ? [`Reply-To: ${message.replyTo}`] : []),
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
  ];
  const body = wrap76(base64Text(message.text));
  return { data: headers.join("\r\n") + "\r\n\r\n" + body + "\r\n", from: config.from, to: message.to };
}

function normalizeConfig(config: SmtpConfig): NormalizedConfig {
  if (!config || typeof config !== "object") throw new MailError("not_configured");
  const host = typeof config.host === "string" ? config.host.trim() : "";
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(host)) throw new MailError("not_configured");
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new MailError("not_configured");
  const username = typeof config.username === "string" ? config.username.trim() : "";
  if (!username || typeof config.password !== "string" || !config.password || config.password.length > 512) {
    throw new MailError("not_configured");
  }
  const from = typeof config.from === "string" ? config.from.trim() : "";
  if (!validAddress(from)) throw new MailError("not_configured");
  const fromName = typeof config.fromName === "string" ? config.fromName.trim() : undefined;
  if (fromName && (fromName.length > 100 || /[\r\n\x00]/.test(fromName))) throw new MailError("not_configured");
  if (config.secure !== "tls" && config.secure !== "starttls") throw new MailError("not_configured");
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    throw new MailError("not_configured");
  }
  return { ...config, host, username, from, ...(fromName ? { fromName } : {}), timeoutMs };
}

function failure(error: unknown): MailResult {
  if (error instanceof MailError) return { ok: false, code: error.code, retryable: error.retryable };
  return { ok: false, code: "network", retryable: true };
}

function race<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new MailError("network", true)), milliseconds);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error instanceof MailError ? error : new MailError("network", true));
      },
    );
  });
}

function responseError(status: number, fallback: MailError): MailError {
  if (status === 421 || status === 450 || status === 451 || status === 452) {
    return new MailError(fallback.code, true);
  }
  if (status === 454) return new MailError(fallback.code, true);
  if (status >= 500) return fallback;
  return new MailError("protocol", false);
}

class SmtpIo {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private readonly encoder = new TextEncoder();
  private buffer = "";
  private readonly deadline: number;

  constructor(socket: SmtpSocket, deadline: number) {
    this.deadline = deadline;
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
  }

  private remaining(): number {
    const value = this.deadline - Date.now();
    if (value <= 0) throw new MailError("network", true);
    return value;
  }

  release(): void {
    try {
      this.reader.releaseLock();
    } catch {}
    try {
      this.writer.releaseLock();
    } catch {}
  }

  async write(value: string): Promise<void> {
    await race(this.writer.write(this.encoder.encode(value)), this.remaining());
  }

  private async readLine(): Promise<string> {
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline >= 0) {
        const raw = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
        if (line.length > MAX_LINE_LENGTH) throw new MailError("protocol");
        return line;
      }
      if (this.buffer.length > MAX_READ_BUFFER) throw new MailError("protocol");
      const { done, value } = await race(this.reader.read(), this.remaining());
      if (done) throw new MailError("network", true);
      if (value) this.buffer += this.decoder.decode(value, { stream: true });
    }
  }

  async response(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.readLine();
      if (!/^\d{3}(?:[ -]|$)/.test(line)) throw new MailError("protocol");
      lines.push(line);
      if (line.length === 3 || line[3] === " ") return { code: Number(line.slice(0, 3)), lines };
      if (lines.length >= MAX_RESPONSE_LINES) throw new MailError("protocol");
    }
  }

  async command(value: string, expected: number[], code: MailError["code"], retryable = false): Promise<void> {
    await this.write(value + "\r\n");
    const response = await this.response();
    if (!expected.includes(response.code)) {
      throw responseError(response.code, new MailError(code, retryable));
    }
  }
}

async function conversation(
  initial: SmtpSocket,
  config: NormalizedConfig,
  message: MailMessage,
  deadline: number,
): Promise<MailResult> {
  let socket = initial;
  await race(socket.opened, deadline - Date.now());
  let io = new SmtpIo(socket, deadline);
  try {
    const greeting = await io.response();
    if (greeting.code !== 220) throw responseError(greeting.code, new MailError("protocol", false));

    await io.command("EHLO mizan.local", [250], "protocol");
    if (config.secure === "starttls") {
      if (!socket.startTls) throw new MailError("not_configured");
      await io.command("STARTTLS", [220], "protocol");
      io.release();
      socket = socket.startTls();
      await race(socket.opened, deadline - Date.now());
      io = new SmtpIo(socket, deadline);
      await io.command("EHLO mizan.local", [250], "protocol");
    }

    await io.command(
      `AUTH PLAIN ${base64Text("\0" + config.username + "\0" + config.password)}`,
      [235],
      "auth_rejected",
    );
    const { data, from, to } = buildMessage(config, message);
    await io.command(`MAIL FROM:<${from}>`, [250], "provider_rejected");
    await io.command(`RCPT TO:<${to}>`, [250, 251], "recipient_rejected");
    await io.command("DATA", [354], "protocol");
    await io.write(dotStuff(data) + ".\r\n");
    const stored = await io.response();
    if (stored.code !== 250) throw responseError(stored.code, new MailError("provider_rejected", false));
    try {
      await io.command("QUIT", [221], "protocol");
    } catch {}
    return { ok: true };
  } finally {
    io.release();
  }
}

export function createSmtpMailer(config: SmtpConfig, connect: SmtpConnector): Mailer {
  const checked = normalizeConfig(config);
  return {
    async send(message: MailMessage): Promise<MailResult> {
      let normalized: MailMessage;
      try {
        normalized = normalizeMessage(message);
        if (normalized.text.length > MAX_BODY_CHARS) throw new MailError("invalid_message");
      } catch (error) {
        return failure(error);
      }
      const deadline = Date.now() + checked.timeoutMs;
      let socket: SmtpSocket | undefined;
      try {
        socket = connect(
          { hostname: checked.host, port: checked.port },
          { secureTransport: checked.secure === "tls" ? "on" : "starttls", allowHalfOpen: false },
        );
        return await conversation(socket, checked, normalized, deadline);
      } catch (error) {
        return failure(error);
      } finally {
        if (socket) await socket.close().catch(() => undefined);
      }
    },
  };
}
