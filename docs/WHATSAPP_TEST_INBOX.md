# WhatsApp test inbox

This integration connects one Meta test phone number to one existing tenant per Worker environment. Use a staging Worker, its own D1 database and an administrator account. Text messages are stored encrypted. The operation uses no model calls.

1. Apply the existing company migrations and migration-whatsapp.sql to staging. Set COMPANY_OPERATIONS=enabled, WHATSAPP_TENANT to the existing tenant slug and WHATSAPP_PHONE_ID to the **Phone Number ID** in Meta API Setup. Configure META_GRAPH_VERSION to an API version supported by the app.
2. Configure Worker secrets META_APP_SECRET (from the Meta app), WHATSAPP_VERIFY_TOKEN (a random value you choose), WHATSAPP_ACCESS_TOKEN (granted whatsapp_business_messaging for this number), and the existing CONTACT_ENC_KEY. Keep tokens out of source control. Renew the temporary test access token if it expires.
3. Deploy this branch to staging. In WhatsApp webhook settings, enter https://<staging-worker>/webhooks/meta/whatsapp and the matching verify token. Subscribe the app to the WhatsApp Business Account and the messages field. Record the previous callback if changing an existing app subscription.
4. Send a fresh text from the verified recipient phone to the test number. In the Mizan workspace choose the matching tenant and open واتساب → عرض رسائل واتساب. Check the sender and message, write a reply and approve the exact text and destination. Open the same conversation on the recipient phone to verify arrival. Graph acceptance alone does not establish delivery.
5. This test flow supports one approved reply per incoming text within 24 hours. A repeated webhook or approval reuses the same message record. If the API result is uncertain, verify receipt in the test conversation before taking further action.
