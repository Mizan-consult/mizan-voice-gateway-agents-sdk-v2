# Mizan engineering contract

Read `docs/UI_COMPLETENESS.md` and the skills under `.agents/skills/` before changing the portal. This repository is the existing Mizan Voice platform, not a greenfield starter.

- Preserve every existing supported feature, route, tenant workflow, integration, brand asset and the fixed Mizan persona. No framework migration, new paid service, parallel database or duplicate Worker as a shortcut.
- Preserve Egyptian Arabic as the default spoken experience; retain the existing explicit language-switch behavior. Do not make the persona tenant-editable.
- Use the existing design tokens, D1 schema, authentication, bindings and secure contact flow. Do not expose credentials, transcripts, contact PII or other tenants' records.
- Never equate a call, sentence, contact or intent with a confirmed booking. Save local requests independently of external providers. Require verified receipts for confirmation. Preserve idempotency and reconciliation.
- Before UI changes run `node scripts/ui-inventory.mjs --check`. When a control or API is intentionally replaced, document the old-to-new mapping and tests in the review; never silently regenerate the baseline to conceal regressions.
- Verify actual page actions, loading/error/empty states, keyboard navigation, RTL and mobile layout with Playwright. Test two synthetic tenants and roles, including direct API requests and denial paths.
- Regenerate embedded assets using `npm run assets:sync`. Run `npm ci`, `npm run build`, `npm run release:gate`, `npm run test:browser`, `npm run test:company:browser`, `npm run test:zoho:browser`. Use Node 22+ and local Chromium; do not claim tests passed unless they ran. GitHub Actions credit failure is not a passing gate.
- PR #91 is a reference, not a merge candidate. Preserve #92/#93 and coordinate with #94. Do not merge/deploy automatically from the audit branch. No destructive migrations or real customer data in tests.
- Record evidence at the exact tested commit: feature, route, role, fixture, test command, result, screenshot or log, limitations. Separate source implemented, mocked acceptance, deployed, and live verified.
