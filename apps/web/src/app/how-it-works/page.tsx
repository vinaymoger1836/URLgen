/**
 * "How it works" — the page a recruiter or interviewer reads to understand the
 * system without opening the code.
 *
 * Written in two layers on purpose: the top half (what it is, how to try it, the
 * three paths through the system) assumes no engineering background; the bottom
 * half (the life of one click, the decisions and the numbers) is for the
 * interviewer who wants to know why it is built this way and not the obvious way.
 *
 * Static content, so a server component: no JavaScript ships for it.
 */

import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";

import { REPO_URL } from "@/lib/site";

export const metadata: Metadata = {
  title: "How it works · URLGen",
  description:
    "Architecture of URLGen: edge-resolved redirects on Cloudflare, asynchronous click analytics in ClickHouse, and a source of truth in DynamoDB.",
};

const SHORT_DOMAIN = process.env.NEXT_PUBLIC_SHORT_DOMAIN ?? "localhost:8787";

interface Stage {
  title: string;
  where: string;
  detail: string;
}

/** The three journeys through the system, each drawn as a lane. */
const LANES: { name: string; summary: string; stages: Stage[] }[] = [
  {
    name: "1 · Someone clicks a short link",
    summary: "Answered at the edge, usually without touching the server at all.",
    stages: [
      { title: "Visitor", where: "anywhere", detail: `${SHORT_DOMAIN}/aBc1234` },
      {
        title: "Nearest Cloudflare data center",
        where: "Cloudflare Worker",
        detail: "Checks the slug is well-formed. No server round trip.",
      },
      {
        title: "Edge cache lookup",
        where: "Workers KV",
        detail: "Hit: the destination is right there. A miss asks the API once and caches it.",
      },
      {
        title: "302 redirect",
        where: "Back to the visitor",
        detail: "26 ms p50 from India. The visitor is on their way before anything is recorded.",
      },
    ],
  },
  {
    name: "2 · The click is recorded",
    summary: "After the redirect has been sent, so tracking can never slow it down.",
    stages: [
      {
        title: "Fire-and-forget",
        where: "Worker, after responding",
        detail: "Country, browser and referrer are handed off in the background.",
      },
      {
        title: "Ingest",
        where: "API on AWS EC2",
        detail: "Browser parsed; IP replaced by a salted, daily-rotating hash, then discarded.",
      },
      {
        title: "Buffer",
        where: "Redis",
        detail: "Clicks queue up durably so the database receives batches, not single rows.",
      },
      {
        title: "Batch insert + rollups",
        where: "ClickHouse",
        detail: "Hourly and daily summaries are maintained automatically on every insert.",
      },
    ],
  },
  {
    name: "3 · The owner checks the dashboard",
    summary: "This website. It reads the API directly from your browser.",
    stages: [
      {
        title: "Dashboard",
        where: "Next.js on Vercel",
        detail: "Static pages; all data is fetched from the browser and refreshed every 15 s.",
      },
      {
        title: "API",
        where: "Fastify on AWS EC2",
        detail: "Checks you own the link before any analytics query runs.",
      },
      {
        title: "Links",
        where: "DynamoDB",
        detail: "The source of truth: who owns what, where it points, when it expires.",
      },
      {
        title: "Analytics",
        where: "ClickHouse (+ Redis cache)",
        detail: "Charts come from pre-aggregated rollups, cached for 15 seconds.",
      },
    ],
  },
];

/** One click, end to end, with what happens at each moment. */
const LIFE_OF_A_CLICK: { at: string; what: string }[] = [
  {
    at: "the request",
    what: "The request reaches the nearest of Cloudflare's 300+ data centers and the Worker starts. It has a 10 ms CPU budget, so it does almost nothing: validate the slug, read one KV key.",
  },
  {
    at: "one KV read",
    what: "KV returns a compact blob — target, status, expiry. The Worker re-checks expiry and status itself, so an expired or disabled link stops immediately rather than whenever a cache entry lapses.",
  },
  {
    at: "the redirect",
    what: "302 sent, with `Cache-Control: private, no-store`. Measured from India through the Mumbai edge: 26 ms p50, 41 ms p95, round trip. Everything after this point is invisible to the visitor.",
  },
  {
    at: "after the response",
    what: "`ctx.waitUntil()` POSTs the click to the origin with a per-click idempotency key minted at the edge. If the origin is down, the POST fails quietly — the redirect already happened.",
  },
  {
    at: "moments later",
    what: "The API parses the User-Agent (kept off the edge's CPU budget), turns the IP into HMAC(daily salt, IP + UA + slug), discards the IP, and pushes the row onto a capped Redis list.",
  },
  {
    at: "within 5 seconds",
    what: "The flusher moves a batch to an in-flight list, inserts it into ClickHouse in one statement, and only then acknowledges it. A crash in between replays the batch; a dedup token makes the replay harmless.",
  },
  {
    at: "the next refresh",
    what: "Materialized views have already rolled the batch into hourly and daily tables. The dashboard polls every 15 seconds; in the live test the click was on screen within 20.",
  },
];

/** For the interviewer: each choice, and what it was chosen over. */
const DECISIONS: { title: string; body: string }[] = [
  {
    title: "Resolve at the edge, not at the origin",
    body: "Redirects are read-heavy, latency-critical and global. A single-region database would cross an ocean for half the world. Each tier caches the one below it — Workers KV → Redis → DynamoDB — and only DynamoDB is the source of truth.",
  },
  {
    title: "302, not 301",
    body: "Browsers cache a 301 essentially forever. Edits would never reach anyone who had already followed the link, and repeat clicks would never reach the edge — so they would never be counted.",
  },
  {
    title: "Tracking never sits on the critical path",
    body: "The click is recorded after the response, inside `waitUntil()`. Verified by killing the origin: cached links kept redirecting in single-digit milliseconds while the tracking call timed out in the background.",
  },
  {
    title: "Random slugs and a conditional write, not a counter",
    body: "A sequential counter needs coordination and makes links enumerable. A random 7-character base62 slug is written with `attribute_not_exists` and retried on the rare collision — atomic, lock-free, no read-before-write.",
  },
  {
    title: "Three stores, each matched to one access pattern",
    body: "KV for global point reads, DynamoDB for keyed writes with conditions, ClickHouse for append-only events aggregated over time ranges. One database for all three would be wrong in a different way for each.",
  },
  {
    title: "Unique visitors merge; they never add",
    body: "Two hours with 1 unique visitor each are not 2 visitors if it was the same person. Rollups store HyperLogLog states and read them with `uniqMerge`, never `sum`.",
  },
  {
    title: "No IP address is ever stored",
    body: "Uniques are an HMAC with a salt that rotates daily (so one person is not trackable across days) and is scoped per link (so two links cannot be joined). A test asserts the schema has no IP column at all.",
  },
  {
    title: "Replays are harmless — including in the rollups",
    body: "ClickHouse deduplicates a replayed insert into the raw table, but by default not into materialized views. An integration test caught the dashboard double-counting; the fix needs a dedup window on every rollup table plus a setting on the insert.",
  },
  {
    title: "Abuse controls that survive the open internet",
    body: "Google Safe Browsing on create plus a daily re-scan; a Redis sliding-window-log rate limiter in Lua (a fixed window admits a double burst at its boundary); takedowns that record who disabled a link, so an owner cannot switch one back on.",
  },
  {
    title: "A public demo without accounts",
    body: "Each browser mints a random `sandbox-<uuid>` identity. 122 random bits make it a capability rather than a name: visitors cannot see each other's links, and sandbox links expire within 24 hours.",
  },
];

const NUMBERS: { value: string; label: string }[] = [
  { value: "26 ms", label: "redirect p50, Mumbai edge (p95 41 ms)" },
  { value: "0", label: "origin calls on a cache-hit redirect" },
  { value: "757", label: "automated tests, incl. real Redis, ClickHouse, DynamoDB" },
  { value: "$0", label: "per month — every service on a free tier" },
];

const STACK = [
  "Cloudflare Workers + KV",
  "AWS DynamoDB",
  "AWS EC2 + Docker Compose",
  "ClickHouse",
  "Redis",
  "Node 24 · Fastify 5",
  "TypeScript (strict) · Zod",
  "Next.js 16 · React 19",
  "Caddy (auto-HTTPS)",
  "GitHub Actions + OIDC",
  "Vitest · workerd",
];

export default function HowItWorksPage() {
  return (
    <article className="space-y-10 pb-10">
      <header className="space-y-3">
        <Link href="/" className="text-xs text-ink-3 hover:text-ink-2">
          ← Live demo
        </Link>
        <h1 className="text-2xl font-semibold text-ink">How URLGen works</h1>
        <p className="max-w-3xl text-sm leading-relaxed text-ink-2">
          URLGen is a URL shortener built like a production system. Short links are answered by
          Cloudflare&apos;s global edge network in milliseconds, every click is recorded in the
          background into an analytics database, and the dashboard shows who clicked, from where and
          on what — without ever storing an IP address.
        </p>
        <dl className="grid grid-cols-2 gap-3 pt-2 sm:grid-cols-4">
          {NUMBERS.map((item) => (
            <div key={item.label} className="rounded-lg border border-hairline bg-surface p-3">
              <dt className="sr-only">{item.label}</dt>
              <dd className="text-xl font-semibold tabular-nums text-ink">{item.value}</dd>
              <dd className="mt-0.5 text-xs leading-snug text-ink-3">{item.label}</dd>
            </div>
          ))}
        </dl>
      </header>

      <Section title="Try it in 30 seconds">
        <ol className="grid gap-3 sm:grid-cols-3">
          {[
            ["Shorten", "On the demo page, paste any URL and press Shorten."],
            ["Click", "Open the short link — in another browser or on your phone, even better."],
            [
              "Watch",
              "Open the link on the dashboard. Your click appears within about 15 seconds, with country, device and browser.",
            ],
          ].map(([title, body], index) => (
            <li key={title} className="rounded-lg border border-hairline bg-surface p-4">
              <p className="text-xs font-medium text-series-1">Step {index + 1}</p>
              <p className="mt-1 text-sm font-medium text-ink">{title}</p>
              <p className="mt-1 text-xs leading-relaxed text-ink-2">{body}</p>
            </li>
          ))}
        </ol>
        <p className="text-xs text-ink-3">
          No account needed. Demo links live in a private sandbox tied to your browser and expire
          after 24 hours.
        </p>
      </Section>

      <Section
        title="Three paths through the system"
        intro="Every request belongs to one of these. The first is the one that has to be fast; the second is the one that has to be reliable; the third is this website."
      >
        <div className="space-y-4">
          {LANES.map((lane) => (
            <Lane key={lane.name} {...lane} />
          ))}
        </div>
      </Section>

      <div className="border-t border-hairline pt-8">
        <p className="text-xs font-medium uppercase tracking-wide text-ink-3">For engineers</p>
      </div>

      <Section title="The life of one click">
        <ol className="relative space-y-4 border-l border-hairline pl-5">
          {LIFE_OF_A_CLICK.map((step) => (
            <li key={step.at} className="relative">
              <span
                aria-hidden
                className="absolute -left-[25px] top-1.5 h-2 w-2 rounded-full bg-series-1"
              />
              <p className="text-xs font-medium tabular-nums text-series-1">{step.at}</p>
              <p className="mt-0.5 max-w-3xl text-sm leading-relaxed text-ink-2">
                <Code text={step.what} />
              </p>
            </li>
          ))}
        </ol>
      </Section>

      <Section
        title="Design decisions"
        intro="Each of these was chosen over a simpler alternative, for a reason that shows up under real traffic."
      >
        <div className="grid gap-3 sm:grid-cols-2">
          {DECISIONS.map((decision) => (
            <div key={decision.title} className="rounded-lg border border-hairline bg-surface p-4">
              <h3 className="text-sm font-medium text-ink">{decision.title}</h3>
              <p className="mt-1.5 text-xs leading-relaxed text-ink-2">
                <Code text={decision.body} />
              </p>
            </div>
          ))}
        </div>
      </Section>

      <Section title="Built with">
        <ul className="flex flex-wrap gap-2">
          {STACK.map((item) => (
            <li
              key={item}
              className="rounded-full border border-hairline bg-surface px-3 py-1 text-xs text-ink-2"
            >
              {item}
            </li>
          ))}
        </ul>
      </Section>

      <Section title="Read more">
        <ul className="space-y-1.5 text-sm">
          <ExternalLink href={REPO_URL}>Source code on GitHub</ExternalLink>
          <ExternalLink href={`${REPO_URL}/blob/main/THREAT_MODEL.md`}>
            Threat model: 22 threats, each mapped to its mitigation and the test that pins it
          </ExternalLink>
          <ExternalLink href={`${REPO_URL}/blob/main/DEPLOY.md`}>
            Deployment runbook: how it runs live for $0
          </ExternalLink>
        </ul>
      </Section>
    </article>
  );
}

function Section({
  title,
  intro,
  children,
}: {
  title: string;
  intro?: string;
  children: ReactNode;
}) {
  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-base font-semibold text-ink">{title}</h2>
        {intro !== undefined && (
          <p className="mt-1 max-w-3xl text-sm leading-relaxed text-ink-2">{intro}</p>
        )}
      </div>
      {children}
    </section>
  );
}

/**
 * One path, drawn left to right on wide screens and top to bottom on narrow ones.
 *
 * Plain cards and text rather than an image, so it reflows on a phone, works in
 * dark mode, and a screen reader reads it as the ordered list it is.
 */
function Lane({ name, summary, stages }: { name: string; summary: string; stages: Stage[] }) {
  return (
    <div className="rounded-lg border border-hairline bg-surface p-4">
      <p className="text-sm font-medium text-ink">{name}</p>
      <p className="mt-0.5 text-xs text-ink-3">{summary}</p>
      <ol className="mt-3 flex flex-col gap-2 md:flex-row md:items-stretch">
        {stages.map((stage, index) => (
          <li key={stage.title} className="flex flex-col gap-2 md:flex-1 md:flex-row">
            <div className="flex-1 rounded-md border border-hairline bg-plane p-3">
              <p className="text-[11px] font-medium uppercase tracking-wide text-series-1">
                {stage.where}
              </p>
              <p className="mt-1 text-sm font-medium text-ink">{stage.title}</p>
              <p className="mt-1 text-xs leading-snug text-ink-2">{stage.detail}</p>
            </div>
            {index < stages.length - 1 && (
              <span aria-hidden className="self-center text-ink-3 md:px-0.5">
                <span className="md:hidden">↓</span>
                <span className="hidden md:inline">→</span>
              </span>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Renders `backticked` spans as inline code; everything else as plain text. */
function Code({ text }: { text: string }) {
  return (
    <>
      {text.split(/(`[^`]+`)/).map((part, index) =>
        part.startsWith("`") && part.endsWith("`") ? (
          <code key={index} className="rounded bg-plane px-1 py-0.5 text-[0.85em] text-ink">
            {part.slice(1, -1)}
          </code>
        ) : (
          part
        ),
      )}
    </>
  );
}

function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <li>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-series-1 underline-offset-2 hover:underline"
      >
        {children} ↗
      </a>
    </li>
  );
}
