import { OpenRouter } from "@openrouter/sdk";

const apiKey = process.env.OPENROUTER_API_KEY?.trim();
const modelId = process.env.OPENROUTER_MODEL?.trim() || "google/gemma-4-26b-a4b-it:free";

if (!apiKey) {
  console.error(
    "OPENROUTER_API_KEY is not set. Create one at https://openrouter.ai/keys, then set it in the environment or in .dev.vars. Never commit it."
  );
  process.exit(2);
}

try {
  const client = new OpenRouter({
    apiKey,
    httpReferer: "https://mizanconsult.com",
    appTitle: "Mizan Voice Gateway",
  });

  const response = await client.chat.send({
    chatRequest: {
      model: modelId,
      messages: [
        { role: "system", content: "أنت مساعد صوتي مصري مختصر وواضح." },
        { role: "user", content: "قول أهلاً في جملة واحدة بالعامية المصرية." },
      ],
      max_tokens: 100,
      temperature: 0,
    },
  });

  const content = response.choices?.[0]?.message?.content;
  if (!content) {
    throw new Error("OpenRouter returned empty content");
  }

  console.log(`model: ${modelId}`);
  console.log(content);
} catch (error) {
  const status = error && typeof error === "object" && "statusCode" in error ? ` HTTP ${error.statusCode}` : "";
  const message = error instanceof Error ? error.message : String(error);
  console.error(`OpenRouter request failed:${status} ${message}`);
  process.exit(1);
}