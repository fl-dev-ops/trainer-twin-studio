/**
 * Links in the copilot's replies: only the studio's own pages are clickable. Any other address (one the copilot may
 * have copied from a transcript, a knowledge file or an attachment) is shown as plain text, so a planted link can't be
 * clicked from the copilot (specs/copilot.md).
 */

/** The studio path an href points to ("/twin/x?tab=y#z"), or null when it leaves the studio or isn't a web link. */
export function studioPath(href: string | undefined | null, origin: string): string | null {
  const raw = href?.trim();
  if (!raw) return null;
  // "//host/path" is another site; a lone "/" path is the studio's.
  if (raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/\\")) return raw;
  try {
    const url = new URL(raw);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== new URL(origin).origin) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}
