/** Link CRUD. The write path — the read path lives at the edge. */

import {
  assessUrlSafety,
  createLinkRequestSchema,
  isWellFormedSlug,
  linkApiResponseSchema,
  updateLinkRequestSchema,
  urlDedupHash,
  type ErrorCode,
  type LinkApiResponse,
  type LinkRecord,
  type LinkSummary,
  type UrlSafetyIssue,
  type UrlSafetyResult,
} from "@urlgen/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";

import type { Config } from "../config.js";
import { isExpired, sendError, shortUrlFor, toKvLinkValue } from "../http/helpers.js";
import {
  canRead,
  identityPolicy,
  resolveCaller,
  resolveListOwner,
  sandboxExpiryCap,
} from "../http/identity.js";
import { clientIp, enforceRateLimit } from "../http/rate-limit.js";
import type { EdgeCache } from "../repositories/edge-cache.js";
import type { RateLimiter } from "../repositories/rate-limiter.js";
import {
  LinkNotFoundError,
  SlugAllocationError,
  SlugUnavailableError,
  type LinkRepository,
} from "../repositories/link-repository.js";
import type { UrlSafetyChecker } from "../services/safe-browsing.js";

/** Maps a structural safety issue onto the error code the client sees. */
const ISSUE_TO_ERROR: Readonly<Record<UrlSafetyIssue, ErrorCode>> = {
  malformed: "invalid_url",
  "missing-hostname": "invalid_url",
  "embedded-credentials": "invalid_url",
  "unsupported-protocol": "unsupported_protocol",
  "too-long": "url_too_long",
  "non-public-host": "unsafe_url",
  "self-referential": "unsafe_url",
};

const ISSUE_MESSAGE: Readonly<Record<UrlSafetyIssue, string>> = {
  malformed: "The URL could not be parsed",
  "missing-hostname": "The URL has no hostname",
  "embedded-credentials": "The URL must not embed credentials",
  "unsupported-protocol": "Only http and https URLs can be shortened",
  "too-long": "The URL is too long",
  "non-public-host": "That destination is not publicly routable and cannot be shortened",
  "self-referential": "That URL already points at this shortener",
};

export interface LinkRoutesOptions {
  config: Config;
  repository: LinkRepository;
  safetyChecker: UrlSafetyChecker;
  edgeCache: EdgeCache;
  rateLimiter: RateLimiter;
}

export function registerLinkRoutes(app: FastifyInstance, options: LinkRoutesOptions): void {
  const { config, repository, safetyChecker, edgeCache, rateLimiter } = options;
  const ownHosts = [config.SHORT_DOMAIN];
  const policy = identityPolicy(config);

  app.post("/api/links", async (request, reply) => {
    const caller = resolveCaller(request, policy);
    if (caller.ownerId === undefined) {
      return sendError(
        reply,
        "unauthorized",
        "Creating links in the demo needs a sandbox identity — reload the dashboard",
      );
    }
    const ownerId = caller.ownerId;

    /* Limits run before anything else in the handler — before validation, before
       the safety assessment, and well before the two DynamoDB round trips and the
       outbound Safe Browsing call further down. A limiter that only refuses after
       the expensive work is a limiter that still lets an attacker spend the
       resource it was protecting. */
    const withinLimits = await enforceRateLimit(request, reply, rateLimiter, [
      {
        dimension: "create:ip",
        identity: clientIp(request),
        rule: {
          limit: config.RATE_LIMIT_CREATE_PER_IP,
          windowMs: config.RATE_LIMIT_CREATE_PER_IP_WINDOW_SECONDS * 1000,
        },
      },
      {
        dimension: "create:owner",
        identity: ownerId,
        rule: {
          limit: config.RATE_LIMIT_CREATE_PER_OWNER,
          windowMs: config.RATE_LIMIT_CREATE_PER_OWNER_WINDOW_SECONDS * 1000,
        },
      },
    ]);
    if (!withinLimits) {
      return reply;
    }

    /* The URL is assessed BEFORE the request schema runs. Both layers can reject a
       `javascript:` URL, but only the assessment knows *why*; letting Zod fail first
       would collapse every URL problem into a generic `invalid_request`. Zod stays
       the authority on the rest of the request shape. */
    const assessment = assessRawUrl(request.body, ownHosts);
    if (assessment !== undefined && !assessment.safe) {
      const issue = assessment.issues[0];
      if (issue !== undefined) {
        return sendError(reply, ISSUE_TO_ERROR[issue], ISSUE_MESSAGE[issue]);
      }
    }

    const parsed = createLinkRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, "invalid_request", parsed.error.issues[0]?.message ?? "Invalid body");
    }
    const { url, customSlug } = parsed.data;
    const now = Date.now();

    if (parsed.data.expiresAt !== undefined && Date.parse(parsed.data.expiresAt) <= now) {
      return sendError(reply, "invalid_request", "expiresAt must be in the future");
    }

    if (caller.restricted && customSlug !== undefined) {
      return sendError(reply, "invalid_request", "Custom slugs are not available in the demo");
    }

    /* A restricted caller's link always expires, at the requested time or at the
       sandbox cap, whichever is sooner. Silently shortening a later request rather
       than refusing it: the response carries the real expiry, and a visitor trying
       the demo should get a working link, not an error about a limit they never
       knew existed. */
    const expiresAt = caller.restricted
      ? new Date(
          Math.min(
            parsed.data.expiresAt === undefined ? Infinity : Date.parse(parsed.data.expiresAt),
            sandboxExpiryCap(now, policy),
          ),
        ).toISOString()
      : parsed.data.expiresAt;

    const verdict = await safetyChecker.check(url);
    if (verdict === "malicious") {
      request.log.warn({ host: assessment?.hostname }, "safe browsing rejected a target url");
      return sendError(reply, "unsafe_url", "That destination was flagged as unsafe");
    }

    const urlHash = await urlDedupHash(url, ownerId);

    /* Deduplicate before allocating: the same owner shortening the same URL twice
       gets the same slug back rather than a second row and a second slug. */
    const existingSlug = await repository.findSlugByUrlHash(urlHash);
    if (existingSlug !== undefined) {
      const existing = await repository.findBySlug(existingSlug);
      if (existing?.status === "active" && !isExpired(existing)) {
        return reply.code(200).send(toResponse(existing, config.SHORT_DOMAIN, true));
      }
    }

    try {
      const record = await repository.create({
        targetUrl: url,
        ownerId,
        urlHash,
        ...(customSlug !== undefined ? { customSlug } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(assessment?.punycode === true ? { punycode: true } : {}),
        /* Recorded rather than only acted on, so the re-scan can tell a link that
           has never been looked at from one checked five minutes ago. */
        safeBrowsingVerdict: verdict,
      });

      /* Warm the edge on create rather than waiting for the first visitor to take
         a full origin round trip. A shortened link is usually shared immediately
         after it is made, so the first click is the one most worth having fast. */
      await syncEdgeCache(request, "warm", record.slug, () =>
        edgeCache.put(record.slug, toKvLinkValue(record)),
      );

      return reply.code(201).send(toResponse(record, config.SHORT_DOMAIN, false));
    } catch (error) {
      if (error instanceof SlugUnavailableError) {
        return sendError(reply, "slug_taken", "That custom slug is already in use");
      }
      if (error instanceof SlugAllocationError) {
        request.log.error({ err: error }, "slug allocation exhausted its retries");
        return sendError(reply, "internal_error", "Could not allocate a slug");
      }
      throw error;
    }
  });

  app.get<{ Params: { slug: string } }>("/api/links/:slug", async (request, reply) => {
    const caller = resolveCaller(request, policy);
    const record = await loadLink(repository, request.params.slug);
    /* Read access is wider than write access: in demo mode anyone may look at a
       showcase link. Everything else is the caller's own or a 404. */
    if (record === undefined || !canRead(record.ownerId, caller, policy)) {
      return sendError(reply, "link_not_found", "No such link");
    }
    return reply.send(toResponse(record, config.SHORT_DOMAIN));
  });

  app.get<{ Querystring: { limit?: string; cursor?: string; scope?: string } }>(
    "/api/links",
    async (request, reply) => {
      const rawLimit = request.query.limit;
      const limit = rawLimit === undefined ? undefined : Number(rawLimit);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
        return sendError(reply, "invalid_request", "limit must be an integer between 1 and 100");
      }

      const listOwner = resolveListOwner(
        request.query.scope,
        resolveCaller(request, policy),
        policy,
      );
      if (!listOwner.ok) {
        return sendError(reply, "invalid_request", listOwner.message);
      }
      if (listOwner.ownerId === undefined) {
        /* An anonymous demo visitor owns nothing. An empty list rather than a 401,
           because the dashboard renders this before it has minted an identity. */
        return reply.send({ items: [] });
      }

      const page = await repository.listByOwner(listOwner.ownerId, {
        ...(limit !== undefined ? { limit } : {}),
        ...(request.query.cursor !== undefined ? { cursor: request.query.cursor } : {}),
      });

      return reply.send({
        items: page.items
          .filter((item) => item.status !== "deleted")
          .map((item) => toResponse(item, config.SHORT_DOMAIN)),
        ...(page.cursor !== undefined ? { cursor: page.cursor } : {}),
      });
    },
  );

  app.patch<{ Params: { slug: string } }>("/api/links/:slug", async (request, reply) => {
    const parsed = updateLinkRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, "invalid_request", parsed.error.issues[0]?.message ?? "Invalid body");
    }

    const caller = resolveCaller(request, policy);
    const ownerId = caller.ownerId;
    const existing =
      ownerId === undefined
        ? undefined
        : await loadOwnedLink(repository, request.params.slug, ownerId);
    if (ownerId === undefined || existing === undefined) {
      return sendError(reply, "link_not_found", "No such link");
    }

    const patch: Parameters<LinkRepository["update"]>[1] = {};

    if (parsed.data.url !== undefined) {
      const assessment = assessUrlSafety(parsed.data.url, { ownHosts });
      if (!assessment.safe) {
        const issue = assessment.issues[0];
        if (issue !== undefined) {
          return sendError(reply, ISSUE_TO_ERROR[issue], ISSUE_MESSAGE[issue]);
        }
      }
      const verdict = await safetyChecker.check(parsed.data.url);
      if (verdict === "malicious") {
        return sendError(reply, "unsafe_url", "That destination was flagged as unsafe");
      }
      patch.targetUrl = parsed.data.url;
      /* The verdict belongs to the URL, not the link, so changing one has to
         change the other — otherwise a link edited to a new destination keeps the
         old destination's clean verdict and the re-scan skips it as fresh. */
      patch.safeBrowsingVerdict = verdict;
      patch.verdictCheckedAt = new Date().toISOString();
      /* The dedup key must follow the URL, or the index would keep pointing at the
         old destination and a later create would dedup against a stale entry. */
      patch.urlHash = await urlDedupHash(parsed.data.url, ownerId);
    }

    if (parsed.data.expiresAt !== undefined) {
      if (parsed.data.expiresAt !== null && Date.parse(parsed.data.expiresAt) <= Date.now()) {
        return sendError(reply, "invalid_request", "expiresAt must be in the future");
      }
      /* Refused rather than clamped, unlike on create: here the caller is
         deliberately trying to move an expiry, and quietly doing something else
         would leave them believing a change happened that did not. */
      if (caller.restricted) {
        const cap = sandboxExpiryCap(Date.parse(existing.createdAt), policy);
        if (parsed.data.expiresAt === null || Date.parse(parsed.data.expiresAt) > cap) {
          return sendError(
            reply,
            "invalid_request",
            `Demo links expire at most ${String(config.DEMO_SANDBOX_TTL_HOURS)} hours after they were created`,
          );
        }
      }
      patch.expiresAt = parsed.data.expiresAt;
    }

    if (parsed.data.status !== undefined) {
      const operatorDisabled = existing.status === "disabled" && existing.disabledBy !== "owner";
      if (operatorDisabled && parsed.data.status === "active") {
        return sendError(
          reply,
          "forbidden",
          "This link was disabled by moderation and cannot be re-enabled by its owner",
        );
      }
      patch.status = parsed.data.status;
      /* An owner disabling an operator-disabled link must not downgrade it to
         owner-disabled — that would be a two-step route to re-enabling it. */
      if (parsed.data.status === "disabled" && !operatorDisabled) {
        patch.disabledBy = "owner";
      } else if (parsed.data.status === "active") {
        patch.disabledBy = null;
      }
    }

    try {
      const updated = await repository.update(request.params.slug, patch);

      /* Overwrite rather than delete. A disabled link overwritten with its new
         status keeps being answered at the edge — a 410 straight from KV, with no
         origin traffic at all, which is exactly what an abused link needs.
         Deleting would turn every hit on it into a cache miss and a round trip. */
      await syncEdgeCache(request, "overwrite", updated.slug, () =>
        edgeCache.put(updated.slug, toKvLinkValue(updated)),
      );

      return reply.send(toResponse(updated, config.SHORT_DOMAIN));
    } catch (error) {
      if (error instanceof LinkNotFoundError) {
        return sendError(reply, "link_not_found", "No such link");
      }
      throw error;
    }
  });

  app.delete<{ Params: { slug: string } }>("/api/links/:slug", async (request, reply) => {
    const ownerId = resolveCaller(request, policy).ownerId;
    const existing =
      ownerId === undefined
        ? undefined
        : await loadOwnedLink(repository, request.params.slug, ownerId);
    if (existing === undefined) {
      /* Idempotent: deleting an already-deleted link is not an error, but we do
         not confirm the existence of another owner's slug either. */
      return reply.code(204).send();
    }

    await repository.softDelete(request.params.slug);

    /* Purge, not overwrite: a deleted slug is never recycled, so nothing at the
       edge is worth keeping. The miss path answers the rare late visitor. */
    await syncEdgeCache(request, "purge", request.params.slug, () =>
      edgeCache.purge(request.params.slug),
    );

    return reply.code(204).send();
  });
}

/**
 * Runs an edge cache operation without letting it fail the request.
 *
 * The source of truth has already changed by the time this runs, so failing here
 * would tell the owner their edit did not happen when it did — and they would
 * retry into a no-op. A stale edge entry is the lesser problem, it is bounded by
 * the KV backstop TTL, and it is the kind of thing an operator needs an alert
 * for rather than an error the caller can do anything about.
 */
async function syncEdgeCache(
  request: FastifyRequest,
  operation: "warm" | "overwrite" | "purge",
  slug: string,
  action: () => Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    request.log.error({ err: error, slug, operation }, "edge cache sync failed");
  }
}

/**
 * Assesses the `url` field of an unvalidated request body.
 *
 * Runs before schema parsing so URL problems get their specific error code rather
 * than being flattened into a generic validation failure. Returns `undefined` when
 * the body has no string `url` — that is the schema's problem to report, not ours.
 */
function assessRawUrl(body: unknown, ownHosts: readonly string[]): UrlSafetyResult | undefined {
  if (typeof body !== "object" || body === null || !("url" in body)) {
    return undefined;
  }
  const { url } = body as { url?: unknown };
  return typeof url === "string" ? assessUrlSafety(url, { ownHosts }) : undefined;
}

/**
 * Loads a link only if the caller owns it.
 *
 * Returns `undefined` for both "no such slug" and "someone else's slug" so the API
 * cannot be used to probe which slugs exist.
 */
async function loadOwnedLink(
  repository: LinkRepository,
  slug: string,
  ownerId: string,
): Promise<LinkRecord | undefined> {
  const record = await loadLink(repository, slug);
  return record?.ownerId === ownerId ? record : undefined;
}

/** Loads a live (not deleted) link by slug, whoever owns it. */
async function loadLink(repository: LinkRepository, slug: string): Promise<LinkRecord | undefined> {
  if (!isWellFormedSlug(slug)) {
    return undefined;
  }
  const record = await repository.findBySlug(slug);
  return record === undefined || record.status === "deleted" ? undefined : record;
}

/**
 * Strips internal bookkeeping and adds what only the API knows.
 *
 * Takes a summary too, because a listing is served from a projected index and
 * never has `urlHash` to begin with. Parsing rather than destructuring means the
 * strip is enforced by the schema: any future internal field is dropped unless it
 * is explicitly added to the response shape — and the dashboard parses the same
 * schema on the way in, so a change on either side has to be made on both.
 */
function toResponse(
  record: LinkRecord | LinkSummary,
  shortDomain: string,
  deduplicated?: boolean,
): LinkApiResponse {
  return linkApiResponseSchema.parse({
    ...record,
    shortUrl: shortUrlFor(shortDomain, record.slug),
    ...(deduplicated !== undefined ? { deduplicated } : {}),
  });
}
