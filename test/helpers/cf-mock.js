/* Minimal in-memory Cloudflare Workers mocks for Node Vitest runs.
   Implements only the surface area worker/*.js actually touches: KV,
   RateLimiter, DurableObjectStorage (including the 128-key delete cap and
   exclusive `end` on list), and hibernatable WebSockets. */

import { timingSafeEqual } from "node:crypto";

export function installTimingSafeEqual() {
  if (typeof crypto.subtle.timingSafeEqual === "function") return;
  crypto.subtle.timingSafeEqual = (a, b) => {
    const ba = ArrayBuffer.isView(a) ? Buffer.from(a.buffer, a.byteOffset, a.byteLength) : Buffer.from(a);
    const bb = ArrayBuffer.isView(b) ? Buffer.from(b.buffer, b.byteOffset, b.byteLength) : Buffer.from(b);
    if (ba.byteLength !== bb.byteLength) throw new TypeError("Input buffers must have the same byte length");
    return timingSafeEqual(ba, bb);
  };
}

function toBytes(v) {
  if (typeof v === "string") return new TextEncoder().encode(v);
  if (v instanceof Uint8Array) return v.slice();
  if (v instanceof ArrayBuffer) return new Uint8Array(v.slice(0));
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  throw new TypeError("Unsupported KV value type");
}

function asType(bytes, type) {
  if (type === "arrayBuffer") return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  if (type === "stream") {
    let cancelled = false;
    const s = new ReadableStream({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    s._cancelled = () => cancelled;
    return s;
  }
  return new TextDecoder().decode(bytes);
}

export function mockKV() {
  const store = new Map();
  return {
    _store: store,
    async get(key, opts) {
      const entry = store.get(key);
      if (!entry) return null;
      const type = typeof opts === "string" ? opts : opts?.type || "text";
      return asType(entry.bytes, type);
    },
    async getWithMetadata(key, opts) {
      const entry = store.get(key);
      if (!entry) return { value: null, metadata: null };
      const type = typeof opts === "string" ? opts : opts?.type || "text";
      return { value: asType(entry.bytes, type), metadata: entry.metadata ?? null };
    },
    async put(key, value, opts = {}) {
      store.set(key, { bytes: toBytes(value), metadata: opts.metadata ?? null, ttl: opts.expirationTtl });
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = "", limit = 1000 } = {}) {
      const matching = [...store.keys()]
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((name) => ({ name, metadata: store.get(name).metadata }));
      const sliced = matching.slice(0, limit);
      return { keys: sliced, list_complete: matching.length <= limit };
    },
  };
}

export function mockRateLimit(max) {
  const counts = new Map();
  return {
    async limit({ key }) {
      const n = (counts.get(key) || 0) + 1;
      counts.set(key, n);
      return { success: n <= max };
    },
  };
}

export function mockDOStorage() {
  const map = new Map();
  let alarm = null;
  return {
    _map: map,
    _alarm: () => alarm,
    async get(key) {
      return map.get(key);
    },
    async put(key, value) {
      map.set(key, value instanceof Uint8Array ? value.slice() : value);
    },
    async delete(keyOrKeys) {
      if (Array.isArray(keyOrKeys)) {
        if (keyOrKeys.length > 128) throw new Error("DO storage.delete accepts at most 128 keys");
        let n = 0;
        for (const k of keyOrKeys) if (map.delete(k)) n++;
        return n;
      }
      return map.delete(keyOrKeys);
    },
    async deleteAll() {
      map.clear();
    },
    async list({ prefix = "", end } = {}) {
      const out = new Map();
      for (const k of [...map.keys()].sort()) {
        if (prefix && !k.startsWith(prefix)) continue;
        if (end !== undefined && k >= end) continue;
        out.set(k, map.get(k));
      }
      return out;
    },
    async setAlarm(ts) {
      alarm = ts;
    },
    async getAlarm() {
      return alarm;
    },
  };
}

export function mockSocket() {
  return {
    sent: [],
    closed: false,
    send(frame) {
      if (this.closed) throw new Error("Socket closed");
      this.sent.push(frame instanceof Uint8Array ? frame.slice() : new Uint8Array(frame));
    },
    close() {
      this.closed = true;
    },
  };
}

export function mockRoomCtx() {
  const storage = mockDOStorage();
  const sockets = [];
  return {
    storage,
    _sockets: sockets,
    acceptWebSocket(ws) {
      sockets.push(ws);
    },
    getWebSockets() {
      return sockets.filter((s) => !s.closed);
    },
  };
}
