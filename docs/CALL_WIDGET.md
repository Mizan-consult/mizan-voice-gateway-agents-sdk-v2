# Embeddable call widget

A tenant puts a call button on its own website without sending visitors away:
a floating launcher opens the existing call page in an iframe panel styled as a
call card (identity, live timer, end-call control).

## URLs

- `https://<host>/widget/<slug>.js` - the script to paste (canonical).
- `/call/:slug` - public pre-call lobby with launch button, microphone check, QR and share links; `/call` redirects to `/call/mizan-hq`.
- `/c/:slug` - the actual public voice call page opened by the widget and lobby.
- `https://<host>/widget/<slug>` - the call page in widget mode (redirects to
  `/c/<slug>/embed`).
- `/embed/<slug>.js` - alias of the script, kept for older share links.

The client portal's share page (`GET /api/client/share-links`) is signed-session
only and returns `widget_url` / `widget_code` (and the older `embed_url` /
`embed_code`, now the same widget URL), plus the direct call link and social share
URLs. The public landing `#call` section and `/call/:slug` lobby use the same
official widget/link; without a session they keep browser-local default state.

## Embed

```html
<script src="https://www.mizanconsult.com/widget/mizan-hq.js" async></script>
```

Customisation with data attributes (all optional):

```html
<script
  src="https://www.mizanconsult.com/widget/mizan-hq.js"
  data-color="#1BA6B8"     <!-- accent; default is the tenant theme color -->
  data-position="right"    <!-- launcher side; default left -->
  data-label="اتصل بينا"   <!-- launcher text -->
  data-title="شركة النور"  <!-- panel title; default is the tenant name -->
  data-subtitle="خدمة العملاء"
  data-auto-open="1">
</script>
```

## Behaviour and limits

- The panel only mounts an iframe on origins the Worker trusts: its own
  origin, plus `https://<tenant.domain>` when the tenant has a verified
  domain. Any other host sees a link to the standalone call page instead.
- The call itself runs inside `/c/<slug>/embed`, with the same admission
  ticket, tenant routing and privacy rules as the standalone page. The widget
  adds no new call path and no new credential.
- One widget per page (`data-mizan-widget` guard); closing the panel removes
  the iframe and stops the timer.
- Styles live on the injected elements and the widget's own `mzw-` classes, so
  the host page CSS does not reshape it.
- Landing and call-lobby QR codes are generated locally with the vendored
  `qrcode-generator` library (MIT, Kazuhiko Arase) in
  `public/js/qrcode-generator.js`; no external QR image service is called.
- Tests: `npm run test:widget` (runs the generated script against a DOM stub).
