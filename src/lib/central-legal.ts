/**
 * The canonical legal documents are hosted once, on AI Hub. Every Mizan product links
 * there instead of keeping its own copy, so one revision applies everywhere.
 */
export const CENTRAL_LEGAL = {
  privacy: 'https://ai.mizanconsult.com/privacy',
  terms: 'https://ai.mizanconsult.com/terms',
} as const;

const LEGAL_PATHS: Record<string, string> = {
  '/privacy': CENTRAL_LEGAL.privacy,
  '/privacy.html': CENTRAL_LEGAL.privacy,
  '/terms': CENTRAL_LEGAL.terms,
  '/terms.html': CENTRAL_LEGAL.terms,
};

/** The central document for a legacy local path, or null if this path is not legal. */
export function centralLegalTarget(pathname: string): string | null {
  return LEGAL_PATHS[pathname] ?? null;
}
