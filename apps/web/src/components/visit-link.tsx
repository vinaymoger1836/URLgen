/**
 * Opens a link's short URL in a new tab.
 *
 * The short URL, not the destination, on purpose: the visit goes through the real
 * edge redirect and is counted like any other click, so someone trying the demo
 * can come back to this tab and watch their own click arrive. It also shows up in
 * the referrer breakdown as this dashboard's host, because `rel` omits
 * `noreferrer` and browsers send only the origin across sites by default.
 *
 * Rendered only for active links: a disabled or expired one would open an error
 * page, which is a confusing thing for a button labelled "Visit" to do.
 */

import type { LinkApiResponse } from "@urlgen/shared";

export function VisitLink({
  link,
}: {
  link: Pick<LinkApiResponse, "shortUrl" | "status" | "slug">;
}) {
  if (link.status !== "active") {
    return null;
  }

  return (
    <a
      href={link.shortUrl}
      target="_blank"
      rel="noopener"
      aria-label={`Visit /${link.slug} in a new tab`}
      className="shrink-0 rounded border border-hairline px-2 py-0.5 text-xs text-ink-2 hover:bg-plane"
    >
      Visit ↗
    </a>
  );
}
