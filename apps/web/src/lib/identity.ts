/**
 * Who the dashboard says it is.
 *
 * Outside demo mode it is whatever `NEXT_PUBLIC_OWNER_ID` names — the placeholder
 * identity the API has accepted since Phase 1.
 *
 * In demo mode every browser mints its own `sandbox-<uuid>` on first visit and keeps
 * it in localStorage. That id is the visitor's only credential: anyone holding it
 * can see and change their links, which is why it is never rendered, logged or put
 * in a URL. Clearing site data loses it, and with it access to links that expire
 * within a day anyway.
 */

import { isSandboxOwnerId, newSandboxOwnerId } from "@urlgen/shared";

/** Inlined at build time — Next replaces this exact expression with a literal. */
export const DEMO_MODE = process.env.NEXT_PUBLIC_DEMO_MODE === "true";

/**
 * How long a sandbox link lives, for the copy that tells visitors so.
 *
 * Display only: the API enforces its own `DEMO_SANDBOX_TTL_HOURS`. Change both
 * together or the page will describe a limit the server does not apply.
 */
export const DEMO_SANDBOX_HOURS = 24;

const CONFIGURED_OWNER = process.env.NEXT_PUBLIC_OWNER_ID ?? "public";
const STORAGE_KEY = "urlgen.sandboxOwnerId";

/** The subset of `Storage` this needs, so it can be tested without a browser. */
export type OwnerStorage = Pick<Storage, "getItem" | "setItem">;

/**
 * Returns the stored sandbox id, minting and storing one if there is none.
 *
 * A stored value that is not a well-formed sandbox id is replaced rather than
 * sent: the API would treat it as anonymous, and the visitor would see a dashboard
 * that silently refuses every create.
 */
export function sandboxOwnerId(storage: OwnerStorage): string {
  const stored = storage.getItem(STORAGE_KEY);
  if (stored !== null && isSandboxOwnerId(stored)) {
    return stored;
  }
  const minted = newSandboxOwnerId();
  storage.setItem(STORAGE_KEY, minted);
  return minted;
}

/** The owner id to send with an API request from this browser. */
export function currentOwnerId(): string {
  if (!DEMO_MODE) {
    return CONFIGURED_OWNER;
  }
  if (typeof window === "undefined") {
    /* Never reached in practice — requests are only made from effects — but a
       server render must not mint an id that the browser would never see. */
    return "";
  }
  return sandboxOwnerId(window.localStorage);
}
