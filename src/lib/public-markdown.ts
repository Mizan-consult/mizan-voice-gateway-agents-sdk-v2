// Anonymous, opt-in Markdown representations for the public landing pages.
//
// A client only gets Markdown when it explicitly ranks text/markdown at least as high as
// HTML. Requests carrying a cookie or authorization keep the normal HTML route, so an
// account session is never represented as an anonymous document. Responses must carry
// `Vary: Accept` and must not be shared in a cache.
export function prefersMarkdown(accept: string | null): boolean {
  let markdown = 0;
  let html = 0;
  for (const item of String(accept ?? '').split(',')) {
    const [rawType, ...params] = item.trim().toLowerCase().split(';');
    const type = rawType.trim();
    const quality = params.find((value) => value.trim().startsWith('q='));
    const token = quality?.trim().slice(2);
    const q = quality === undefined ? 1 : /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(token ?? '') ? Number(token) : 0;
    if (type === 'text/markdown') markdown = Math.max(markdown, q);
    if (type === 'text/html' || type === 'application/xhtml+xml' || type === '*/*') html = Math.max(html, q);
  }
  return markdown > 0 && markdown >= html;
}
