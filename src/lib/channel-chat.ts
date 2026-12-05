import { addChatMessage, ensureChatSchema, generateSupportReply, listChatMessages } from "./support";

function publicActor(channel: string, sender: string) {
  return { channel, sender, role: "public_customer" as const, conversationId: JSON.stringify(["public", channel, sender]) };
}

export const ensureChannelSchema = ensureChatSchema;

export async function addChannelMessage(db: D1Database, channel: string, sender: string, slug: string, role: "customer" | "mizan", body: string) {
  await addChatMessage(db, slug, publicActor(channel, sender), role === "customer" ? "tenant" : "mizan", body);
}

export async function generateChannelReply(env: Parameters<typeof generateSupportReply>[0], slug: string, channel: string, sender: string) {
  const actor = publicActor(channel, sender);
  const history = await listChatMessages(env.DB, slug, actor.conversationId);
  return (await generateSupportReply(env, slug, history, actor)).body;
}
