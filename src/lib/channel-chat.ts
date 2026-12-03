import {
  addSupportMessage,
  ensureSupportSchema,
  generateSupportReply,
  listSupportMessages,
} from "./support";

type ChannelRole = "customer" | "mizan";

export async function ensureChannelSchema(db: D1Database): Promise<void> {
  await ensureSupportSchema(db);
}

export async function addChannelMessage(
  db: D1Database,
  _channel: string,
  _sender: string,
  slug: string,
  role: ChannelRole,
  body: string
): Promise<void> {
  await addSupportMessage(db, slug, role === "customer" ? "tenant" : "mizan", body);
}

export async function generateChannelReply(
  env: { DB: D1Database },
  slug: string,
  _channel: string,
  _sender: string
): Promise<string> {
  const history = await listSupportMessages(env.DB, slug);
  const reply = await generateSupportReply(env, slug, history);
  return reply.body;
}
