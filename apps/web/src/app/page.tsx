"use client";

/**
 * The link list.
 *
 * Two requests, polled together: the links themselves from DynamoDB and their click
 * totals from ClickHouse. They are separate endpoints because they are separate
 * stores with different consistency and different cost — joining them here, on the
 * slug, costs one `Map` lookup and keeps the API from inventing a join it would then
 * have to keep fast.
 *
 * The stored `clickCount` on a link is deliberately not what is shown. Nothing
 * increments it — clicks are counted in the analytics pipeline, never on the
 * redirect's critical path — so rendering it would print a confident zero next to a
 * link with thousands of visits.
 *
 * In demo mode the order is: the shorten box (the thing a visitor came to try),
 * a short explanation, then the showcase — curated links carrying real traffic,
 * readable by anyone, so populated analytics are visible before the visitor has
 * created anything — and last their own links, in a sandbox that expires them
 * within a day.
 */

import type { AnalyticsPreset, LinkApiResponse } from "@urlgen/shared";
import Link from "next/link";
import { useCallback, useState } from "react";

import { CopyButton } from "@/components/copy-button";
import { CreateLinkForm } from "@/components/create-link-form";
import { Panel } from "@/components/panel";
import { RangeSelector } from "@/components/range-selector";
import { VisitLink } from "@/components/visit-link";
import { api, browserTimeZone, type AnalyticsQueryInput } from "@/lib/api";
import { formatCount, formatDate, RANGE_LABELS } from "@/lib/format";
import { DEMO_MODE, DEMO_SANDBOX_HOURS } from "@/lib/identity";
import { usePoll } from "@/lib/use-poll";

interface DashboardData {
  links: LinkApiResponse[];
  totals: Map<string, { clicks: number; visitors: number }>;
}

export default function LinksPage() {
  const [range, setRange] = useState<AnalyticsPreset>("7d");
  /* Bumped after a create or delete so the poll refetches immediately rather than
     leaving the new link missing for up to a full interval. */
  const [revision, setRevision] = useState(0);
  const [timeZone] = useState(browserTimeZone);

  const fetcher = useCallback(async (): Promise<DashboardData> => {
    void revision;
    const [links, totals] = await Promise.all([api.listLinks(), api.totals({ range, timeZone })]);
    return {
      links: links.items,
      totals: new Map(totals.items.map((item) => [item.slug, item])),
    };
  }, [range, timeZone, revision]);

  const { data, error, isLoading, isRefreshing, refresh } = usePoll(fetcher);

  const reload = useCallback(() => {
    setRevision((current) => current + 1);
  }, []);

  const rangeSubtitle = `Clicks over ${(RANGE_LABELS[range] ?? range).toLowerCase()}`;

  return (
    <div className="space-y-6">
      {/* The one thing a visitor came to do goes first. */}
      <CreateLinkForm onCreated={reload} />

      {DEMO_MODE && <DemoNotice />}

      <div className="flex items-center justify-between gap-3">
        <h1 className="text-base font-semibold text-ink">
          {DEMO_MODE ? "Live demo" : "Your links"}
        </h1>
        <RangeSelector value={range} onChange={setRange} />
      </div>

      {DEMO_MODE && <ShowcasePanel query={{ range, timeZone }} subtitle={rangeSubtitle} />}

      <Panel
        title={DEMO_MODE ? "Your sandbox links" : "Links"}
        subtitle={rangeSubtitle}
        isLoading={isLoading}
        isRefreshing={isRefreshing}
        error={error}
        onRetry={refresh}
        isEmpty={data?.links.length === 0}
        emptyMessage={
          DEMO_MODE
            ? "Nothing here yet — shorten a URL above, open the short link, and watch the click arrive."
            : "No links yet — shorten one above."
        }
      >
        <ul className="divide-y divide-hairline">
          {data?.links.map((link) => (
            <LinkRow
              key={link.slug}
              link={link}
              totals={data.totals.get(link.slug)}
              onDeleted={reload}
            />
          ))}
        </ul>
      </Panel>
    </div>
  );
}

/** What the demo is, said once, above everything else. */
function DemoNotice() {
  return (
    <section className="rounded-lg border border-hairline bg-surface p-4 text-sm text-ink-2">
      <p className="font-medium text-ink">This is a live demo of URLGen.</p>
      <p className="mt-1">
        Short links resolve at Cloudflare&apos;s edge; every click flows asynchronously into
        ClickHouse and shows up here within seconds. The showcase below carries real traffic. Links
        you create live in a private sandbox tied to this browser and expire after{" "}
        {DEMO_SANDBOX_HOURS} hours. No account, and no IP address is ever stored.
      </p>
      <Link
        href="/how-it-works"
        className="mt-2 inline-block text-xs font-medium text-series-1 underline-offset-2 hover:underline"
      >
        How it works: architecture and design decisions →
      </Link>
    </section>
  );
}

interface ShowcaseData {
  links: LinkApiResponse[];
  totals: Map<string, { clicks: number; visitors: number }>;
}

/**
 * The curated, read-only links every visitor sees.
 *
 * Its own poll, so a failure here and a failure in the visitor's own list are
 * reported separately rather than one taking the other down.
 */
function ShowcasePanel({ query, subtitle }: { query: AnalyticsQueryInput; subtitle: string }) {
  const { range, timeZone } = query;
  const fetcher = useCallback(async (): Promise<ShowcaseData> => {
    const [links, totals] = await Promise.all([
      api.listShowcase(),
      api.showcaseTotals({ range, timeZone }),
    ]);
    return {
      links: links.items,
      totals: new Map(totals.items.map((item) => [item.slug, item])),
    };
  }, [range, timeZone]);

  const { data, error, isLoading, isRefreshing, refresh } = usePoll(fetcher);

  return (
    <Panel
      title="Showcase"
      subtitle={`${subtitle} · open one for the full analytics`}
      isLoading={isLoading}
      isRefreshing={isRefreshing}
      error={error}
      onRetry={refresh}
      isEmpty={data?.links.length === 0}
      emptyMessage="No showcase links yet."
    >
      <ul className="divide-y divide-hairline">
        {data?.links.map((link) => (
          <LinkRow key={link.slug} link={link} totals={data.totals.get(link.slug)} />
        ))}
      </ul>
    </Panel>
  );
}

/** One row; read-only (no delete) when no `onDeleted` is given. */
function LinkRow({
  link,
  totals,
  onDeleted,
}: {
  link: LinkApiResponse;
  totals: { clicks: number; visitors: number } | undefined;
  onDeleted?: () => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>(undefined);

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <Link
            href={`/links/${link.slug}`}
            className="font-medium text-ink underline-offset-2 hover:underline"
          >
            /{link.slug}
          </Link>
          <StatusBadge status={link.status} />
        </div>
        <p className="mt-0.5 truncate text-xs text-ink-3" title={link.targetUrl}>
          {link.targetUrl}
        </p>
      </div>

      <div className="flex items-center gap-4 text-right">
        <div>
          <p className="text-sm font-medium tabular-nums text-ink">
            {formatCount(totals?.clicks ?? 0)}
          </p>
          <p className="text-xs text-ink-3">clicks</p>
        </div>
        <div>
          <p className="text-sm font-medium tabular-nums text-ink">
            {formatCount(totals?.visitors ?? 0)}
          </p>
          <p className="text-xs text-ink-3">visitors</p>
        </div>
        <div className="hidden sm:block">
          <p className="text-xs text-ink-2">{formatDate(link.createdAt)}</p>
          <p className="text-xs text-ink-3">created</p>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <VisitLink link={link} />
        <CopyButton value={link.shortUrl} />
        {onDeleted !== undefined && (
          <button
            type="button"
            disabled={deleting}
            onClick={() => {
              setDeleting(true);
              setDeleteError(undefined);
              api.deleteLink(link.slug).then(
                () => {
                  onDeleted();
                },
                (caught: unknown) => {
                  setDeleting(false);
                  setDeleteError(caught instanceof Error ? caught.message : "Delete failed");
                },
              );
            }}
            className="rounded border border-hairline px-2 py-0.5 text-xs text-ink-2 hover:bg-plane disabled:opacity-50"
          >
            {deleting ? "Deleting…" : "Delete"}
          </button>
        )}
      </div>

      {deleteError !== undefined && (
        <p role="alert" className="w-full text-xs text-critical">
          {deleteError}
        </p>
      )}
    </li>
  );
}

function StatusBadge({ status }: { status: LinkApiResponse["status"] }) {
  if (status === "active") {
    return null;
  }
  /* Colour is never the only signal — the word is the label, and the colour only
     reinforces it. */
  return (
    <span className="rounded-full border border-hairline px-2 py-0.5 text-[10px] uppercase tracking-wide text-warning">
      {status}
    </span>
  );
}
