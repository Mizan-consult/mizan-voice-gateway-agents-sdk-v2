/**
 * 🤖 Main entry point - Add webhook routing here
 */

// Import webhook connector
import { handleWebhookRequest } from './lib/webhook-handler';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // === Webhook Routing ===
    if (url.pathname === '/webhook' || url.pathname === '/webhook-test') {
      return await handleWebhookRequest(request, env);
    }

    // Keep existing routing...
    await import('./lib/agent'); // Example: your existing agent module

    return new Response('Not Found', { status: 404 });
  }
};