/* Vault state, crypto key management, sync, and document storage.
   No DOM imports here — UI lives in vault.js so this module stays focused on
   the data, crypto, and conflict-safe sync layer.

   Two credentials doing two different jobs:

     email           identity. A magic link proves you control it, which lets
                     you *fetch* your blob. The server stores only SHA-256(email).
     master password the key. Stretched with PBKDF2 in crypto.js and never sent
                     anywhere, in any form, ever.

   That split is what makes "the server can't read it" survive having accounts.
   It also means a forgotten master password is unrecoverable — by us or by
   anyone. That is the deal, and the UI says so before you set one.

   The blob itself is sealed with the same AES-GCM format as a share bundle. */

import { deriveVaultKey, seal, open as unseal, toB64url } from "./crypto.js";
import { debounce, readJSON } from "./util.js";
import { idbSet, idbGet, idbDel } from "./idb.js";

/* v1 held only share links. v2 adds a document index; v1 blobs are migrated on
   read rather than rejected, so an existing vault keeps working. */
const VAULT_V = 2;

const SHARES_KEY = "markread:shares";
const TOMB_KEY = "markread:shares:removed";
const TOMB_TTL = 400 * 86400000;
const DOCS_KEY = "markread:vault:docs";
const DOCS_TOMB_KEY = "markread:vault:docs:removed";
const EMAIL_KEY = "markread:vault:email";
const MAX_DOC_BYTES = 1024 * 1024; // matches the Worker's per-document cap
const MAX_DOCS = 200;
const MAX_CONFLICT_RETRIES = 2;

/* ---------------- local index & share records ----------------
   Share links and the vault document index are kept in localStorage so the
   sidebar and share dialog render without a round-trip. Document *bodies* are
   never cached in plaintext — they are fetched and decrypted on open. */

export const readShares = () => {
  const v = readJSON(SHARES_KEY);
  return Array.isArray(v) ? v : [];
};
export const writeShares = (list) => localStorage.setItem(SHARES_KEY, JSON.stringify(list));

/* Revocations need to survive a merge, or a share deleted on one device would
   be resurrected by the next sync from another. Tombstones are kept for a year,
   comfortably longer than the maximum share lifetime. */
export const readTombstones = () => {
  const v = readJSON(TOMB_KEY);
  return (Array.isArray(v) ? v : []).filter((t) => Date.now() - t.at < TOMB_TTL);
};
export const writeTombstones = (list) => localStorage.setItem(TOMB_KEY, JSON.stringify(list));

export const readDocs = () => {
  const v = readJSON(DOCS_KEY);
  return Array.isArray(v) ? v : [];
};
export const writeDocs = (list) => localStorage.setItem(DOCS_KEY, JSON.stringify(list));

const readDocTombs = () => {
  const v = readJSON(DOCS_TOMB_KEY);
  return Array.isArray(v) ? v : [];
};
const writeDocTombs = (list) => localStorage.setItem(DOCS_TOMB_KEY, JSON.stringify(list));

export const knownEmail = () => localStorage.getItem(EMAIL_KEY) || "";
export const rememberEmail = (email) => localStorage.setItem(EMAIL_KEY, email);

const newDocId = () => toB64url(crypto.getRandomValues(new Uint8Array(9)));
const emptyVault = () => ({ shares: [], removed: [], docs: [], docsRemoved: [] });

/* The derived key. Optionally persisted to IndexedDB so a reload doesn't demand
   the master password again.

   This is safe to store in a way that localStorage would not be: deriveVaultKey
   creates the key as **non-extractable**, so structured-clone keeps it usable
   for encrypt/decrypt while `crypto.subtle.exportKey` refuses to hand back the
   bytes — to us, and to anything injected into the page. The password itself is
   never stored in any form.

   The residual risk is real and stated in the UI: anyone who can use this
   browser profile can open the vault. Hence the opt-out and "Lock now". */
export const KEY_STORE = "vaultKey";
let vaultKey = null;
let vaultVersion = 0;

export const vaultState = {
  signedIn: false, // a valid session cookie exists
  unlocked: false, // …and the key is in hand, entered now or restored from IndexedDB
  remembered: false, // the key is persisted on this device
  email: "",
  syncing: false,
  lastError: "",
};

/* Callbacks so UI modules (vault.js, share.js) react without coupling the store
   to DOM code. */
let onSync = () => {};
let onState = () => {};
export const onVaultChange = (fn) => (onSync = fn);
export const onVaultState = (fn) => (onState = fn);
export const notifyVaultChange = () => onSync();

/* ---------------- server calls ---------------- */

async function api(path, opts = {}) {
  const res = await fetch(path, { credentials: "same-origin", ...opts });
  if (res.status === 204) return null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

export async function requestMagicLink(email) {
  await api("/api/auth/request", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
}

export async function refreshSession() {
  try {
    const me = await api("/api/auth/me");
    vaultState.signedIn = !!me?.signedIn;
  } catch {
    vaultState.signedIn = false;
  }
  return vaultState.signedIn;
}

export async function signOut() {
  try {
    await api("/api/auth/logout", { method: "POST" });
  } catch {
    /* the local session is dropped either way */
  }
  await lockVault();
  vaultState.signedIn = false;
}

/* Drops the derived key, from memory and from this device. */
export function lockVault() {
  vaultKey = null;
  vaultVersion = 0;
  Object.assign(vaultState, { unlocked: false, email: "", lastError: "", remembered: false });
  return idbDel(KEY_STORE).catch(() => {});
}

export function clearStoredKey() {
  return idbDel(KEY_STORE).catch(() => {});
}

/* Restores a key kept from a previous visit. The key is proved by actually
   decrypting the vault, so a stale one (the vault was rebuilt elsewhere under a
   different password) is discarded rather than left to fail later. */
export async function restoreKey() {
  let stored;
  try {
    stored = await idbGet(KEY_STORE);
  } catch {
    return false;
  }
  if (!stored) return false;

  vaultKey = stored;
  try {
    const remote = await pullVault();
    applyLocally(mergeVault(localSnapshot(), remote || emptyVault()));
  } catch {
    vaultKey = null;
    vaultVersion = 0;
    await clearStoredKey();
    return false;
  }

  Object.assign(vaultState, { unlocked: true, email: knownEmail(), remembered: true });
  return true;
}

/* ---------------- merge ----------------
   Union by id, minus anything tombstoned on either side. For documents, the
   newer `updatedAt` wins; share records are immutable once created. */

function mergeList(localList, remoteList, localTombs, remoteTombs, sortBy) {
  const tombs = new Map();
  for (const t of [...(localTombs || []), ...(remoteTombs || [])]) {
    if (!tombs.has(t.id) || t.at > tombs.get(t.id).at) tombs.set(t.id, t);
  }

  const items = new Map();
  for (const s of [...(remoteList || []), ...(localList || [])]) {
    // Documents can genuinely change, so the newer edit wins rather than local.
    const prev = items.get(s.id);
    if (!prev || (s.updatedAt || 0) >= (prev.updatedAt || 0)) items.set(s.id, s);
  }
  for (const id of tombs.keys()) items.delete(id);

  return { items: [...items.values()].sort(sortBy), tombs: [...tombs.values()] };
}

export function mergeVault(local, remote) {
  const shares = mergeList(local.shares, remote.shares, local.removed, remote.removed, (a, b) => (b.expiresAt || 0) - (a.expiresAt || 0));
  const docs = mergeList(local.docs, remote.docs, local.docsRemoved, remote.docsRemoved, (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return { shares: shares.items, removed: shares.tombs, docs: docs.items, docsRemoved: docs.tombs };
}

const localSnapshot = () => ({
  shares: readShares(),
  removed: readTombstones(),
  docs: readDocs(),
  docsRemoved: readDocTombs(),
});

function applyLocally({ shares, removed, docs, docsRemoved }) {
  writeShares(shares);
  writeTombstones(removed);
  writeDocs(docs);
  writeDocTombs(docsRemoved);
}

/* ---------------- unlock / sync ---------------- */

/* Is there already a vault for this account? Asked *before* prompting, so
   first-time setup and a returning unlock can be worded differently instead of
   sharing one hedged screen. */
export async function vaultExists() {
  try {
    const { exists } = await api("/api/vault/status");
    return !!exists;
  } catch {
    return false;
  }
}

// Derives the key, pulls the remote blob, merges it in, and pushes the result.
// Used for both creating a vault and unlocking an existing one — the only
// difference is what the UI asked for beforehand.
export async function unlockVault(email, passphrase, { remember = true } = {}) {
  vaultState.lastError = "";
  vaultKey = await deriveVaultKey(email, passphrase);

  const remote = await pullVault();

  // Only persist once the key has proved itself against the stored vault.
  await (remember ? idbSet(KEY_STORE, vaultKey) : idbDel(KEY_STORE)).catch(() => {});
  vaultState.remembered = remember;
  const merged = mergeVault(localSnapshot(), remote || emptyVault());
  applyLocally(merged);

  vaultState.unlocked = true;
  vaultState.email = email;
  await pushVault();
  return merged;
}

async function pullVault() {
  const res = await fetch("/api/vault", { credentials: "same-origin" });
  if (res.status === 404) {
    vaultVersion = 0;
    return null; // first use — nothing stored yet
  }
  if (!res.ok) throw new Error(`Could not reach your vault (${res.status})`);

  const headerVer = Number(res.headers.get("x-mdread-vault-version"));
  const ver = Number.isInteger(headerVer) && headerVer >= 0 ? headerVer : 0;

  const payload = new Uint8Array(await res.arrayBuffer());
  if (!payload.length) {
    vaultVersion = ver;
    return null;
  }

  let json;
  try {
    json = await unseal(vaultKey, payload);
  } catch {
    // The blob is intact; the key is what's wrong.
    vaultKey = null;
    vaultVersion = 0;
    throw new Error("That master password doesn't match this vault");
  }
  const blob = JSON.parse(json);
  if (blob.v > VAULT_V) throw new Error("This vault was written by a newer version of mdread");
  vaultVersion = ver;
  // v1 predates document storage; the missing keys just default to empty.
  return { docs: [], docsRemoved: [], ...blob };
}

export async function pushVault() {
  if (!vaultKey) return;
  vaultState.syncing = true;
  onState();
  try {
    for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
      const snap = localSnapshot();
      const payload = await seal(vaultKey, JSON.stringify({ v: VAULT_V, ...snap, updatedAt: Date.now() }));
      const res = await fetch("/api/vault", {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "content-type": "application/octet-stream",
          "x-mdread-if-version": String(vaultVersion),
        },
        body: payload,
      });

      if (res.status === 409 && attempt < MAX_CONFLICT_RETRIES) {
        // Another device updated the vault since our last pull: pull, merge,
        // and retry so neither side silently clobbers the other.
        const remote = await pullVault();
        applyLocally(mergeVault(localSnapshot(), remote || emptyVault()));
        continue;
      }

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `Sync failed (${res.status})`);
      }

      const data = await res.json().catch(() => ({}));
      if (Number.isInteger(data.version)) vaultVersion = data.version;
      vaultState.lastError = "";
      return;
    }
  } catch (e) {
    vaultState.lastError = e.message || "Sync failed";
  } finally {
    vaultState.syncing = false;
    onState();
    onSync();
  }
}

/* ---------------- documents ----------------
   Bodies are sealed with the same master-password key and stored one per
   request, so saving one document doesn't rewrite the rest. The index entry
   (name, size, timestamp) rides in the vault blob; the body never does. */

export const isUnlocked = () => !!vaultKey;
export const findDoc = (id) => readDocs().find((d) => d.id === id);

// Matching an existing entry by path means re-saving updates in place rather
// than piling up duplicates of the same file.
export const docForPath = (path) => readDocs().find((d) => d.path === path);

export async function saveDocToVault({ name, path, content }) {
  if (!vaultKey) throw new Error("Unlock your vault first");

  const bytes = new TextEncoder().encode(content || "").length;
  if (bytes > MAX_DOC_BYTES) throw new Error("That document is too large for the vault (1 MB maximum)");

  const existing = docForPath(path);
  if (!existing && readDocs().length >= MAX_DOCS) throw new Error(`The vault holds up to ${MAX_DOCS} documents`);

  const id = existing?.id || newDocId();
  const payload = await seal(vaultKey, JSON.stringify({ v: 1, name, path, content }));

  const res = await fetch(`/api/vault/doc/${id}`, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/octet-stream" },
    body: payload,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Could not save to the vault (${res.status})`);
  }

  const entry = { id, name, path, size: bytes, updatedAt: Date.now() };
  writeDocs([entry, ...readDocs().filter((d) => d.id !== id)]);
  await pushVault();
  return entry;
}

export async function fetchVaultDoc(id) {
  if (!vaultKey) throw new Error("Unlock your vault first");

  const res = await fetch(`/api/vault/doc/${id}`, { credentials: "same-origin" });
  if (res.status === 404) throw new Error("That document is no longer in your vault");
  if (!res.ok) throw new Error(`Could not open that document (${res.status})`);

  const payload = new Uint8Array(await res.arrayBuffer());
  return JSON.parse(await unseal(vaultKey, payload));
}

export async function removeVaultDoc(id) {
  try {
    await fetch(`/api/vault/doc/${id}`, { method: "DELETE", credentials: "same-origin" });
  } catch {
    /* the index entry goes either way; a stray blob is unreadable regardless */
  }
  writeDocs(readDocs().filter((d) => d.id !== id));
  writeDocTombs([{ id, at: Date.now() }, ...readDocTombs().filter((t) => t.id !== id)]);
  await pushVault();
}

/* Share create/revoke call this; it coalesces bursts into one upload. */
export const syncSoon = debounce(() => {
  if (vaultKey) pushVault();
}, 800);
