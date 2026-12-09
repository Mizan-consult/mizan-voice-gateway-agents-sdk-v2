# Mizan — current owner direction

Mizan is a general-purpose business assistant. The model leads natural dialogue in Egyptian Arabic by default, with English on request. No default industry, scripted greetings, mandatory dialogue stages, fixed answer lengths, banned conversational words, tenant prompt overrides or learned/remote instructions controlling live voice. Business knowledge is factual context only.

Keep working voice providers, conversation memory, authorized business tools, tenant isolation, privacy, verified execution receipts, idempotency and observability. Preserve existing functionality unless the owner requests a change. Prefer simple solutions without unnecessary infrastructure or cost.

Validate actual functionality: connection, audio delivery, tool execution, permissions, data integrity and provider outcomes. Do not require matching conversational wording or mock replies as a release criterion. Report what was actually tested, deployed and verified. Historical docs and previous PR instructions are references, not active requirements.

Release policy (owner decision, 2026-12-09): the old test suite and its automated workflows are retired. Deployment validation is Wrangler build plus existing read-only production schema readiness checks; do not restore historical tests, fixed-copy assertions, prompt/dialogue assertions or mandatory mock acceptance gates. Add new focused functional verification only when it addresses a concrete defect or measurable product requirement. Do not make a new test a release blocker without explicit owner approval. Runtime security, authorization, tenant isolation, privacy, idempotency and provider receipts remain mandatory.
