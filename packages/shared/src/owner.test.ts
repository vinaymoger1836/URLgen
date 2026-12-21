import { describe, expect, it } from "vitest";

import { isSandboxOwnerId, isValidOwnerId, linkScopeSchema, newSandboxOwnerId } from "./owner.js";

describe("newSandboxOwnerId", () => {
  it("mints ids the sandbox check accepts", () => {
    for (let i = 0; i < 50; i += 1) {
      expect(isSandboxOwnerId(newSandboxOwnerId())).toBe(true);
    }
  });

  it("mints a different id every time", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newSandboxOwnerId()));
    expect(ids.size).toBe(200);
  });

  it("fits the general owner id shape, so every other check still applies", () => {
    expect(isValidOwnerId(newSandboxOwnerId())).toBe(true);
  });
});

describe("isSandboxOwnerId", () => {
  it.each([
    ["a plain name", "alice"],
    ["the showcase owner", "showcase"],
    ["the prefix alone", "sandbox-"],
    ["a guessable suffix", "sandbox-1"],
    [
      "uppercase hex, which randomUUID never produces",
      "sandbox-0F8FAD5B-D9CB-469F-A165-70867728950E",
    ],
    ["a non-v4 uuid", "sandbox-0f8fad5b-d9cb-169f-a165-70867728950e"],
    ["a uuid without the prefix", "0f8fad5b-d9cb-469f-a165-70867728950e"],
    ["trailing junk", "sandbox-0f8fad5b-d9cb-469f-a165-70867728950e-x"],
  ])("rejects %s", (_label, value) => {
    expect(isSandboxOwnerId(value)).toBe(false);
  });

  it("accepts a well-formed v4 sandbox id", () => {
    expect(isSandboxOwnerId("sandbox-0f8fad5b-d9cb-469f-a165-70867728950e")).toBe(true);
  });
});

describe("linkScopeSchema", () => {
  it("defaults to the caller's own links", () => {
    expect(linkScopeSchema.parse(undefined)).toBe("own");
  });

  it("rejects anything that is not a known scope", () => {
    expect(linkScopeSchema.safeParse("everyone").success).toBe(false);
  });
});
