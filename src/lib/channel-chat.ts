import { addChatMessage, ensureChatSchema, generateSupportReply, listChatMessages } from "./support";

function publicActor(channel: string, sender: string) {
  return { channel, sender, role: "public_customer" as const, conversationId: JSON.stringify(["public", channel, sender]) };
}

export const ensureChannelSchema = ensureChatSchema;

export async function addChannelMessage(db: D1Database, channel: string, sender: string, slug: string, role: "customer" | "mizan", body: string) {
  await addChatMessage(db, slug, publicActor(channel, sender), role === "customer" ? "tenant" : "mizan", body);
}

export async function channelHistory(db: D1Database, slug: string, channel: string, sender: string, legacySender?: string) {
  const history = await listChatMessages(db, slug, publicActor(channel, sender).conversationId);
  if (!legacySender || legacySender === sender) return history;
  // Rows stored before pseudonymization used the provider identifier as the
  // conversation key; merge them so existing threads keep their context.
  const legacy = await listChatMessages(db, slug, publicActor(channel, legacySender).conversationId);
  return [...legacy, ...history].sort((a, b) => Number(a.id) - Number(b.id)).slice(-100);
}

export async function generateChannelReply(env: Parameters<typeof generateSupportReply>[0], slug: string, channel: string, sender: string, legacySender?: string) {
  const actor = publicActor(channel, sender);
  const history = await channelHistory(env.DB, slug, channel, sender, legacySender);
  return (await generateSupportReply(env, slug, history, actor)).body;
}
