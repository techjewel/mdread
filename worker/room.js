/* Live co-editing rooms — a Durable Object that relays sealed CRDT updates.
 *
 * This is as blind as the share path. Clients exchange Yjs updates, each one
 * sealed with AES-GCM by src/modules/crypto.js under a key that lives in the
 * URL fragment. We append opaque frames to a log and fan them out in order;
 * merging happens in each browser, after decryption. A room never holds a
 * document, only a pile of bytes it cannot interpret.
 *
 * Why a Durable Object and not KV: this needs one authoritative, consistent
 * place per document to serialise appends and hold the open sockets. KV is
 * eventually consistent and has no sockets.
 */

export const T = {
  UPDATE: 1, // both ways: one sealed CRDT update
  SNAPSHOT: 2, // client -> server (legacy): sealed full state, replaces the log
  SYNCED: 3, // server -> client: history replay finished
  PEERS: 4, // server -> client: how many sockets are open
  COMPACT: 5, // server -> client: log is long, please send a snapshot (4-byte BE cutoff seq)
  SNAPSHOT_AT: 6, // client -> server: 4-byte BE cutoff seq + sealed state, replaces keys < cutoff
};

const MAX_FRAME = 96 * 1024; // a DO storage value caps at 128 KB; leave headroom
export const COMPACT_AT = 200; // updates before we ask someone to collapse the log
const COMPACT_RETRY = 50; // re-request every N extra updates if the first client didn't answer
const DELETE_BATCH = 128; // DO storage.delete() caps at 128 keys per call
const IDLE_MS = 30 * 86400000; // rooms with no traffic for a month delete themselves

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    if (request.headers.get("upgrade") !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }

    const [client, server] = Object.values(new WebSocketPair());
    // Hibernation: the DO may be evicted between messages, so nothing lives in
    // `this`. getWebSockets() and storage survive; instance fields do not.
    this.ctx.acceptWebSocket(server);

    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
    await this.replay(server);
    this.announce();

    return new Response(null, { status: 101, webSocket: client });
  }

  /* Send everything we hold, oldest first, then mark the client caught up. */
  async replay(ws) {
    const log = await this.ctx.storage.list({ prefix: "u:" });
    for (const value of log.values()) ws.send(tag(T.UPDATE, value));
    ws.send(new Uint8Array([T.SYNCED]));
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw === "string") return; // protocol is binary only
    const buf = new Uint8Array(raw);
    if (buf.length < 2 || buf.length > MAX_FRAME) return;

    const type = buf[0];
    const body = buf.slice(1); // slice, not subarray — this gets stored

    if (type === T.SNAPSHOT_AT) {
      // Bounded compaction: the client merged everything before `cutoff` and
      // re-sealed it. Replace only keys < cutoff so any peer updates that
      // arrived while this snapshot was in flight stay intact.
      if (body.length < 6) return; // 4-byte cutoff + sealed payload
      const cutoff = new DataView(body.buffer, body.byteOffset, 4).getUint32(0, false);
      const snap = body.slice(4);
      const currentSeq = (await this.ctx.storage.get("seq")) || 0;
      const compactedTo = (await this.ctx.storage.get("compactedTo")) || 0;
      if (cutoff <= compactedTo || cutoff > currentSeq) return;

      const old = await this.ctx.storage.list({ prefix: "u:", end: "u:" + seq(cutoff) });
      // Write the snapshot first so a crash mid-delete stays lossless (Yjs
      // merges duplicate updates idempotently on replay).
      await this.ctx.storage.put("u:" + seq(0), snap);
      const stale = [...old.keys()].filter((k) => k !== "u:" + seq(0));
      for (let i = 0; i < stale.length; i += DELETE_BATCH) {
        await this.ctx.storage.delete(stale.slice(i, i + DELETE_BATCH));
      }
      await this.ctx.storage.put("compactedTo", cutoff);
      await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
      return;
    }

    if (type === T.SNAPSHOT) {
      // Legacy fallback for cached clients that don't echo a cutoff sequence.
      await this.ctx.storage.deleteAll();
      await this.ctx.storage.put("u:" + seq(0), body);
      await this.ctx.storage.put("seq", 1);
      await this.ctx.storage.put("compactedTo", 1);
      await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
      return;
    }

    if (type !== T.UPDATE) return;

    const n = (await this.ctx.storage.get("seq")) || 0;
    const compactedTo = (await this.ctx.storage.get("compactedTo")) || 0;
    const nextSeq = n + 1;
    await this.ctx.storage.put("u:" + seq(n), body);
    await this.ctx.storage.put("seq", nextSeq);
    await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);

    const frame = tag(T.UPDATE, body);
    for (const peer of this.ctx.getWebSockets()) {
      if (peer !== ws) trySend(peer, frame);
    }

    // Ask the sender to collapse the log once it gets long. Include `nextSeq`
    // so the resulting snapshot only replaces updates strictly before it.
    const uncompacted = nextSeq - compactedTo;
    if (uncompacted >= COMPACT_AT && (uncompacted === COMPACT_AT || (uncompacted - COMPACT_AT) % COMPACT_RETRY === 0)) {
      const msg = new Uint8Array(5);
      msg[0] = T.COMPACT;
      new DataView(msg.buffer).setUint32(1, nextSeq, false);
      trySend(ws, msg);
    }
  }

  webSocketClose(ws) {
    this.announce(ws);
  }

  webSocketError(ws) {
    this.announce(ws);
  }

  /* Tell everyone how many are here. A count is not content — it leaks nothing
     the server doesn't already see by counting its own sockets.

     `leaving` is the socket whose close handler we're in: it is still listed by
     getWebSockets() at that point, so without excluding it the count would stay
     one too high until the next message. */
  announce(leaving) {
    const peers = this.ctx.getWebSockets().filter((ws) => ws !== leaving);
    const frame = new Uint8Array([T.PEERS, Math.min(255, peers.length)]);
    for (const ws of peers) trySend(ws, frame);
  }

  async alarm() {
    // Still busy? push the expiry out instead of deleting under live editors.
    if (this.ctx.getWebSockets().length) {
      await this.ctx.storage.setAlarm(Date.now() + IDLE_MS);
      return;
    }
    await this.ctx.storage.deleteAll();
  }
}

const seq = (n) => String(n).padStart(12, "0");

function tag(type, body) {
  const out = new Uint8Array(1 + body.byteLength);
  out[0] = type;
  out.set(new Uint8Array(body), 1);
  return out;
}

function trySend(ws, frame) {
  try {
    ws.send(frame);
  } catch {
    /* a socket that died between getWebSockets() and here is not our problem */
  }
}
