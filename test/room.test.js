import { describe, it, expect } from "vitest";
import * as Y from "yjs";
import { Room, T, COMPACT_AT } from "../worker/room.js";
import { newKey, sealBytes, openBytes } from "../src/modules/crypto.js";
import { mockRoomCtx, mockSocket } from "./helpers/cf-mock.js";

function frame(type, ...parts) {
  const len = 1 + parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(len);
  out[0] = type;
  let at = 1;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

function u32be(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, false);
  return b;
}

describe("Room Durable Object (E2EE CRDT relay)", () => {
  it("relays sealed Yjs updates, stays blind to plaintext, and replays to late joiners", async () => {
    const ctx = mockRoomCtx();
    const room = new Room(ctx, {});
    const key = await newKey();

    const wsA = mockSocket();
    const wsB = mockSocket();
    ctx.acceptWebSocket(wsA);
    ctx.acceptWebSocket(wsB);

    const docA = new Y.Doc();
    const updates = [];
    docA.on("update", (u) => updates.push(u));
    docA.getText("md").insert(0, "Top secret manuscript");

    const sealed = await sealBytes(key, updates[0]);
    await room.webSocketMessage(wsA, frame(T.UPDATE, sealed));

    // Peer B got the frame; Peer A was not echoed its own frame.
    expect(wsA.sent).toHaveLength(0);
    expect(wsB.sent).toHaveLength(1);
    expect(wsB.sent[0][0]).toBe(T.UPDATE);

    // Nothing stored in DO storage contains plaintext.
    const stored = [...ctx.storage._map.values()].filter((v) => v instanceof Uint8Array);
    expect(stored).toHaveLength(1);
    expect(new TextDecoder().decode(stored[0])).not.toContain("secret");

    // Late-joining Peer C replays the log and decrypts the full document.
    const wsC = mockSocket();
    ctx.acceptWebSocket(wsC);
    await room.replay(wsC);

    const docC = new Y.Doc();
    let synced = false;
    for (const f of wsC.sent) {
      if (f[0] === T.UPDATE) Y.applyUpdate(docC, await openBytes(key, f.subarray(1)));
      if (f[0] === T.SYNCED) synced = true;
    }
    expect(synced).toBe(true);
    expect(docC.getText("md").toString()).toBe("Top secret manuscript");
  });

  it("preserves concurrent peer updates that arrive while a snapshot is in flight", async () => {
    const ctx = mockRoomCtx();
    const room = new Room(ctx, {});
    const key = await newKey();

    const wsA = mockSocket();
    const wsB = mockSocket();
    ctx.acceptWebSocket(wsA);
    ctx.acceptWebSocket(wsB);

    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const pendingA = [];
    docA.on("update", (u) => pendingA.push(u));

    // Peer A makes COMPACT_AT edits, reaching the compaction threshold.
    for (let i = 0; i < COMPACT_AT; i++) {
      docA.getText("md").insert(docA.getText("md").length, `a${i},`);
      const u = pendingA.pop();
      await room.webSocketMessage(wsA, frame(T.UPDATE, await sealBytes(key, u)));
    }

    // Server asked Peer A to compact with cutoff === COMPACT_AT.
    const compactMsg = wsA.sent.find((f) => f[0] === T.COMPACT);
    expect(compactMsg).toBeDefined();
    expect(compactMsg.byteLength).toBe(5);
    const cutoff = new DataView(compactMsg.buffer, compactMsg.byteOffset + 1, 4).getUint32(0, false);
    expect(cutoff).toBe(COMPACT_AT);

    // Peer A encodes its snapshot BEFORE receiving Peer B's concurrent edit.
    const snapFromA = await sealBytes(key, Y.encodeStateAsUpdate(docA));

    // Meanwhile, Peer B syncs everything up to now and sends a concurrent edit
    // that reaches the Durable Object BEFORE Peer A's snapshot lands!
    for (const f of wsB.sent) {
      if (f[0] === T.UPDATE) Y.applyUpdate(docB, await openBytes(key, f.subarray(1)));
    }
    const pendingB = [];
    docB.on("update", (u) => pendingB.push(u));
    docB.getText("md").insert(docB.getText("md").length, "CONCURRENT_FROM_B");
    await room.webSocketMessage(wsB, frame(T.UPDATE, await sealBytes(key, pendingB.pop())));

    // Now Peer A's in-flight SNAPSHOT_AT(cutoff) arrives at the DO.
    await room.webSocketMessage(wsA, frame(T.SNAPSHOT_AT, u32be(cutoff), snapFromA));

    // Log should now contain ONLY the snapshot (u:0) plus B's concurrent update (u:200).
    const remaining = await ctx.storage.list({ prefix: "u:" });
    expect(remaining.size).toBe(2);
    expect(await ctx.storage.get("compactedTo")).toBe(COMPACT_AT);
    expect(await ctx.storage.get("seq")).toBe(COMPACT_AT + 1);

    // A brand-new Peer C replaying storage must see BOTH A's 200 edits AND B's concurrent edit.
    const wsC = mockSocket();
    await room.replay(wsC);
    const docC = new Y.Doc();
    for (const f of wsC.sent) {
      if (f[0] === T.UPDATE) Y.applyUpdate(docC, await openBytes(key, f.subarray(1)));
    }
    const text = docC.getText("md").toString();
    expect(text).toContain("a0,");
    expect(text).toContain(`a${COMPACT_AT - 1},`);
    expect(text).toContain("CONCURRENT_FROM_B");

    // Stale or out-of-range snapshots are ignored.
    await room.webSocketMessage(wsA, frame(T.SNAPSHOT_AT, u32be(cutoff), snapFromA));
    await room.webSocketMessage(wsA, frame(T.SNAPSHOT_AT, u32be(9999), snapFromA));
    expect((await ctx.storage.list({ prefix: "u:" })).size).toBe(2);
  });

  it("tracks peer count on close and cleans up only when idle on alarm", async () => {
    const ctx = mockRoomCtx();
    const room = new Room(ctx, {});
    const wsA = mockSocket();
    const wsB = mockSocket();
    ctx.acceptWebSocket(wsA);
    ctx.acceptWebSocket(wsB);

    await ctx.storage.put("u:000000000000", new Uint8Array([1, 2, 3]));

    // Alarm while sockets are open keeps storage alive and reschedules.
    await room.alarm();
    expect(ctx.storage._map.size).toBe(1);
    expect(ctx.storage._alarm()).toBeGreaterThan(Date.now());

    // Closing wsA announces 1 remaining peer to wsB.
    room.webSocketClose(wsA);
    wsA.close();
    expect(wsB.sent.at(-1)).toEqual(new Uint8Array([T.PEERS, 1]));

    // Once everyone disconnects, alarm deletes all room storage.
    wsB.close();
    await room.alarm();
    expect(ctx.storage._map.size).toBe(0);
  });
});
