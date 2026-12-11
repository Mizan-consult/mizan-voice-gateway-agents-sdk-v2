// Authorized artifact retrieval responses.
//
// Protected content is always private/no-store. HTML is never executed in the
// privileged application origin: downloads are attachments, and the preview
// response carries a CSP sandbox that forces an opaque origin even when the
// viewer is embedded on the portal origin.
import type { ResolvedArtifact } from "./sources";

const baseHeaders = {
  "Cache-Control": "private, no-store, max-age=0",
  "Pragma": "no-cache",
  "Expires": "0",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function htmlPolicy(inline: boolean): string {
  return (inline ? "sandbox; " : "") +
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; " +
    "script-src 'none'; base-uri 'none'; form-action 'none'; " +
    "frame-ancestors " + (inline ? "'self'" : "'none'");
}

export function artifactContentResponse(artifact: ResolvedArtifact, disposition: "attachment" | "inline" = "attachment"): Response {
  const html = artifact.reference.mime.toLowerCase().startsWith("text/html");
  const headers: Record<string, string> = {
    ...baseHeaders,
    "Content-Type": artifact.reference.mime,
    "Content-Disposition": `${disposition}; filename="${artifact.content.filename}"`,
  };
  if (html) {
    headers["Content-Security-Policy"] = htmlPolicy(disposition === "inline");
    headers["X-Frame-Options"] = disposition === "inline" ? "SAMEORIGIN" : "DENY";
  }
  return new Response(artifact.content.body, { status: 200, headers });
}

export function artifactPreviewResponse(artifact: ResolvedArtifact): Response {
  if (!artifact.reference.preview.available) return new Response("Preview unavailable", { status: 404, headers: baseHeaders });
  return artifactContentResponse(artifact, "inline");
}
