/**
 * A takedown has to stick.
 *
 * Regression tests for a hole that existed from Phase 5 until demo mode made it
 * urgent: the admin disable and the Safe Browsing re-scan both set
 * `status: "disabled"`, and an owner's `PATCH { status: "active" }` turned the link
 * straight back on. Nothing recorded *who* disabled it, so the API could not tell a
 * takedown from an owner pausing their own link.
 */

import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadConfig } from "../config.js";
import { InMemoryAbuseQueue } from "../repositories/abuse-repository.js";
import { NoopEdgeCache } from "../repositories/edge-cache.js";
import { InMemoryClickBuffer } from "../repositories/in-memory-click-buffer.js";
import { InMemoryLinkRepository } from "../repositories/in-memory-link-repository.js";
import { InMemoryRateLimiter } from "../repositories/rate-limiter.js";
import { buildServer } from "../server.js";
import type { SafeBrowsingVerdict, UrlSafetyChecker } from "../services/safe-browsing.js";

const ADMIN_TOKEN = "test-admin-token-not-a-real-secret-0000";

const config = loadConfig({
  NODE_ENV: "test",
  SHORT_DOMAIN: "urlgen.test",
  ADMIN_API_TOKEN: ADMIN_TOKEN,
});

class SafeChecker implements UrlSafetyChecker {
  public check(): Promise<SafeBrowsingVerdict> {
    return Promise.resolve("safe");
  }
}

let app: FastifyInstance;
let repository: InMemoryLinkRepository;

beforeEach(async () => {
  repository = new InMemoryLinkRepository();
  app = buildServer(config, {
    linkRepository: repository,
    urlSafetyChecker: new SafeChecker(),
    edgeCache: new NoopEdgeCache(),
    rateLimiter: new InMemoryRateLimiter(),
    abuseQueue: new InMemoryAbuseQueue(),
    buffer: new InMemoryClickBuffer(),
  });
  await app.ready();

  const created = await app.inject({
    method: "POST",
    url: "/api/links",
    headers: { "x-owner-id": "alice" },
    payload: { url: "https://example.com/", customSlug: "phish" },
  });
  expect(created.statusCode).toBe(201);
});

afterEach(async () => {
  await app.close();
});

function ownerSetsStatus(status: "active" | "disabled") {
  return app.inject({
    method: "PATCH",
    url: "/api/links/phish",
    headers: { "x-owner-id": "alice" },
    payload: { status },
  });
}

function adminDisables() {
  return app.inject({
    method: "POST",
    url: "/admin/links/phish/disable",
    headers: { "x-admin-token": ADMIN_TOKEN },
  });
}

describe("moderation", () => {
  it("does not let the owner re-enable a link an operator disabled", async () => {
    expect((await adminDisables()).statusCode).toBe(200);

    const response = await ownerSetsStatus("active");

    expect(response.statusCode).toBe(403);
    expect(response.json<{ error: { code: string } }>().error.code).toBe("forbidden");
    expect((await repository.findBySlug("phish"))?.status).toBe("disabled");
  });

  it("does not let the owner launder a takedown into an owner-disable first", async () => {
    await adminDisables();

    await ownerSetsStatus("disabled");
    const response = await ownerSetsStatus("active");

    expect(response.statusCode).toBe(403);
    expect((await repository.findBySlug("phish"))?.disabledBy).toBe("operator");
  });

  it("still lets an owner pause and resume their own link", async () => {
    expect((await ownerSetsStatus("disabled")).statusCode).toBe(200);
    expect((await repository.findBySlug("phish"))?.disabledBy).toBe("owner");

    const resumed = await ownerSetsStatus("active");

    expect(resumed.statusCode).toBe(200);
    const record = await repository.findBySlug("phish");
    expect(record?.status).toBe("active");
    expect(record?.disabledBy).toBeUndefined();
  });

  it("treats a disabled link with no recorded actor as operator-disabled", async () => {
    /* Rows disabled before `disabledBy` existed. Failing closed, because failing
       open would re-enable exactly the links moderation acted on. */
    await repository.update("phish", { status: "disabled" });

    const response = await ownerSetsStatus("active");

    expect(response.statusCode).toBe(403);
  });

  it("lets the operator re-enable, and clears the record of who disabled it", async () => {
    await adminDisables();

    const enabled = await app.inject({
      method: "POST",
      url: "/admin/links/phish/enable",
      headers: { "x-admin-token": ADMIN_TOKEN },
    });

    expect(enabled.statusCode).toBe(200);
    const record = await repository.findBySlug("phish");
    expect(record?.status).toBe("active");
    expect(record?.disabledBy).toBeUndefined();
  });

  it("never returns disabledBy to the owner", async () => {
    await adminDisables();

    const response = await app.inject({
      method: "GET",
      url: "/api/links/phish",
      headers: { "x-owner-id": "alice" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json<Record<string, unknown>>()).not.toHaveProperty("disabledBy");
  });
});
