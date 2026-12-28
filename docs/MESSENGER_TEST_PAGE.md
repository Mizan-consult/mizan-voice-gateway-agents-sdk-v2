# Test a private Page reply and a public post

Use a test Page and a Meta account with the appropriate app role and Page access. Apply `migration-messenger.sql` to the test D1 database after the company migrations. Enable company operations, configure the existing Graph version and contact encryption key, and set Worker secrets `META_APP_SECRET` and `META_VERIFY_TOKEN`. The latter is a separate shared verification string. Configure the Page access token in the signed-in Mizan workspace.

In Messenger settings configure the callback URL `https://<test-worker>/webhooks/meta/messenger` and the matching verify token. Subscribe the linked Page to the app and its `messages` field. Confirm the token grants messaging access for this Page.

1. Send the Page a text message from a test account. Select the tenant in the Mizan workspace and open the Messenger inbox. Confirm the conversation identifier and inbound text.
2. Review the private reply and approve sending. Verify the reply in the original conversation. A Graph message ID records acceptance. Check the Page inbox manually after an ambiguous outcome. This flow supports inbound text and standard replies within 24 hours.
3. For a public post, approve a content task, review its text and Page name and use the separate publish button. Match the returned post ID to the test Page feed.
4. For WhatsApp, use Meta's WhatsApp test number and a verified test recipient in API Setup. Verify a provider test message and inbound webhook before integrating the channel into the portal.
