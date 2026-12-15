# Agent Readiness baseline and remediation

Observed 2026-12-15 (UTC) for `mizanconsult.com` / `www.mizanconsult.com`.
This report separates what was verified over public HTTP from what could not be
checked in this environment. Nothing here is marked passed without evidence.

## 1. Cloudflare Agent Readiness diagnostics

Recorded from the dashboard (pasted by the operator) on 2026-12-15. The
dashboard URL is
`dash.cloudflare.com/1070f42f50aba614a00c682d2957befe/mizanconsult.com/agent-readiness/diagnostics`.
The agent could open the authenticated page but could not read it: Guest Browser
screenshots return blank content in this environment, so the operator supplied
the results. No credentials were requested or entered.

### `ai.mizanconsult.com` (scanned 2026-12-15)

| Level | Result | Notes |
|---|---|---|
| Quick Wins (Level 1) | **5 / 5 complete** | Content Signals, Markdown Negotiation, robots.txt, Sitemap, AI Crawler Rules |
| Technical Groundwork (Level 2) | **2 / 3 complete** | `/.well-known/api-catalog`, `/openapi.json` and `/auth.md` all return 200. The remaining item is **Link Headers**: the home response carries no `Link` header (verified with a HEAD request). |
| Advanced Integration (Level 3) | **0 / 8** | OAuth Discovery, OAuth Protected Resource, A2A Agent Card, Skills Index, MCP Server Card, Web Bot Auth, WebMCP, DNS-AID |
| Commerce (optional) | **0 / 5** | ACP, AP2, MPP, UCP, x402 |

Level 3 and Commerce describe an agent workspace and a machine-payment checkout.
The Hub currently exposes a model API, not an agent workspace or a merchant
checkout, so these are **not applicable** until such a product exists. They
should not be faked with placeholder cards.

### `www.mizanconsult.com` (scanned 2026-12-15)

| Level | Result | Notes |
|---|---|---|
| Quick Wins (Level 1) | **3 / 5 complete** | Remaining: **Content Signals** and **Markdown Negotiation**. robots.txt, Sitemap and AI Crawler Rules pass. |
| Technical Groundwork (Level 2) | **0 / 3** | API Catalog, Link Headers, Auth.md |
| Advanced Integration (Level 3) | **0 / 8** | OAuth Discovery, OAuth Protected Resource, A2A Agent Card, Skills Index, MCP Server Card, Web Bot Auth, WebMCP, DNS-AID |
| Commerce (optional) | **0 / 5** | ACP, AP2, MPP, UCP, x402 |

For a marketing and customer-support site, Level 2 API Catalog / Auth.md and all
of Level 3 and Commerce are **not applicable** unless Mizan intends to expose an
agent-facing workspace or a checkout on this host. Link Headers are applicable
and are implemented in this branch. Level 1 is the legitimate target.

## 2. Baseline evidence (public HTTP)

Headers and bodies were fetched from this environment with `curl`. A normal
browser User-Agent was used for content; crawler User-Agents were tested
separately.

| Check | Baseline | Evidence | Fix belongs in |
|---|---|---|---|
| Home page reachable | PASS | `https://mizanconsult.com/` and `https://www.mizanconsult.com/` return 200 and the same Arabic page | — |
| Forced HTTPS | FAIL | `http://mizanconsult.com/` returns 200, no redirect to HTTPS | Cloudflare config (Always Use HTTPS) |
| Canonical host redirect | FAIL | apex and www both return 200; no 301 between them. Canonical points to `https://www.mizanconsult.com/` | Cloudflare/DNS (after checking Zoho OAuth redirect URI) |
| HSTS | FAIL | no `Strict-Transport-Security` response header | Cloudflare config (SSL/TLS → HSTS) |
| robots.txt | PASS (partial) | served, allows `/`, disallows private paths, references the sitemap. `/c/` also disallows the public demo | Website code |
| sitemap.xml | PASS (partial) | served with 4 URLs; no English page, no `lastmod`, no alternates | Website code |
| llms.txt | FAIL | HTTP 404 | Website code |
| Markdown negotiation | FAIL | `Accept: text/markdown` returns HTML | Website code (optional) |
| Structured data | FAIL | no JSON-LD on `/`, `/about`, `/privacy`, `/terms` | Website code |
| Open Graph completeness | FAIL (partial) | title/description/url/type/locale only; no `og:image`, no Twitter card | Website code |
| hreflang / bilingual URLs | FAIL | no alternates, no English page (`/en` absent) | Website code |
| Legal pages | PASS | `/about` is public; `/privacy` and `/terms` permanently redirect to the canonical documents on `ai.mizanconsult.com` | — |
| Contact information | PASS | email, phone and Alexandria address on site and legal pages | — |
| Demo page public | PASS (partial) | `/c/mizan-hq` returns 200 with a browser UA, but has no canonical/robots meta and is disallowed by robots | Website code |
| security.txt | FAIL | `/.well-known/security.txt` returns 404 | Website code (optional) |
| AI crawler access at the edge | FAIL | Cloudflare returns `403` with `cf-mitigated: challenge` for GPTBot, ClaudeBot, PerplexityBot, unverified Googlebot, curl, empty UA and the Mizan scanner UA. A browser UA receives 200 | Cloudflare configuration |
| API discovery / auth docs | N/A | no public agent API on this host; the Hub at `ai.mizanconsult.com` owns its API catalog | — |
| MCP / A2A / WebMCP / commerce endpoints | N/A | no public agent runtime or merchant checkout is advertised on this host | — |

### Note on the AI crawler finding

The challenge is a Cloudflare edge behaviour, not application code. A request
header naming an AI crawler is not proof of identity, and the reverse is also
true: this test cannot tell which bot-management feature issued the challenge.
The dashboard settings must be inspected (Security → Bots / WAF, AI Crawl
Control, and any custom rules) before changing them.

### Independent scan

Mizan's own Website Intelligence engine (AI Hub, `src/website-intelligence`)
scanned the origin. Result: overall `unavailable`, score 13/100, because the
home page was challenged (`HTTP 403`), `llms.txt` was absent, no JSON-LD was
present, and no API/agent discovery documents existed. The 403 is the same
edge finding as above; the score reflects an automated non-browser client.

## 3. Code-side remediation in this branch

All changes are in the Voice repository that serves `mizanconsult.com`. They
are **not deployed**.

| Change | File |
|---|---|
| Premium bilingual landing page (`/`) with product story, use cases, FAQ, demo CTA, accountability, packages, contact | `public/index.html` |
| English LTR landing page (`/en`) with reciprocal hreflang | `public/en.html` |
| Landing design system, responsive and RTL/LTR aware, reduced-motion support | `public/css/site.css` |
| Organization, WebSite, SoftwareApplication, Service and FAQPage JSON-LD; OG/Twitter metadata; canonical and hreflang | `public/index.html`, `public/en.html` |
| Curated `llms.txt` | `public/llms.txt` |
| Robots policy: AI use allowed, training not authorized, demo allowed, private paths closed | `public/robots.txt` |
| Sitemap: English page, hreflang alternates, `lastmod`; legal URLs omitted because they redirect to AI Hub | `public/sitemap.xml` |
| Organization JSON-LD on generated legal pages | `src/lib/public-pages.ts` |
| Bilingual quote-form status messages | `public/js/quote-form.js` |
| Legal links point at the central AI Hub documents (kept in sync with `main`) | `public/index.html`, `public/en.html`, `public/llms.txt` |
| `/en` served by the Worker and embedded asset map | `wrangler.toml`, `scripts/sync-ui-assets.mjs` |
| Landing pages are hand-authored; the generator now writes the about page only | `scripts/sync-public-pages.mjs` |
| Markdown negotiation for anonymous `/` and `/en` (`Accept: text/markdown`), with `Vary: Accept` and `private, no-store` | `src/index.ts`, `src/lib/public-markdown.ts`, `public/markdown/home.ar.md`, `public/markdown/home.en.md` |
| Link headers on `/` and `/en`: hreflang alternates, sitemap, `describedby` llms.txt | `src/index.ts` |
| Unit test for the Markdown preference parser | `tests/public-markdown.test.mjs` |

Expected effect on the diagnostics after deployment: `www.mizanconsult.com`
Level 1 should reach 5/5 if Cloudflare accepts the `Content-Signal` robots
directive and the Markdown response; Link Headers should complete one Level 2
item. API Catalog, Auth.md, Level 3 and Commerce remain **not applicable** to
this host until an agent workspace or checkout exists. The AI crawler challenge,
forced HTTPS, HSTS and host redirect are unchanged until the Cloudflare settings
are changed.

## 4. Remaining blockers and exact manual steps

1. **AI crawler challenge** (Cloudflare dashboard → zone `mizanconsult.com`):
   inspect Security → Bots, WAF managed rules and custom rules, and AI Crawl
   Control. If the business wants AI agents to read the public site, allow the
   intended verified crawlers (for example GPTBot, ClaudeBot, PerplexityBot,
   Googlebot, Bingbot) instead of challenging every non-browser client. Keep
   `/api/`, `/agents/`, `/client`, `/dashboard` and `/login` protected.
2. **Always Use HTTPS**: SSL/TLS → Edge Certificates → enable Always Use HTTPS.
3. **HSTS**: SSL/TLS → Edge Certificates → enable HSTS after confirming every
   subdomain (including `ai.` and the Voice WebSocket origin) is HTTPS-only.
4. **Canonical host**: choose www or apex and add a 301 Redirect Rule. The
   Zoho OAuth redirect URI is configured as `https://www.mizanconsult.com/...`,
   so this must be coordinated before redirecting www.
5. **Deploy this branch** after review (no automatic deployment was done):
   `npm run assets:check && npm test && npm run build`, then the normal
   Cloudflare deployment process.
6. **Rerun the Agent Readiness diagnostics** with an authenticated session and
   compare against the table above.

## 5. Validation performed

- `npm run assets:check` — public pages and embedded UI assets match source.
- `npm test` — 196 tests, 193 passed, 0 failed, 3 skipped.
- `npm run build` (Wrangler deploy dry-run) — succeeded.
- Static HTML checks: one `h1` per page, no duplicate IDs, no unclosed tags,
  valid JSON-LD, visible FAQ entries match FAQPage questions, internal links
  resolve, email/tel inputs declare `dir`.
- Markdown negotiation parser covered by `tests/public-markdown.test.mjs`.
- Runtime preview: **blocked** in this Android/PRoot environment because
  `workerd` fails to start (`__res_init: symbol not found`). No live rendering
  test was possible; Guest Browser screenshots return blank content.
