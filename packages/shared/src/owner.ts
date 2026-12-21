/**
 * Owner identities, as the API and the dashboard both understand them.
 *
 * There is no authentication yet: identity is the `x-owner-id` header. Normally
 * that header is a *name* — anyone who knows an owner's id can claim it. Demo mode,
 * which is what the public deployment runs, narrows it to a **sandbox id**: the
 * fixed prefix plus a random v4 UUID, minted in the visitor's browser and never
 * shown anywhere. 122 random bits are not guessable, so the id stops being a name
 * and becomes a capability — holding it is what proves you are that visitor.
 */

import { z } from "zod";

/** Shape every owner id must have, sandbox or not. */
export const OWNER_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export const SANDBOX_OWNER_PREFIX = "sandbox-";

/**
 * Lowercase only, and the version and variant nibbles checked: this accepts exactly
 * what `crypto.randomUUID()` produces and nothing a person would type by hand.
 */
const SANDBOX_OWNER_PATTERN =
  /^sandbox-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** True when the value is well-formed as any owner id. */
export function isValidOwnerId(value: string): boolean {
  return OWNER_ID_PATTERN.test(value);
}

/** True when the value is a sandbox id minted by `newSandboxOwnerId`. */
export function isSandboxOwnerId(value: string): boolean {
  return SANDBOX_OWNER_PATTERN.test(value);
}

/** Mints a fresh, unguessable sandbox owner id. */
export function newSandboxOwnerId(): string {
  return `${SANDBOX_OWNER_PREFIX}${crypto.randomUUID()}`;
}

/**
 * Whose links a listing is about: the caller's own, or the public showcase.
 *
 * `showcase` only means something in demo mode; elsewhere the API rejects it.
 */
export const linkScopeSchema = z.enum(["own", "showcase"]).default("own");

export type LinkScope = z.infer<typeof linkScopeSchema>;
