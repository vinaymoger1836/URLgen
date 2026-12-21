/**
 * Demo mode: what a stranger on the public deployment can and cannot do.
 *
 * The cases that matter are the ones that turn a portfolio demo into somebody
 * else's tool — reading another visitor's links, writing to the showcase every
 * visitor sees, or parking a permanent link on the domain. Each has a test here.
 */

import {
  newSandboxOwnerId,
  type AnalyticsTotalsResponse,
  type LinkApiResponse,
} from "@urlgen/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadConfig, type Config } from "../config.js";
import { NoopAnalyticsCache } from "../repositories/analytics-cache.js";
import type {
  AnalyticsData,
  AnalyticsStore,
  AnalyticsTotals,
} from "../repositories/analytics-store.js";
import { NoopEdgeCache } from "../repositories/edge-cache.js";
import { InMemoryClickBuffer } from "../repositories/in-memory-click-buffer.js";
import { InMemoryLinkRepository } from "../repositories/in-memory-link-repository.js";
import { InMemoryRateLimiter } from "../repositories/rate-limiter.js";
import { buildServer } from "../server.js";
import type { SafeBrowsingVerdict, UrlSafetyChecker } from "../services/safe-browsing.js";

const ADMIN_TOKEN = "test-admin-token-not-a-real-secret-0000";
const HOUR_MS = 60 * 60 * 1000;

const demoConfig = loadConfig({
  NODE_ENV: "test",
  SHORT_DOMAIN: "urlgen.test",
  DEMO_MODE: "true",
  ADMIN_API_TOKEN: ADMIN_TOKEN,
});

class SafeChecker implements UrlSafetyChecker {
  public check(): Promise<SafeBrowsingVerdict> {
    return Promise.resolve("safe");
  }
}

class FakeAnalyticsStore implements AnalyticsStore {
  public readonly fetchedSlugs: string[] = [];
  public readonly totalsSlugs: string[][] = [];

  public fetch(slug: string): Promise<AnalyticsData> {
    this.fetchedSlugs.push(slug);
    return Promise.resolve({
      totals: { clicks: 0, visitors: 0 },
      series: [],
      breakdowns: { country: [], deviceType: [], browser: [], os: [], referrer: [] },
    });
  }

  public totalsBySlug(slugs: readonly string[]): Promise<Map<string, AnalyticsTotals>> {
    this.totalsSlugs.push([...slugs]);
    return Promise.resolve(new Map<string, AnalyticsTotals>());
  }

  public close(): Promise<void> {
    return Promise.resolve();
  }
}

let app: FastifyInstance;
let repository: InMemoryLinkRepository;
let store: FakeAnalyticsStore;

async function start(config: Config): Promise<void> {
  repository = new InMemoryLinkRepository();
  store = new FakeAnalyticsStore();
  app = buildServer(config, {
    linkRepository: repository,
    urlSafetyChecker: new SafeChecker(),
    edgeCache: new NoopEdgeCache(),
    rateLimiter: new InMemoryRateLimiter(),
    analyticsStore: store,
    analyticsCache: new NoopAnalyticsCache(),
    buffer: new InMemoryClickBuffer(),
  });
  await app.ready();
}

beforeEach(async () => {
  await start(demoConfig);
});

afterEach(async () => {
  await app.close();
});

function headersFor(ownerId: string | undefined, admin = false): Record<string, string> {
  return {
    ...(ownerId !== undefined ? { "x-owner-id": ownerId } : {}),
    ...(admin ? { "x-admin-token": ADMIN_TOKEN } : {}),
  };
}

function create(body: Record<string, unknown>, ownerId: string | undefined, admin = false) {
  return app.inject({
    method: "POST",
    url: "/api/links",
    headers: headersFor(ownerId, admin),
    payload: body,
  });
}

async function createShowcaseLink(slug: string): Promise<void> {
  const response = await create(
    { url: `https://example.com/${slug}`, customSlug: slug },
    undefined,
    true,
  );
  expect(response.statusCode).toBe(201);
}

describe("demo mode — creating links", () => {
  it("refuses an anonymous visitor", async () => {
    const response = await create({ url: "https://example.com/" }, undefined);
    expect(response.statusCode).toBe(401);
    expect(response.json<{ error: { code: string } }>().error.code).toBe("unauthorized");
  });

  it.each([
    ["the old default owner", "public"],
    ["an ordinary name", "alice"],
    ["the showcase owner, claimed without the admin token", "showcase"],
  ])("treats %s as anonymous", async (_label, ownerId) => {
    const response = await create({ url: "https://example.com/" }, ownerId);
    expect(response.statusCode).toBe(401);
    expect(repository.size).toBe(0);
  });

  it("gives a sandbox visitor's link an expiry at the sandbox cap", async () => {
    const before = Date.now();
    const response = await create({ url: "https://example.com/" }, newSandboxOwnerId());

    expect(response.statusCode).toBe(201);
    const { expiresAt } = response.json<LinkApiResponse>();
    expect(expiresAt).toBeDefined();
    const expiry = Date.parse(expiresAt ?? "");
    expect(expiry).toBeGreaterThanOrEqual(before + 24 * HOUR_MS);
    expect(expiry).toBeLessThanOrEqual(Date.now() + 24 * HOUR_MS);
  });

  it("shortens a requested expiry past the cap rather than refusing it", async () => {
    const response = await create(
      {
        url: "https://example.com/",
        expiresAt: new Date(Date.now() + 30 * 24 * HOUR_MS).toISOString(),
      },
      newSandboxOwnerId(),
    );

    expect(response.statusCode).toBe(201);
    const expiry = Date.parse(response.json<LinkApiResponse>().expiresAt ?? "");
    expect(expiry).toBeLessThanOrEqual(Date.now() + 24 * HOUR_MS);
  });

  it("keeps a requested expiry that is sooner than the cap", async () => {
    const requested = new Date(Date.now() + 2 * HOUR_MS).toISOString();
    const response = await create(
      { url: "https://example.com/", expiresAt: requested },
      newSandboxOwnerId(),
    );

    expect(response.statusCode).toBe(201);
    expect(response.json<LinkApiResponse>().expiresAt).toBe(requested);
  });

  it("refuses a custom slug from a sandbox visitor", async () => {
    const response = await create(
      { url: "https://example.com/", customSlug: "my-bank" },
      newSandboxOwnerId(),
    );
    expect(response.statusCode).toBe(400);
    expect(await repository.findBySlug("my-bank")).toBeUndefined();
  });

  it("lets the operator create a permanent showcase link with a custom slug", async () => {
    const response = await create(
      { url: "https://example.com/", customSlug: "portfolio" },
      undefined,
      true,
    );

    expect(response.statusCode).toBe(201);
    const record = await repository.findBySlug("portfolio");
    expect(record?.ownerId).toBe("showcase");
    expect(record?.expiresAt).toBeUndefined();
  });

  it("treats a wrong admin token as an ordinary visitor, not an error", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/links",
      headers: { "x-admin-token": "wrong-token-wrong-token-wrong-token-00" },
      payload: { url: "https://example.com/", customSlug: "sneaky" },
    });
    expect(response.statusCode).toBe(401);
    expect(await repository.findBySlug("sneaky")).toBeUndefined();
  });
});

describe("demo mode — reading and writing other people's links", () => {
  it("hides one visitor's link from another", async () => {
    const alice = newSandboxOwnerId();
    const bob = newSandboxOwnerId();
    const created = await create({ url: "https://example.com/" }, alice);
    const { slug } = created.json<LinkApiResponse>();

    const read = await app.inject({
      method: "GET",
      url: `/api/links/${slug}`,
      headers: headersFor(bob),
    });
    const listed = await app.inject({ method: "GET", url: "/api/links", headers: headersFor(bob) });

    expect(read.statusCode).toBe(404);
    expect(listed.json<{ items: unknown[] }>().items).toEqual([]);
  });

  it("lets any visitor read a showcase link", async () => {
    await createShowcaseLink("portfolio");

    const asVisitor = await app.inject({
      method: "GET",
      url: "/api/links/portfolio",
      headers: headersFor(newSandboxOwnerId()),
    });
    const anonymous = await app.inject({ method: "GET", url: "/api/links/portfolio" });

    expect(asVisitor.statusCode).toBe(200);
    expect(anonymous.statusCode).toBe(200);
  });

  it("does not let a visitor change or delete a showcase link", async () => {
    await createShowcaseLink("portfolio");
    const visitor = headersFor(newSandboxOwnerId());

    const patched = await app.inject({
      method: "PATCH",
      url: "/api/links/portfolio",
      headers: visitor,
      payload: { url: "https://attacker.example/" },
    });
    await app.inject({ method: "DELETE", url: "/api/links/portfolio", headers: visitor });

    expect(patched.statusCode).toBe(404);
    const record = await repository.findBySlug("portfolio");
    expect(record?.targetUrl).toBe("https://example.com/portfolio");
    expect(record?.status).toBe("active");
  });

  it("lists the showcase for scope=showcase, to anyone", async () => {
    await createShowcaseLink("portfolio");
    await create({ url: "https://example.com/mine" }, newSandboxOwnerId());

    const response = await app.inject({ method: "GET", url: "/api/links?scope=showcase" });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ items: LinkApiResponse[] }>().items.map((item) => item.slug)).toEqual([
      "portfolio",
    ]);
  });

  it("gives an anonymous visitor an empty list of their own links", async () => {
    await createShowcaseLink("portfolio");

    const response = await app.inject({ method: "GET", url: "/api/links" });

    expect(response.statusCode).toBe(200);
    expect(response.json<{ items: unknown[] }>().items).toEqual([]);
  });

  it("rejects an unknown scope", async () => {
    const response = await app.inject({ method: "GET", url: "/api/links?scope=everyone" });
    expect(response.statusCode).toBe(400);
  });
});

describe("demo mode — moving a sandbox link's expiry", () => {
  async function sandboxLink(): Promise<{ owner: string; slug: string }> {
    const owner = newSandboxOwnerId();
    const response = await create({ url: "https://example.com/" }, owner);
    return { owner, slug: response.json<LinkApiResponse>().slug };
  }

  function patch(slug: string, owner: string, body: Record<string, unknown>) {
    return app.inject({
      method: "PATCH",
      url: `/api/links/${slug}`,
      headers: headersFor(owner),
      payload: body,
    });
  }

  it("refuses to clear the expiry", async () => {
    const { owner, slug } = await sandboxLink();
    const response = await patch(slug, owner, { expiresAt: null });
    expect(response.statusCode).toBe(400);
  });

  it("refuses an expiry past the cap, measured from creation", async () => {
    const { owner, slug } = await sandboxLink();
    const response = await patch(slug, owner, {
      expiresAt: new Date(Date.now() + 25 * HOUR_MS).toISOString(),
    });
    expect(response.statusCode).toBe(400);
  });

  it("allows bringing the expiry forward", async () => {
    const { owner, slug } = await sandboxLink();
    const sooner = new Date(Date.now() + HOUR_MS).toISOString();

    const response = await patch(slug, owner, { expiresAt: sooner });

    expect(response.statusCode).toBe(200);
    expect(response.json<LinkApiResponse>().expiresAt).toBe(sooner);
  });
});

describe("demo mode — analytics", () => {
  it("serves showcase analytics to any visitor", async () => {
    await createShowcaseLink("portfolio");

    const response = await app.inject({
      method: "GET",
      url: "/api/analytics/portfolio",
      headers: headersFor(newSandboxOwnerId()),
    });

    expect(response.statusCode).toBe(200);
    expect(store.fetchedSlugs).toEqual(["portfolio"]);
  });

  it("hides one visitor's analytics from another, without querying the store", async () => {
    const created = await create({ url: "https://example.com/" }, newSandboxOwnerId());
    const { slug } = created.json<LinkApiResponse>();

    const response = await app.inject({
      method: "GET",
      url: `/api/analytics/${slug}`,
      headers: headersFor(newSandboxOwnerId()),
    });

    expect(response.statusCode).toBe(404);
    expect(store.fetchedSlugs).toEqual([]);
  });

  it("totals the showcase for scope=showcase", async () => {
    await createShowcaseLink("portfolio");

    const response = await app.inject({ method: "GET", url: "/api/analytics?scope=showcase" });

    expect(response.statusCode).toBe(200);
    expect(response.json<AnalyticsTotalsResponse>().items.map((item) => item.slug)).toEqual([
      "portfolio",
    ]);
  });

  it("answers an anonymous visitor's own totals with nothing, without querying the store", async () => {
    const response = await app.inject({ method: "GET", url: "/api/analytics" });

    expect(response.statusCode).toBe(200);
    expect(response.json<AnalyticsTotalsResponse>().items).toEqual([]);
    expect(store.totalsSlugs).toEqual([]);
  });
});

describe("outside demo mode", () => {
  beforeEach(async () => {
    await app.close();
    await start(loadConfig({ NODE_ENV: "test", SHORT_DOMAIN: "urlgen.test" }));
  });

  it("rejects scope=showcase, which has no meaning without a showcase", async () => {
    const links = await app.inject({ method: "GET", url: "/api/links?scope=showcase" });
    const totals = await app.inject({ method: "GET", url: "/api/analytics?scope=showcase" });

    expect(links.statusCode).toBe(400);
    expect(totals.statusCode).toBe(400);
  });

  it("still accepts a plain owner name, with no forced expiry", async () => {
    const response = await create({ url: "https://example.com/", customSlug: "named" }, "alice");

    expect(response.statusCode).toBe(201);
    expect(response.json<LinkApiResponse>().expiresAt).toBeUndefined();
  });
});
