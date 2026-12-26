# WhatsApp BYON onboarding and readiness

This is the honest go-live guide for a tenant bringing its own WhatsApp number.
It does not promise a 10-minute setup by itself.

## When "10 minutes" is realistic

Only when all of these are already true:

- The customer owns a Meta business portfolio and a WhatsApp Business Account (WABA).
- The phone number is not active on the consumer WhatsApp app.
- The customer can receive the OTP for that number.
- The WABA has an approved display name and the app has the required permissions.
- The customer can create a permanent Meta access token with WhatsApp permissions.
- The number ID, WABA ID and token are available.
- `WHATSAPP_VERIFY_TOKEN`, `META_APP_SECRET`, `MIZAN_META_APP_ID` and `META_GRAPH_VERSION` are configured.
- The tenant subscription is active.
- The agent's knowledge and skills are already configured.

If any of these is missing, the setup can take hours or days (Meta review,
number verification, display-name approval). Do not promise 10 minutes before
the readiness check says `ready`.

## Current tenant path

1. Open the customer portal -> Channels -> WhatsApp.
2. Read the readiness checklist.
3. Enter the phone-number ID (`assetId`), WABA ID (`businessId`) and the Meta
   access token, then consent and connect.
4. Send a real message from a customer phone to the connected number.
5. Confirm the reply. `tested` becomes true only after the provider accepts a
   reply and returns a receipt.

The readiness endpoint is:

```
GET /api/client/channels/whatsapp/readiness
```

It reports six checks:

- platform channel enabled,
- HTTPS webhook origin,
- WhatsApp verify token,
- subscription allows customer messaging,
- number connected with a stored credential,
- a confirmed reply on the current connection.

## What the receipt proves

A provider receipt proves the provider accepted the reply. It does **not**
prove delivery to the recipient's phone or that the recipient read it.

## Known limits

- No Embedded Signup, WABA creation or phone-number registration is implemented.
  The tenant must already have the Meta assets and credentials.
- The reply path is text-only, with an optional quote.
- There is no template-message flow, so business-initiated messages outside the
  24-hour customer service window are not supported.
- Inbound webhook status/delivery receipts are not processed.
- `WHATSAPP_VERIFY_TOKEN` is still required even in customer-channel mode.
- Do not test against production WhatsApp traffic. Use a test number and a
  staging tenant.
