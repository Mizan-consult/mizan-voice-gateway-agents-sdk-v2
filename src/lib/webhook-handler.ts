export interface TelegramUpdate { chatId: string; text: string }
export interface TelegramWebhookBody {
  update_id?: unknown;
  message?: { text?: unknown; chat?: { id?: unknown } };
  edited_message?: { text?: unknown; chat?: { id?: unknown } };
}

export function parseTelegramUpdate(body: unknown): TelegramUpdate | null {
  if (!body || typeof body !== 'object') return null;
  const update = body as TelegramWebhookBody;
  const message = update.message?.text ?? update.edited_message?.text;
  const chat = update.message?.chat?.id ?? update.edited_message?.chat?.id;
  if (typeof message !== 'string' || (typeof chat !== 'string' && typeof chat !== 'number')) return null;
  return { chatId: String(chat), text: message };
}
