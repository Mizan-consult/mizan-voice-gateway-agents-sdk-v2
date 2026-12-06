---
name: mizan-brand-ui
description: Improve Mizan Voice portal design and usability while preserving existing features and brand. Use for frontend, responsive RTL, dashboard, accessibility, and workflow changes.
---

Read AGENTS.md and docs/UI_COMPLETENESS.md. Inspect public/css/dashboard.css, site.css and actual pages before changing anything.

1. Inventory every route, navigation item, control, modal, form, data view and integration; distinguish hidden, role-gated, disabled, pending, and live-verified features. Run scripts/ui-inventory.mjs.
2. Retain the actual logo and navy #0B2D4B, teal #087E8B, background #F7F9FC and existing semantic tokens. Reuse existing CSS; use accessible logical properties, consistent hierarchy, compact responsive cards, readable tables and clear actions. No generic gradient redesign or invented numbers.
3. Use the existing vanilla HTML/JS architecture. Tabler MIT components, Tabulator and Chart.js are optional references, not blanket dependencies. Verify upstream license, exact version, RTL behavior, bundle cost and CSP before adding. Prefer local bundled assets and no external CDN runtime dependency. Preserve privacy and performance.
4. Every action must have a verified route or explicit unavailable state with reason and next step. Include loading, empty, failure, permission denied and successful outcomes. Use textContent for untrusted strings; prevent double submit. Distinguish local and provider-confirmed data. Never display secrets after enrollment/rotation except the one-time authorized response.
5. Test actual keyboard and touch navigation, 360/390/768/1440px widths, zoom and RTL; check console/network errors and axe-core when installed. Check dialogs and focus restoration, labels and contrast. Save evidence for synthetic data only.
6. Keep existing APIs and behavior unless documented and tested. Synchronize embedded assets, run complete gates. Do not deploy just because screenshots look good.
