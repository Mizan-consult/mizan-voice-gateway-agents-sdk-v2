/**
 * 📋 Webhook Setup Script for Mizan Voice Agent
 * 
 * Setup up Telegram webhook URL to receive messages
 */

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WEBHOOK_URL = "https://mizanconsult.com/webhook/telegram";

console.log(`🔧 Setting up webhook URL: ${WEBHOOK_URL}`);

// Function to setup webhook
async function setupWebhook() {
  // Check if token exists
  if (!TELEGRAM_BOT_TOKEN) {
    console.error("❌ ERROR: TELEGRAM_BOT_TOKEN not found!");
    console.log("   Set it using: wrangler secret put TELEGRAM_BOT_TOKEN");
    process.exit(1);
  }

  console.log(`🤖 Using Bot Token: ${TELEGRAM_BOT_TOKEN.substring(0, 10)}...`);

  const response = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: WEBHOOK_URL,
        drop_pending_updates: true,
        allowed_updates: ['message', 'edited_message', 'callback_query']
      })
    }
  );

  const data = await response.json();

  if (data.ok) {
    console.log("✅ Webhook configured successfully!");
    console.log(`📌 Webhook URL: ${WEBHOOK_URL}`);
    console.log(`🌐 Status: Active`);
    console.log(`📦 Updates pending: ${data.result?.pending_update_count || 0}`);
  } else {
    console.error("❌ Failed to setup webhook:");
    console.error(`   Code: ${data.error_code}`);
    console.error(`   Message: ${data.description}`);
    console.log("\n📊 Response:");
    console.log(JSON.stringify(data, null, 2));
  }
}

// Run setup
setupWebhook();