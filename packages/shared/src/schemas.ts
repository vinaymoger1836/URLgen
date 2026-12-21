/**
 * Zod schemas shared across the edge worker, the API and the web app.
 *
 * Every boundary parses through these — HTTP bodies, KV values, and the internal
 * resolve contract. One definition means the three services cannot drift apart.
 */

import { z } from "zod";

import { validateCustomSlug, type SlugRejectionReason } from "./slug.js";
import { ALLOWED_PROTOCOLS, MAX_URL_LENGTH, parseUrl } from "./url.js";

const SLUG_REJECTION_MESSAGES: Readonly<Record<SlugRejectionReason, string>> = {
  "too-short": "slug must be at least 3 characters",
  "too-long": "slug must be at most 32 characters",
  "invalid-characters": "slug may only contain letters, digits, hyphen and underscore",
  "leading-or-trailing-separator": "slug may not start or end with a hyphen or underscore",
  reserved: "slug is reserved by the platform",
};

/**
 * A URL we are willing to shorten.
 *
 * Phase 0 covers the structural rules. Network-level defences (private-range and
 * metadata-endpoint blocking, Safe Browsing lookups) land in Phase 1, where the
 * API can resolve hostnames and call out.
 */
export const targetUrlSchema = z
  .string()
  .trim()
  .min(1, "url is required")
  .max(MAX_URL_LENGTH, `url must be at most ${MAX_URL_LENGTH} characters`)
  .superRefine((value, ctx) => {
    const url = parseUrl(value);
    if (!url) {
      ctx.addIssue({ code: "custom", message: "url must be a valid absolute URL" });
      return;
    }
    if (!ALLOWED_PROTOCOLS.includes(url.protocol)) {
      ctx.addIssue({ code: "custom", message: "url must use http or https" });
    }
    if (url.username !== "" || url.password !== "") {
      ctx.addIssue({ code: "custom", message: "url must not embed credentials" });
    }
    if (url.hostname === "") {
      ctx.addIssue({ code: "custom", message: "url must include a hostname" });
    }
  });

export const customSlugSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const result = validateCustomSlug(value);
    if (!result.valid) {
      ctx.addIssue({ code: "custom", message: SLUG_REJECTION_MESSAGES[result.reason] });
    }
  });

/** An absolute point in time, accepted as an ISO-8601 string. */
export const timestampSchema = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), "must be an ISO-8601 timestamp");

/**
 * `disabled` is an administrative action (abuse), `deleted` is the owner removing
 * their own link. Both are soft — the row stays so the slug is never recycled and
 * historical analytics keep resolving.
 */
export const linkStatusSchema = z.enum(["active", "disabled", "expired", "deleted"]);

export const createLinkRequestSchema = z.object({
  url: targetUrlSchema,
  customSlug: customSlugSchema.optional(),
  expiresAt: timestampSchema.optional(),
});

/** What Google's Safe Browsing lookup concluded. `unknown` includes "never asked". */
export const safeBrowsingVerdictSchema = z.enum(["safe", "malicious", "unknown"]);

export const linkRecordSchema = z.object({
  slug: z.string(),
  targetUrl: z.string(),
  ownerId: z.string(),
  status: linkStatusSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  expiresAt: timestampSchema.optional(),
  urlHash: z.string(),
  clickCount: z.number().int().nonnegative(),
  /** Set when the target hostname is internationalized — surfaced for abuse review. */
  punycode: z.boolean().optional(),
  /**
   * The last verdict, and when it was reached.
   *
   * Stored rather than only acted on, because a URL that was clean at creation can
   * stop being clean — so the re-scan needs to know which links it has looked at
   * recently, and an operator reviewing a report needs to know what the automated
   * check already thought. Absent on links created before this existed.
   */
  safeBrowsingVerdict: safeBrowsingVerdictSchema.optional(),
  verdictCheckedAt: timestampSchema.optional(),
  /**
   * Who disabled the link, when it is disabled.
   *
   * Without this an owner could undo a takedown: an operator (or the Safe Browsing
   * re-scan) disables a phishing link, and its owner `PATCH`es the status straight
   * back to `active`. Only an owner-disabled link can be re-enabled by its owner.
   * A disabled link with no value predates the field and is treated as operator-
   * disabled — failing closed, because the alternative fails open on exactly the
   * links moderation acted on.
   */
  disabledBy: z.enum(["owner", "operator"]).optional(),
});

/**
 * A link without its dedup hash.
 *
 * This is what a listing can return: the owner index projects only the attributes
 * the listing reads, and `urlHash` is deliberately not among them — paying GSI
 * write capacity to carry a hash no query reads would be waste. It is also exactly
 * what the API hands back, since the hash is internal bookkeeping either way.
 */
export const linkSummarySchema = linkRecordSchema.omit({ urlHash: true });

/**
 * What the API returns to a caller: the record minus internal bookkeeping.
 *
 * The Safe Browsing fields are dropped here rather than surfaced. They are an
 * operational signal — how recently the re-scan looked at a link, and what it
 * concluded — and publishing them would let anyone with a link probe the scanner's
 * coverage: which URLs have been checked, how stale the check is, and by
 * inference which destinations are worth trying before the next sweep.
 * `disabledBy` is dropped for the same reason: it is moderation state, and the
 * owner learns what they need from the refusal when they try to re-enable.
 */
export const linkResponseSchema = linkSummarySchema.omit({
  safeBrowsingVerdict: true,
  verdictCheckedAt: true,
  disabledBy: true,
});

/**
 * A link as it goes over the wire, including the fields only the API can supply.
 *
 * `shortUrl` depends on the configured short domain and `deduplicated` on what the
 * request did, so neither belongs on the stored record. Defined here rather than
 * assembled ad hoc at each send site so the dashboard can parse exactly what the
 * API promised to produce — one schema, both ends, no drift.
 */
export const linkApiResponseSchema = linkResponseSchema.extend({
  shortUrl: z.string(),
  /** Present on create: true when an existing link was returned instead of a new one. */
  deduplicated: z.boolean().optional(),
});

export const linkListResponseSchema = z.object({
  items: z.array(linkApiResponseSchema),
  cursor: z.string().optional(),
});

export const updateLinkRequestSchema = z
  .object({
    url: targetUrlSchema.optional(),
    expiresAt: timestampSchema.nullable().optional(),
    status: z.enum(["active", "disabled"]).optional(),
  })
  .refine(
    (patch) => Object.values(patch).some((value) => value !== undefined),
    "at least one field must be provided",
  );

/**
 * The compact blob stored in Workers KV.
 *
 * Field names are single characters because this value is read on every redirect;
 * the shorter the payload, the less there is to transfer and parse in the Worker's
 * 10ms CPU budget.
 */
export const kvLinkValueSchema = z.object({
  /** target url */
  u: z.string(),
  /** expiry, epoch milliseconds; absent means it never expires */
  e: z.number().int().positive().optional(),
  /** status */
  s: linkStatusSchema,
});

/**
 * The KV key for a slug.
 *
 * Defined here rather than in either service because both write it: the Worker on
 * cache-miss write-back, the origin on create/update/delete via the Cloudflare API.
 * A prefix keeps room for other key families in the same namespace later.
 */
export function kvLinkKey(slug: string): string {
  return `l:${slug}`;
}

/**
 * Backstop lifetime for a cached link, in seconds.
 *
 * Correctness never depends on this value: the origin overwrites the entry on
 * edit and purges it on delete, and expiry is re-checked from the blob on every
 * read. The TTL only bounds how long an entry nobody has touched survives.
 */
export const KV_MAX_TTL_SECONDS = 7 * 24 * 60 * 60;

/** Workers KV rejects any `expirationTtl` below this. */
export const KV_MIN_TTL_SECONDS = 60;

/**
 * The TTL to write a blob with, or `undefined` when it is not worth writing.
 *
 * A link expiring sooner than the backstop gets the shorter lifetime so the dead
 * entry evicts itself. A link expiring inside KV's 60-second floor is not written
 * at all — spending one of the day's 1000 writes on an entry that is about to be
 * wrong is worse than letting the next request miss.
 *
 * Shared because both writers need the identical rule: a Worker write-back that
 * outlived an origin write would resurrect a stale target.
 */
export function kvBackstopTtlSeconds(value: KvLinkValue, now: number): number | undefined {
  if (value.e === undefined) {
    return KV_MAX_TTL_SECONDS;
  }

  const remaining = Math.floor((value.e - now) / 1000);
  if (remaining < KV_MIN_TTL_SECONDS) {
    return undefined;
  }

  return Math.min(remaining, KV_MAX_TTL_SECONDS);
}

export type CreateLinkRequest = z.infer<typeof createLinkRequestSchema>;
export type UpdateLinkRequest = z.infer<typeof updateLinkRequestSchema>;
export type LinkRecord = z.infer<typeof linkRecordSchema>;
export type LinkSummary = z.infer<typeof linkSummarySchema>;
export type LinkResponse = z.infer<typeof linkResponseSchema>;
export type LinkApiResponse = z.infer<typeof linkApiResponseSchema>;
export type LinkListResponse = z.infer<typeof linkListResponseSchema>;
export type LinkStatus = z.infer<typeof linkStatusSchema>;
export type KvLinkValue = z.infer<typeof kvLinkValueSchema>;
export type SafeBrowsingVerdictValue = z.infer<typeof safeBrowsingVerdictSchema>;
