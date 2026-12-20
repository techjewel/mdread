import { describe, it, expect, vi, beforeEach } from "vitest";
import worker from "../worker/index.js";
import { MAX_DOCS } from "../worker/vault.js";
import { installTimingSafeEqual, mockKV, mockRateLimit } from "./helpers/cf-mock.js";

installTimingSafeEqual();

const ORIGIN = "https://mdread.app";

function makeEnv(overrides = {}) {
  return {
    SHARES: mockKV(),
    VAULT: mockKV(),
    ASSETS: { fetch: async () => new Response("static-app", { status: 200 }) },
    ...overrides,
  };
}

function req(path, { method = "GET", headers = {}, body, origin = ORIGIN } = {}) {
  const h = new Headers(headers);
  if (origin !== null && method !== "GET") h.set("origin", origin);
  return new Request(`${ORIGIN}${path}`, { method, headers: h, body });
}

async function signIn(env, email = "reader@example.com") {
  let magicUrl = "";
  const prev = console.log;
  console.log = (msg) => {
    const m = String(msg).match(/https:\/\/mdread\.app\/api\/auth\/verify\?token=[A-Za-z0-9_-]+/);
    if (m) magicUrl = m[0];
  };
  try {
    const r1 = await worker.fetch(
      req("/api/auth/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email }),
      }),
      env
    );
    expect(r1.status).toBe(200);
    expect(await r1.json()).toEqual({ ok: true });
    expect(magicUrl).toContain("/api/auth/verify?token=");
  } finally {
    console.log = prev;
  }

  const r2 = await worker.fetch(new Request(magicUrl), env);
  expect(r2.status).toBe(302);
  expect(r2.headers.get("location")).toBe(`${ORIGIN}/?signin=ok`);
  const cookie = r2.headers.get("set-cookie").split(";")[0];
  return { cookie, magicUrl };
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("worker routing", () => {
  it("delegates non-API paths straight to ASSETS", async () => {
    const res = await worker.fetch(req("/s/abcdef123456"), makeEnv());
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("static-app");
  });

  it("answers 501 gracefully when optional bindings are absent", async () => {
    const bare = { ASSETS: { fetch: async () => new Response("ok") } };
    expect((await worker.fetch(req("/api/share", { method: "POST", body: new Uint8Array(32) }), bare)).status).toBe(501);
    expect((await worker.fetch(req("/api/auth/me"), bare)).status).toBe(501);
    expect((await worker.fetch(req("/api/room/abcdefgh1234"), bare)).status).toBe(501);
  });
});

describe("worker shares API", () => {
  it("creates, reads, and revokes opaque ciphertext shares", async () => {
    const env = makeEnv();
    const cipher = Uint8Array.from({ length: 64 }, (_, i) => i);

    const created = await worker.fetch(
      req("/api/share", { method: "POST", headers: { "x-mdread-expiry-days": "7" }, body: cipher }),
      env
    );
    expect(created.status).toBe(201);
    const { id, deleteToken, expiresAt } = await created.json();
    expect(id).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(deleteToken.length).toBeGreaterThanOrEqual(24);
    expect(expiresAt).toBeGreaterThan(Date.now());

    const fetched = await worker.fetch(req(`/api/share/${id}`), env);
    expect(fetched.status).toBe(200);
    expect(fetched.headers.get("cache-control")).toBe("no-store");
    expect(fetched.headers.get("x-content-type-options")).toBe("nosniff");
    expect(fetched.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(new Uint8Array(await fetched.arrayBuffer())).toEqual(cipher);

    // Wrong or missing delete token is rejected.
    expect((await worker.fetch(req(`/api/share/${id}`, { method: "DELETE" }), env)).status).toBe(403);
    expect(
      (await worker.fetch(req(`/api/share/${id}`, { method: "DELETE", headers: { "x-mdread-delete-token": "wrong" } }), env)).status
    ).toBe(403);

    // Correct token revokes; repeat revoke is idempotent; GET is 404.
    const revoked = await worker.fetch(
      req(`/api/share/${id}`, { method: "DELETE", headers: { "x-mdread-delete-token": deleteToken } }),
      env
    );
    expect(revoked.status).toBe(200);
    expect((await worker.fetch(req(`/api/share/${id}`), env)).status).toBe(404);
    expect((await worker.fetch(req(`/api/share/${id}`, { method: "DELETE" }), env)).status).toBe(200);
  });

  it("enforces same-origin, payload bounds, and rate limits", async () => {
    const env = makeEnv();
    const body = new Uint8Array(32);

    expect((await worker.fetch(req("/api/share", { method: "POST", origin: "https://evil.example", body }), env)).status).toBe(403);
    expect((await worker.fetch(req("/api/share", { method: "POST", body: new Uint8Array(4) }), env)).status).toBe(400);
    expect((await worker.fetch(req("/api/share", { method: "POST", body: new Uint8Array(1024 * 1024 + 1) }), env)).status).toBe(413);

    const limited = makeEnv({ SHARE_LIMIT: mockRateLimit(1) });
    expect((await worker.fetch(req("/api/share", { method: "POST", body }), limited)).status).toBe(201);
    expect((await worker.fetch(req("/api/share", { method: "POST", body }), limited)).status).toBe(429);
  });
});

describe("worker auth API", () => {
  it("never stores plaintext email, enforces single-use magic links, and checks cross-origin logout", async () => {
    const env = makeEnv();
    const email = "Secret.User@Example.com";
    const { cookie, magicUrl } = await signIn(env, email);

    // Plaintext email must not appear anywhere in KV keys or metadata.
    for (const [k, v] of env.VAULT._store.entries()) {
      expect(k.toLowerCase()).not.toContain("secret.user");
      expect(JSON.stringify(v.metadata)).not.toContain("secret.user");
    }

    // Replaying the magic link fails.
    const replay = await worker.fetch(new Request(magicUrl), env);
    expect(replay.status).toBe(302);
    expect(replay.headers.get("location")).toBe(`${ORIGIN}/?signin=expired`);

    // Session works.
    const me = await worker.fetch(req("/api/auth/me", { headers: { cookie } }), env);
    expect(await me.json()).toEqual({ signedIn: true });

    // Cross-origin logout is rejected.
    expect(
      (await worker.fetch(req("/api/auth/logout", { method: "POST", origin: "https://evil.example", headers: { cookie } }), env)).status
    ).toBe(403);

    // Same-origin logout invalidates the session.
    const out = await worker.fetch(req("/api/auth/logout", { method: "POST", headers: { cookie } }), env);
    expect(out.status).toBe(200);
    const meAfter = await worker.fetch(req("/api/auth/me", { headers: { cookie } }), env);
    expect(await meAfter.json()).toEqual({ signedIn: false });
  });

  it("rate-limits sign-in requests and rejects invalid emails", async () => {
    const env = makeEnv({ AUTH_LIMIT: mockRateLimit(1) });
    const bad = await worker.fetch(
      req("/api/auth/request", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "nope" }) }),
      env
    );
    expect(bad.status).toBe(400);

    const ok = await worker.fetch(
      req("/api/auth/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "a@b.com" }),
      }),
      env
    );
    expect(ok.status).toBe(200);

    const throttled = await worker.fetch(
      req("/api/auth/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "a@b.com" }),
      }),
      env
    );
    expect(throttled.status).toBe(429);
  });
});

describe("worker vault API", () => {
  it("enforces optimistic concurrency with version headers and 409 Conflict", async () => {
    const env = makeEnv();
    const { cookie } = await signIn(env, "alice@example.com");

    expect((await worker.fetch(req("/api/vault"), env)).status).toBe(401);
    expect(await (await worker.fetch(req("/api/vault/status", { headers: { cookie } }), env)).json()).toEqual({ exists: false });

    const blob1 = new Uint8Array(32).fill(1);
    const blob2 = new Uint8Array(32).fill(2);
    const blob3 = new Uint8Array(32).fill(3);

    // Initial write from version 0 -> version 1.
    const p1 = await worker.fetch(
      req("/api/vault", { method: "PUT", headers: { cookie, "x-mdread-if-version": "0" }, body: blob1 }),
      env
    );
    expect(p1.status).toBe(200);
    expect(await p1.json()).toEqual({ ok: true, version: 1 });

    // GET returns the version header and ETag.
    const g1 = await worker.fetch(req("/api/vault", { headers: { cookie } }), env);
    expect(g1.status).toBe(200);
    expect(g1.headers.get("x-mdread-vault-version")).toBe("1");
    expect(g1.headers.get("etag")).toBe('"v1"');

    // Stale write claiming version 0 is rejected with 409 without clobbering.
    const conflict = await worker.fetch(
      req("/api/vault", { method: "PUT", headers: { cookie, "x-mdread-if-version": "0" }, body: blob2 }),
      env
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ version: 1 });

    // Stored bytes are still blob1.
    const check = await worker.fetch(req("/api/vault", { headers: { cookie } }), env);
    expect(new Uint8Array(await check.arrayBuffer())).toEqual(blob1);

    // Matching version succeeds and advances to version 2.
    const p2 = await worker.fetch(
      req("/api/vault", { method: "PUT", headers: { cookie, "x-mdread-if-version": "1" }, body: blob3 }),
      env
    );
    expect(p2.status).toBe(200);
    expect(await p2.json()).toEqual({ ok: true, version: 2 });
  });

  it("isolates vault documents per account and enforces MAX_DOCS server-side", async () => {
    const env = makeEnv();
    const alice = await signIn(env, "alice@example.com");
    const bob = await signIn(env, "bob@example.com");
    const body = new Uint8Array(32).fill(7);

    // Seed MAX_DOCS documents for Alice.
    for (let i = 0; i < MAX_DOCS; i++) {
      const id = `doc_${String(i).padStart(6, "0")}`;
      const res = await worker.fetch(req(`/api/vault/doc/${id}`, { method: "PUT", headers: { cookie: alice.cookie }, body }), env);
      expect(res.status).toBe(200);
    }

    // Bob cannot read Alice's doc.
    expect((await worker.fetch(req("/api/vault/doc/doc_000000", { headers: { cookie: bob.cookie } }), env)).status).toBe(404);

    // Updating an existing doc id at capacity is still allowed.
    const updated = await worker.fetch(
      req("/api/vault/doc/doc_000000", { method: "PUT", headers: { cookie: alice.cookie }, body: new Uint8Array(32).fill(9) }),
      env
    );
    expect(updated.status).toBe(200);

    // Adding doc #201 is rejected with 403.
    const over = await worker.fetch(
      req("/api/vault/doc/doc_overflow", { method: "PUT", headers: { cookie: alice.cookie }, body }),
      env
    );
    expect(over.status).toBe(403);

    // Deleting one doc frees a slot.
    expect((await worker.fetch(req("/api/vault/doc/doc_000000", { method: "DELETE", headers: { cookie: alice.cookie } }), env)).status).toBe(
      200
    );
    expect((await worker.fetch(req("/api/vault/doc/doc_overflow", { method: "PUT", headers: { cookie: alice.cookie }, body }), env)).status).toBe(
      200
    );
  });

  it("enforces VAULT_LIMIT when configured", async () => {
    const env = makeEnv({ VAULT_LIMIT: mockRateLimit(2) });
    const { cookie } = await signIn(env);
    const body = new Uint8Array(32).fill(5);

    expect((await worker.fetch(req("/api/vault", { method: "PUT", headers: { cookie }, body }), env)).status).toBe(200);
    expect((await worker.fetch(req("/api/vault/doc/abcdefgh12", { method: "PUT", headers: { cookie }, body }), env)).status).toBe(200);
    expect((await worker.fetch(req("/api/vault", { method: "PUT", headers: { cookie }, body }), env)).status).toBe(429);
  });
});
