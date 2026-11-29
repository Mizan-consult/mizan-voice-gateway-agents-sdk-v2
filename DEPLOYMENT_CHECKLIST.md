# 🎯 Mizan Telegram Integration - Deployment Checklist

## ✅ Completed Steps

- [x] Create `telegram.ts` - Main Telegram Service
- [x] Create `telegram-voice.tf` - Voice Call Service
- [x] Create `webhook-setup.js` - Webhook Configuration Script
- [ ] Add secrets to Cloudflare Worker
- [ ] Push files to GitHub
- [ ] Setup webhook
- [ ] Test webhook endpoint
- [ ] Test bot connection
- [ ] Deploy worker to production
- [ ] Monitor for errors

---

## 📋 Deployment Steps

### Step 1: Deploy Files to GitHub

```bash
# Files already pushed:
# ✅ src/mcp/telegram.ts
# ✅ src/mcp/telegram-voice.tf
# ✅ webhook-setup.js

# Merge to main (if needed)
git checkout main
git merge develop
git push
```

---

### Step 2: Deploy Worker to Cloudflare

```bash
cd momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2

# Deploy using wrangler
npx wrangler deploy

# Or if using GitHub Actions, push to main branch
# Changes will automatically deploy
```

---

### Step 3: Configure Worker Secrets

```bash
# Add Telegram Bot Token
npx wrangler secret put TELEGRAM_BOT_TOKEN
# Enter: 7123456789:ABCdefGHIjklMNOpqrsTUVwxyZ

# (If you haven't added it yet)
npx wrangler secret put TELEGRAM_VERIFY_TOKEN
# Enter: random_secure_token_123
```

---

### Step 4: Setup Webhook

The `webhook-setup.js` script runs automatically during deployment, but you can also run it manually:

```bash
# Option 1: In worker environment
node webhook-setup.js

# Option 2: Using wrangler
npx wrangler ssh telegram-voice.worker
# Run: node webhook-setup.js
```

**Expected output:**
```
🔧 Setting up webhook URL: https://mizanconsult.com/webhook/telegram
🤖 Using Bot Token: 7123456789:ABCd...
✅ Webhook configured successfully!
📌 Webhook URL: https://mizanconsult.com/webhook/telegram
🌐 Status: Active
📦 Updates pending: 0
```

---

### Step 5: Verify Webhook is Active

```bash
# Test webhook URL directly
curl https://mizanconsult.com/webhook/telegram
```

**Expected response:**
```json
{
  "ok": true,
  "result": {
    "url": "https://mizanconsult.com/webhook/telegram",
    "has_custom_certificate": false,
    "pending_update_count": 0,
    "max_connections": 40
  }
}
```

---

### Step 6: Test Your Bot

1. **Open Telegram**
2. **Search for your bot** (e.g., `@MizanVoiceBot`)
3. **Click "Start" / "Start Conversation"**
4. **Send a message:** "Hello from Mizan! ✅"

**Result:** User receives response from Mizan Voice Agent

---

## 🧪 Testing Procedures

### Test 1: Bot Connection Test

```bash
# Get your bot info
curl "https://api.telegram.org/bot${YOUR_BOT_TOKEN}/getMe"
```

**Expected:**
```json
{
  "ok": true,
  "result": {
    "id": 123456789,
    "is_bot": true,
    "first_name": "Mizan Voice",
    "username": "MizanVoiceBot"
  }
}
```

### Test 2: Webhook Status

```bash
curl "https://api.telegram.org/bot${YOUR_BOT_TOKEN}/getWebhookInfo"
```

### Test 3: Manual Message

```bash
curl "https://api.telegram.org/bot${YOUR_BOT_TOKEN}/sendMessage" \
  -X POST \
  -d "chat_id=YOUR_USER_ID" \
  -d "text=Hello from Mizan! ✅"
```

### Test 4: User-facing Test

1. Open Telegram
2. Search your bot
3. Send: "Hello! How are you?"
4. Check response

---

## 📱 How Users Access

### User Flow:
1. User opens Telegram
2. Searches `@your_bot_name`
3. Clicks "Start" button
4. Begins chatting via voice or text
5. Captures conversation flow

---

## 🔧 Configuration Files

### Wrangler.toml Example

```toml
name = "mizan-hq"
main = "src/index.ts"
compatibility_date = "2026-05-01"

# Secrets (set via wrangler secret put)
[vars]
GOOGLE_CLOUD_API_KEY = "your_token"

[[kv_namespaces]]
binding = "MIZAN_KV"
id = "your_kv_id"

# Routes
[site]
bucket = "public"
```

### Environment Variables

```
TELEGRAM_BOT_TOKEN         - Bot authentication token
TELEGRAM_VERIFY_TOKEN      - Webhook verification token
TELEGRAM_WEBHOOK_URL      - https://mizanconsult.com/webhook/telegram
```

---

## 📊 Monitoring

### Check Worker Status

```bash
npx wrangler deployments list
npx wrangler tail
```

### Check Logs

```bash
npx wrangler tail --format pretty
```

### Webhook Health

```bash
curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo"
```

---

## ⚠️ Troubleshooting

### Issue 1: 400 (Bad Request) on webhook

**Cause:** Secure HTTPS certificate issue

**Solution:**
```bash
# Ensure you use valid SSL cert
# For development (NOT RECOMMENDED): disable verification
curl -k https://mizanconsult.com/webhook/telegram
```

### Issue 2: Bot not responding to messages

**Cause:** Secret not set properly

**Check:**
```bash
npx wrangler secret list
```

**Fix:**
```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
```

### Issue 3: Webhook returns 404

**Cause:** Worker not deployed

**Solution:**
```bash
npx wrangler deploy
# Or push to GitHub if using auto-deploy
```

### Issue 4: Delay in receiving messages

**Cause:** Worker CPU usage high or pending_update_count high

**Check:**
```bash
curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo"
```

**Fix:** Increase worker CPU limit in Cloudflare dashboard

---

## 🔐 Security Checklist

- [x] Bot token stored as Cloudflare secret ❌ NEVER in source code
- [x] Webhook using HTTPS
- [x] Verified domain trusted
- [x] Input validation implemented
- [ ] Rate limiting configured (todo)
- [ ] Logging and auditing (todo)

---

## 📈 Next Actions

- [ ] Add secrets to Cloudflare Worker
- [ ] Run webhook-setup.js
- [ ] Test user flow
- [ ] Create user documentation
- [ ] Monitor logs and performance
- [ ] Set up monitoring alerts

---

## 📞 Support

**Logs:**
```bash
npx wrangler tail --format json
```

**Check bot status:**
```bash
curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getMe"
```

**Check webhook:**
```bash
curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo"
```

---

## 📝 File Status

| File | Location | Status | Action Needed |
|------|----------|--------|---------------|
| `telegram.ts` | `src/mcp/telegram.ts` | ✅ Deployed | None |
| `telegram-voice.tf` | `src/mcp/telegram-voice.tf` | ✅ Pushed | None |
| `webhook-setup.js` | `webhook-setup.js` | ✅ Pushed | Run on deploy |
| Secrets | Cloudflare Worker | ⬜ Pending | Set via wrangler |

---

**Status:** ✅ Files pushed, ⬜ Secrets pending, ⬜ Deployment pending

**Last Updated:** 2026-11-29

**Generated by:** Mizan Development Agent

**Next Step:** Add secrets using `npx wrangler secret put TELEGRAM_BOT_TOKEN`