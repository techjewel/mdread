import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import worker from "../worker/index.js";
import {
  mergeVault,
  unlockVault,
  pushVault,
  lockVault,
  readShares,
  writeShares,
  readDocs,
  writeDocs,
  vaultState,
} from "../src/modules/vault-store.js";
import { installTimingSafeEqual, mockKV } from "./helpers/cf-mock.js";

installTimingSafeEqual();

function mockLocalStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    clear: () => m.clear(),
  };
}

describe("mergeVault", () => {
  it("unions shares and docs, prefers newer doc updatedAt, and honours tombstones from either side", () => {
    const merged = mergeVault(
      {
        shares: [
          { id: "s1", name: "a.md", expiresAt: 100 },
          { id: "s2", name: "deleted-remotely.md", expiresAt: 200 },
        ],
        removed: [{ id: "s3", at: 50 }],
        docs: [
          { id: "d1", name: "doc.md", updatedAt: 200 },
          { id: "d2", name: "local-only.md", updatedAt: 150 },
        ],
        docsRemoved: [{ id: "d3", at: 60 }],
      },
      {
        shares: [
          { id: "s3", name: "deleted-locally.md", expiresAt: 300 },
          { id: "s4", name: "remote-only.md", expiresAt: 400 },
        ],
        removed: [{ id: "s2", at: 80 }],
        docs: [
          { id: "d1", name: "doc-older.md", updatedAt: 100 },
          { id: "d3", name: "deleted-doc.md", updatedAt: 50 },
          { id: "d4", name: "remote-doc.md", updatedAt: 300 },
        ],
        docsRemoved: [],
      }
    );

    expect(merged.shares.map((s) => s.id)).toEqual(["s4", "s1"]);
    expect(merged.removed.map((t) => t.id).sort()).toEqual(["s2", "s3"]);
    expect(merged.docs.map((d) => [d.id, d.name])).toEqual([
      ["d4", "remote-doc.md"],
      ["d1", "doc.md"],
      ["d2", "local-only.md"],
    ]);
    expect(merged.docsRemoved.map((t) => t.id)).toEqual(["d3"]);
  });
});

describe("vault optimistic-concurrency sync", () => {
  const origStorage = globalThis.localStorage;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    globalThis.localStorage = mockLocalStorage();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(async () => {
    await lockVault();
    globalThis.localStorage = origStorage;
    globalThis.fetch = origFetch;
    vi.restoreAllMocks();
  });

  it("pulls, merges, and retries automatically on 409 Conflict instead of clobbering another device", async () => {
    const env = { VAULT: mockKV(), SHARES: mockKV(), ASSETS: { fetch: async () => new Response("ok") } };
    const origin = "https://mdread.app";

    // Authenticate a session through the real Worker.
    let magicUrl = "";
    vi.spyOn(console, "log").mockImplementation((msg) => {
      const m = String(msg).match(/https:\/\/mdread\.app\/api\/auth\/verify\?token=[A-Za-z0-9_-]+/);
      if (m) magicUrl = m[0];
    });
    await worker.fetch(
      new Request(`${origin}/api/auth/request`, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ email: "sync@example.com" }),
      }),
      env
    );
    const verified = await worker.fetch(new Request(magicUrl), env);
    const cookie = verified.headers.get("set-cookie").split(";")[0];

    let putCount = 0;
    let conflictCount = 0;
    globalThis.fetch = async (input, init = {}) => {
      const path = typeof input === "string" ? input : input.url;
      const headers = new Headers(init.headers || {});
      headers.set("cookie", cookie);
      if (init.method && init.method !== "GET") headers.set("origin", origin);
      const res = await worker.fetch(new Request(`${origin}${path}`, { ...init, headers }), env);
      if (path === "/api/vault" && init.method === "PUT") {
        putCount++;
        if (res.status === 409) conflictCount++;
      }
      return res;
    };

    // Device A creates the vault (version 1) with share sA.
    writeShares([{ id: "sA", name: "from-a.md", expiresAt: 500 }]);
    await unlockVault("sync@example.com", "correct horse battery", { remember: false });

    // Simulate Device B writing version 2 directly to the server with doc dB.
    const { deriveVaultKey, seal } = await import("../src/modules/crypto.js");
    const key = await deriveVaultKey("sync@example.com", "correct horse battery");
    const deviceBPayload = await seal(
      key,
      JSON.stringify({
        v: 2,
        shares: [{ id: "sA", name: "from-a.md", expiresAt: 500 }, { id: "sB", name: "from-b.md", expiresAt: 600 }],
        removed: [],
        docs: [{ id: "dB", name: "b.md", path: "b.md", size: 10, updatedAt: 900 }],
        docsRemoved: [],
        updatedAt: 900,
      })
    );
    const bPut = await worker.fetch(
      new Request(`${origin}/api/vault`, {
        method: "PUT",
        headers: { origin, cookie, "x-mdread-if-version": "1" },
        body: deviceBPayload,
      }),
      env
    );
    expect(bPut.status).toBe(200);

    // Device A (still thinking server is at version 1) adds doc dA and pushes.
    writeDocs([{ id: "dA", name: "a.md", path: "a.md", size: 12, updatedAt: 800 }]);
    await pushVault();

    expect(conflictCount).toBe(1);
    expect(putCount).toBe(3); // initial unlock (v1) + conflicting PUT (409) + merged retry (v3)
    expect(vaultState.lastError).toBe("");
    // Both Device A's and Device B's items survived the concurrent write!
    expect(readShares().map((s) => s.id)).toEqual(["sB", "sA"]);
    expect(readDocs().map((d) => d.id)).toEqual(["dB", "dA"]);
  }, 20000);
});
