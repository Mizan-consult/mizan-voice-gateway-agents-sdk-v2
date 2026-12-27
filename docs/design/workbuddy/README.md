# WorkBuddy design references (replicated)

These HTML files are the Mizan voice gateway design references from WorkBuddy,
replicated into the repository for offline review and diffing against the app.
The landing export was refreshed from `mizan-landing__1_.html`, and `mizan-call.html`
is the matching visitor call lobby export.

| File | Original | WorkBuddy link |
|---|---|---|
| `mizan-landing.html` | `mizan-landing__1_.html` | <https://www.workbuddy.ai/space/d/NU0gydpBbc5ZSQmTeEzxFq> |
| `mizan-call.html` | `mizan-call.html` | New WorkBuddy export (2026-12-25) |
| `mizan-workspace.html` | `mizan-workspace (2).html` | <https://www.workbuddy.ai/space/d/A58jOEE0SBCPeUm1eZBeXv> |
| `mizan-conversation.html` | `mizan-conversation.html` | <https://www.workbuddy.ai/space/d/IRhuZliriwUtaNG50RbNWS> |

Notes:

- Files are unchanged from the WorkBuddy exports except that the workspace file was
  renamed to drop the ` (2)` duplicate-download suffix, the landing export filename
  suffix was removed, and `mizan-call.html` was added as provided.
- They embed `data-page-node-id` attributes and a `/page/page_comm/inject.js` script
  tag from the WorkBuddy export host. Those are inert metadata when opened locally.
- Each prototype is self-contained (inline CSS + JS) and uses sample data only.
  None of them calls production endpoints or holds tenant secrets.

See [`../README.md`](../README.md) and [`../../../design-contracts.md`](../../../design-contracts.md)
for the organized design contracts.
