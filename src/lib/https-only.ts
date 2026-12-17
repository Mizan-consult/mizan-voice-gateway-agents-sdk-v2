/**
 * Transport policy: credentials, API keys and customer data travel over TLS
 * only. Cloudflare terminates TLS for the custom domains, but a visitor can
 * still arrive over plain http, so the Worker refuses that itself instead of
 * relying on a dashboard setting.
 *
 * Loopback hosts are exempt: local development and tests run on http.
 */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isInsecureRequest(url: URL): boolean {
  return url.protocol !== "https:" && !LOOPBACK.has(url.hostname);
}

/**
 * Returns a response when the request arrived over plain http:
 * - pages (GET/HEAD) are redirected to the same URL over https,
 * - API calls, form posts and WebSocket upgrades are refused, because a
 *   redirect would resend a body or an upgrade over an untrusted hop.
 * Returns null when the request is fine.
 */
export function httpsOnlyResponse(request: Request, url: URL, headers: HeadersInit = {}): Response | null {
  if (!isInsecureRequest(url)) return null;
  const upgrade = request.headers.get("Upgrade");
  if (request.method !== "GET" && request.method !== "HEAD" || url.pathname.startsWith("/api/") || upgrade) {
    return new Response("HTTPS required", { status: 403, headers });
  }
  const target = new URL(url.toString());
  target.protocol = "https:";
  return new Response(null, { status: 301, headers: { ...Object.fromEntries(new Headers(headers)), location: target.toString() } });
}
