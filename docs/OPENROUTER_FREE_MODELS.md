# OpenRouter free models - verified 2026-12-13

The OpenRouter key authenticated (it returned quota metadata, not 401), but the
free-model daily limit was exhausted at the time of writing (`429
free-models-per-day`, `X-RateLimit-Remaining: 0`), so no completion was recorded.

Free models listed by `GET https://openrouter.ai/api/v1/models` with the key
(prompt and completion price 0):

| Model | Context | Tools |
| --- | --- | --- |
| `google/gemma-4-26b-a4b-it:free` | 262144 | yes |
| `google/gemma-4-31b-it:free` | 262144 | yes |
| `liquid/lfm-3-1.7b:free` | 262144 | yes |
| `meta/muse-ember-1.1:free` | 1048576 | yes |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | 256000 | yes |
| `nvidia/nemotron-3-ultra-550b-a55b:free` | 1000000 | yes |
| `nvidia/nemotron-3.5-lightning:free` | 1000000 | yes |
| `nvidia/nemotron-3.5-super-vl:free` | 1000000 | yes |
| `openrouter/free` | 200000 | yes |
| `recursive/flint-v1.1:free` | 262144 | yes |
| `scaledown/toolcall:free` | 1000000 | yes |
| `~recursive/flint-latest:free` | 262144 | yes |
| `google/lyria-3-clip-preview` | 1048576 | no (music) |
| `google/lyria-3-pro-preview` | 1048576 | no (music) |

Choice for the Voice LLM path: `google/gemma-4-26b-a4b-it:free` (already the
configured `OPENROUTER_MODEL`; it mirrors the Workers AI primary model and
supports tools). Fast alternative: `nvidia/nemotron-3.5-lightning:free`.
`google/lyria-*` are music models, not for conversation.

Free models are rate limited and may be withdrawn; re-check the list before
relying on one. OpenRouter is only used when `VOICE_LLM_PROVIDER` explicitly
selects it (`openrouter` or `auto` with a key).
