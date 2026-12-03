const GEMMA_VOICE_MODEL = "@cf/google/gemma-4-26b-a4b-it";

export function workersAiBinding(ai: Ai, modelId: string): Ai {
  if (modelId !== GEMMA_VOICE_MODEL) return ai;

  // Gemma can spend the entire response budget thinking before emitting text.
  // Keep this option in the binding input so it applies to both chat and streaming.
  return new Proxy(ai, {
    get(target, property) {
      if (property !== "run") return Reflect.get(target, property, target);
      return (model: string, input: Record<string, unknown>, ...options: unknown[]) =>
        Reflect.apply(target.run, target, [
          model,
          { ...input, chat_template_kwargs: { enable_thinking: false } },
          ...options,
        ]);
    },
  });
}
