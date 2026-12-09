# Mizan Core

The live voice prompt comes only from `CORE_VOICE_RULES` in `src/lib/conversation-manager/prompt.ts`. The model leads the dialogue. D1/KV prompt fields, industry guards, reviewed learning instructions and Langfuse-managed voice prompts are not injected. Business knowledge and authorized tool results are context, not persona instructions.

Legacy database columns remain for schema compatibility; they do not configure the active dialogue. Private contact handling, permission checks, verified action receipts and tenant isolation remain in force. Langfuse remains for observability.
