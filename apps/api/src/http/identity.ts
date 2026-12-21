/**
 * Who is calling, and what they may see.
 *
 * Every owner-scoped route asks this module rather than reading `x-owner-id`
 * itself, so demo mode is one decision made in one place instead of a condition
 * repeated in every handler.
 *
 * ## Outside demo mode
 *
 * Unchanged from Phase 1: the header names the owner, absent means `public`.
 * Ownership is a fairness boundary, not a security one, until authentication lands.
 * It was baked into the data model from the start (dedup is owner-scoped, links
 * list per owner) because retrofitting it would mean rewriting the keys; real
 * authentication replaces this module and nothing else has to change.
 *
 * ## In demo mode
 *
 * - A visitor may only act as a `sandbox-<uuid>` owner. The id is minted in their
 *   browser and is unguessable, so it works as a capability: one visitor cannot
 *   read or change another's links without having been handed the id.
 * - Anything else in the header — `public`, `alice`, the showcase owner's id —
 *   leaves the caller anonymous. Anonymous callers can read the showcase and
 *   nothing else, and cannot create.
 * - A request carrying a valid `x-admin-token` is the operator: it acts as the
 *   owner named in the header (the showcase owner when there is none) with no demo
 *   restrictions. That is how showcase links get created. Browsers cannot send the
 *   header cross-origin — CORS does not allow it — so this path is curl-only.
 * - Visitors are `restricted`: their links expire within the sandbox TTL and cannot
 *   take a custom slug, so a stranger cannot park a permanent, memorable slug on
 *   the portfolio's domain pointing wherever they like.
 */

import { isSandboxOwnerId, isValidOwnerId, linkScopeSchema } from "@urlgen/shared";
import type { FastifyRequest } from "fastify";

import type { Config } from "../config.js";
import { verifyAdminToken } from "./helpers.js";

const OWNER_HEADER = "x-owner-id";
const DEFAULT_OWNER = "public";

export interface Caller {
  /** The owner the caller acts as; undefined for an anonymous demo visitor. */
  ownerId: string | undefined;
  /** Demo restrictions apply: forced expiry, no custom slugs. */
  restricted: boolean;
}

/** The slice of config identity decisions depend on. */
export interface IdentityPolicy {
  demoMode: boolean;
  showcaseOwner: string;
  sandboxTtlMs: number;
  adminToken: string | undefined;
}

/** Derives the identity policy from config. */
export function identityPolicy(config: Config): IdentityPolicy {
  return {
    demoMode: config.DEMO_MODE,
    showcaseOwner: config.DEMO_SHOWCASE_OWNER,
    sandboxTtlMs: config.DEMO_SANDBOX_TTL_HOURS * 60 * 60 * 1000,
    adminToken: config.ADMIN_API_TOKEN,
  };
}

/** Resolves the caller of a request under the given policy. */
export function resolveCaller(request: FastifyRequest, policy: IdentityPolicy): Caller {
  const header = ownerHeader(request);

  if (!policy.demoMode) {
    return {
      ownerId: header !== undefined && isValidOwnerId(header) ? header : DEFAULT_OWNER,
      restricted: false,
    };
  }

  if (verifyAdminToken(request, policy.adminToken) === "ok") {
    return {
      ownerId: header !== undefined && isValidOwnerId(header) ? header : policy.showcaseOwner,
      restricted: false,
    };
  }

  if (header !== undefined && isSandboxOwnerId(header)) {
    return { ownerId: header, restricted: true };
  }

  return { ownerId: undefined, restricted: true };
}

/**
 * True when the caller may read a link owned by `ownerId`.
 *
 * Their own, or — in demo mode only — the showcase. Writes never go through this:
 * they require ownership, so the showcase stays read-only to everyone but the
 * operator.
 */
export function canRead(ownerId: string, caller: Caller, policy: IdentityPolicy): boolean {
  if (caller.ownerId !== undefined && ownerId === caller.ownerId) {
    return true;
  }
  return policy.demoMode && ownerId === policy.showcaseOwner;
}

export type ListOwnerResolution =
  { ok: true; ownerId: string | undefined } | { ok: false; message: string };

/**
 * Whose links a listing covers, from the `scope` query parameter.
 *
 * `undefined` as the owner means "nobody": an anonymous demo visitor listing their
 * own links has none, and gets an empty list rather than an error.
 */
export function resolveListOwner(
  scope: unknown,
  caller: Caller,
  policy: IdentityPolicy,
): ListOwnerResolution {
  const parsed = linkScopeSchema.safeParse(scope);
  if (!parsed.success) {
    return { ok: false, message: "scope must be one of: own, showcase" };
  }

  if (parsed.data === "own") {
    return { ok: true, ownerId: caller.ownerId };
  }

  if (!policy.demoMode) {
    return { ok: false, message: "scope=showcase is only available in demo mode" };
  }

  return { ok: true, ownerId: policy.showcaseOwner };
}

/**
 * The latest moment a restricted caller's link may expire.
 *
 * Anchored to the link's creation, not to now, so re-patching the expiry every day
 * cannot keep a sandbox link alive forever.
 */
export function sandboxExpiryCap(createdAtMs: number, policy: IdentityPolicy): number {
  return createdAtMs + policy.sandboxTtlMs;
}

function ownerHeader(request: FastifyRequest): string | undefined {
  const raw = request.headers[OWNER_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" ? value : undefined;
}
