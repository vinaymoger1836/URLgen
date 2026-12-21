import { isSandboxOwnerId } from "@urlgen/shared";
import { describe, expect, it } from "vitest";

import { sandboxOwnerId, type OwnerStorage } from "./identity.js";

function memoryStorage(initial: Record<string, string> = {}): OwnerStorage & {
  values: Map<string, string>;
} {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

describe("sandboxOwnerId", () => {
  it("mints and stores an id on the first visit", () => {
    const storage = memoryStorage();

    const id = sandboxOwnerId(storage);

    expect(isSandboxOwnerId(id)).toBe(true);
    expect([...storage.values.values()]).toEqual([id]);
  });

  it("returns the same id on every later call, so a visitor keeps their links", () => {
    const storage = memoryStorage();
    const first = sandboxOwnerId(storage);

    expect(sandboxOwnerId(storage)).toBe(first);
    expect(sandboxOwnerId(storage)).toBe(first);
  });

  it("replaces a stored value the API would treat as anonymous", () => {
    const storage = memoryStorage({ "urlgen.sandboxOwnerId": "showcase" });

    const id = sandboxOwnerId(storage);

    expect(id).not.toBe("showcase");
    expect(isSandboxOwnerId(id)).toBe(true);
  });
});
