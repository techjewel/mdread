/* Vault UI — sidebar preview, full searchable vault dialog, and account
   sign-in/setup/unlock dialog.

   All state, crypto, sync, and API logic lives in vault-store.js; this module
   only binds DOM elements and reacts to store changes.

   Which account pane shows is a data-vault attribute the stylesheet reacts to;
   no layout classes are toggled from JS. Panes: out → sent → (setup | locked) → on */

import {
  vaultState,
  readShares,
  readDocs,
  docForPath,
  knownEmail,
  rememberEmail,
  requestMagicLink,
  refreshSession,
  signOut,
  lockVault,
  clearStoredKey,
  restoreKey,
  vaultExists,
  unlockVault,
  saveDocToVault,
  fetchVaultDoc,
  removeVaultDoc,
  onVaultState,
  notifyVaultChange,
  syncSoon,
  onVaultChange,
} from "./vault-store.js";
import { revokeShare, copyLink } from "./share.js";
import { debounce } from "./util.js";
import { $, app, MD_RE } from "./dom.js";
import { getText } from "./editor.js";
import { toast } from "./ui.js";
import { state } from "./state.js";
import { renderTree } from "./tree.js";
import { openDoc } from "./document.js";

export { syncSoon, onVaultChange };

const MIN_PASS = 10;
const SIDEBAR_MAX = 5; // the sidebar previews; "Show all" opens the real thing
const el = (id) => $(`#${id}`);

/* Inactive panes stay in the DOM but are display:none, which leaves several
   hidden password fields on the page. Password managers attach their inline
   menu to those, then see the field vanish when the pane switches, and disable
   themselves on the whole page as a safety measure (Bitwarden says so out
   loud). Disabled inputs are ignored by autofill, so only the visible pane's
   fields are ever candidates. */
function setPane(name) {
  const box = el("vault");
  box.dataset.vault = name;
  box.querySelectorAll(".vault__pane").forEach((pane) => {
    const active = pane.dataset.pane === name;
    pane.querySelectorAll("input").forEach((i) => (i.disabled = !active));
  });
}

function showError(msg) {
  const e = el("vaultErr");
  if (!e) return;
  e.textContent = msg || "";
  e.hidden = !msg;
}

/* The sidebar entry and the share dialog's one-line summary both mirror vault
   state, so neither becomes the only place sync is visible. */
export function renderVault() {
  if (!el("vault")) return;

  const mode = vaultState.unlocked ? "on" : vaultState.signedIn ? "locked" : "out";

  const line = el("shareSyncText");
  if (line) {
    line.textContent =
      mode === "on"
        ? `Synced to ${vaultState.email}`
        : mode === "locked"
          ? "Signed in — unlock to sync these links"
          : "These links live in this browser only";
    el("shareSyncAct").textContent = mode === "on" ? "Manage" : mode === "locked" ? "Unlock" : "Set up sync";
  }

  if (vaultState.unlocked) el("vaultWho").textContent = vaultState.email;
  if (vaultState.lastError) showError(vaultState.lastError);
  renderVaultBox();
  if (el("vaultDlg")?.open) renderVaultGrid();
}

/* ---------------- the sidebar vault ---------------- */

async function confirmRemove(d, btn) {
  btn.disabled = true;
  try {
    await removeVaultDoc(d.id);
    toast("Removed from vault");
  } catch {
    toast("Could not remove that");
    btn.disabled = false;
  }
  renderVaultBox();
  if (el("vaultDlg").open) renderVaultGrid();
}

const XMARK = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`;

// One row shape, two homes: the sidebar preview and the full grid.
function docRow(d, { wide }) {
  const row = document.createElement("div");
  row.className = wide ? "vcard" : "vrow";
  row.classList.toggle("is-current", state.current?.vaultId === d.id);

  const open = document.createElement("button");
  open.className = wide ? "vcard__open" : "vrow__open";
  open.title = d.path;

  const nm = document.createElement("span");
  nm.className = wide ? "vcard__name" : "vrow__name";
  nm.textContent = d.name.replace(MD_RE, "");

  const meta = document.createElement("span");
  meta.className = wide ? "vcard__meta" : "vrow__meta";
  meta.textContent = wide
    ? `${d.path} · ${fmtSize(d.size)} · saved ${fmtWhen(d.updatedAt)}`
    : `${fmtSize(d.size)} · ${fmtWhen(d.updatedAt)}`;

  open.append(nm, meta);
  open.addEventListener("click", async () => {
    await openFromVault(d);
    if (wide) el("vaultDlg").close();
  });

  const del = document.createElement("button");
  del.className = wide ? "vcard__del" : "vrow__del";
  del.setAttribute("aria-label", `Remove ${d.name} from your vault`);
  del.title = "Remove from vault";
  del.innerHTML = wide ? "Remove" : XMARK;
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    confirmRemove(d, del);
  });

  row.append(open, del);
  return row;
}

export function renderVaultBox() {
  const box = el("vaultBox");
  if (!box) return;

  const docs = readDocs();
  const links = readShares();
  const total = docs.length + links.length;
  // "on" once there's anything at all — links count as vault contents even
  // before a document is saved.
  const mode = !vaultState.signedIn ? "out" : !vaultState.unlocked ? "locked" : total ? "on" : "empty";
  box.dataset.state = mode;

  el("vaultBoxCount").textContent = mode === "on" ? String(total) : "";
  el("vaultShowAll").hidden = mode !== "on";

  /* The add button lives in the topbar, with the document it acts on, rather
     than tucked into the sidebar. It states which of the two things it will do. */
  const add = el("vaultAddBtn");
  const canAdd = vaultState.unlocked && !!state.current && !state.shared;
  add.hidden = !canAdd;
  if (canAdd) {
    const already = docForPath(state.current.path);
    add.classList.toggle("is-saved", !!already);
    el("vaultAddLabel").textContent = already ? "In vault" : "Add to vault";
    add.title = already ? "Update the copy in your vault" : "Save this document to your vault";
  }

  const list = el("vaultList");
  list.innerHTML = "";
  const more = el("vaultMore");
  if (mode !== "on") {
    more.hidden = true;
    return;
  }

  for (const d of docs.slice(0, SIDEBAR_MAX)) list.append(docRow(d, { wide: false }));

  // Links are vault contents too, so give them a way in from here rather than
  // leaving an empty list when someone has links but no saved documents.
  if (links.length) {
    const row = document.createElement("button");
    row.className = "vaultbox__links";
    row.textContent = `${links.length} share link${links.length === 1 ? "" : "s"}`;
    row.addEventListener("click", () => openVaultDialog("links"));
    list.append(row);
  }

  more.hidden = docs.length <= SIDEBAR_MAX;
  if (!more.hidden) more.textContent = `Show all ${docs.length} documents`;
}

/* ---------------- the full vault ---------------- */

let vaultTab = "docs";

// Share links live in the same encrypted blob as documents, so they belong in
// the same place — not only behind the per-document Share dialog.
function linkRow(s) {
  const row = document.createElement("div");
  row.className = "vcard";

  const main = document.createElement("div");
  main.className = "vcard__open vcard__open--static";

  const nm = document.createElement("span");
  nm.className = "vcard__name";
  nm.textContent = s.name;

  const days = Math.max(0, Math.round((s.expiresAt - Date.now()) / 86400000));
  const meta = document.createElement("span");
  meta.className = "vcard__meta";
  meta.textContent = `${s.kind === "folder" ? `${s.count} files` : "1 file"} · expires in ${days} day${days === 1 ? "" : "s"}`;
  main.append(nm, meta);

  const copy = document.createElement("button");
  copy.className = "vcard__act";
  copy.textContent = "Copy link";
  copy.addEventListener("click", () => copyLink(`${location.origin}/s/${s.id}#k=${s.key}`));

  const kill = document.createElement("button");
  kill.className = "vcard__del";
  kill.textContent = "Revoke";
  kill.addEventListener("click", async () => {
    kill.disabled = true;
    await revokeShare(s.id);
    toast("Link revoked");
    renderVaultGrid();
  });

  row.append(main, copy, kill);
  return row;
}

export function renderVaultGrid() {
  const grid = el("vaultGrid");
  if (!grid) return;

  const docs = readDocs();
  const links = readShares();
  el("vtabDocsN").textContent = docs.length || "";
  el("vtabLinksN").textContent = links.length || "";
  el("vtabDocs").classList.toggle("is-on", vaultTab === "docs");
  el("vtabLinks").classList.toggle("is-on", vaultTab === "links");

  const q = el("vaultSearch").value.trim().toLowerCase();
  const all = vaultTab === "docs" ? docs : links;
  const shown = q ? all.filter((x) => `${x.name} ${x.path || ""}`.toLowerCase().includes(q)) : all;

  const noun = vaultTab === "docs" ? "document" : "link";
  el("vaultDlgStat").textContent = q ? `${shown.length} of ${all.length}` : `${all.length} ${noun}${all.length === 1 ? "" : "s"}`;

  grid.innerHTML = "";
  for (const x of shown) grid.append(vaultTab === "docs" ? docRow(x, { wide: true }) : linkRow(x));

  el("vaultNone").hidden = shown.length > 0 || !all.length;
  el("vaultSearch").placeholder = vaultTab === "docs" ? "Search your documents…" : "Search your links…";
}

// Opens on whichever tab actually has something, so an empty view isn't the
// first thing you meet.
function openVaultDialog(tab) {
  vaultTab = tab || (readDocs().length || !readShares().length ? "docs" : "links");
  el("vaultSearch").value = "";
  renderVaultGrid();
  const d = el("vaultDlg");
  if (!d.open) d.showModal();
}

const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

function fmtWhen(ts) {
  const mins = Math.round((Date.now() - ts) / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.round(hrs / 24);
  return days < 30 ? `${days}d ago` : new Date(ts).toLocaleDateString();
}

async function openFromVault(entry) {
  try {
    const body = await fetchVaultDoc(entry.id);
    let f = state.files.find((x) => x.vaultId === entry.id);
    if (f) {
      f.content = body.content;
    } else {
      f = {
        name: body.name,
        path: body.path,
        content: body.content,
        handle: null,
        file: null,
        dirty: false,
        draft: false,
        vaultId: entry.id,
      };
      state.files.push(f);
      renderTree();
    }
    await openDoc(f);
    renderVaultBox();
  } catch (e) {
    toast(e.message || "Could not open that document");
  }
}

async function addCurrentToVault() {
  const f = state.current;
  if (!f) return;
  const btn = el("vaultAddBtn");
  btn.disabled = true;
  try {
    // Commit anything sitting in the editor before snapshotting.
    if (app.dataset.mode !== "read") f.content = getText();
    const entry = await saveDocToVault({ name: f.name, path: f.path, content: f.content ?? "" });
    f.vaultId = entry.id;
    toast("Saved to vault ✓");
  } catch (e) {
    toast(e.message || "Could not save to the vault");
  } finally {
    btn.disabled = false;
    renderVaultBox();
    if (el("vaultDlg").open) renderVaultGrid();
  }
}

async function doSend() {
  const btn = el("vaultSend");
  const email = el("vaultEmail").value.trim();
  showError("");
  btn.disabled = true;
  btn.textContent = "Sending…";
  try {
    await requestMagicLink(email);
    rememberEmail(email); // lets the next pane prefill it
    setPane("sent");
  } catch (e) {
    showError(e.message || "Could not send that");
  } finally {
    btn.disabled = false;
    btn.textContent = "Send link";
  }
}

// Shared by "Create vault" and "Unlock" — same derivation, different wording.
async function enter(btn, email, pass, { confirm, remember = true } = {}) {
  showError("");
  if (!email) return showError("Your email address is needed");
  if (!pass) return showError("Your master password is needed");
  if (confirm !== undefined) {
    if (pass.length < MIN_PASS) return showError(`Use at least ${MIN_PASS} characters — this is the only thing protecting your vault`);
    if (pass !== confirm) return showError("Those two passwords don't match");
  }

  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Working…"; // PBKDF2 takes about a second, on purpose
  try {
    await unlockVault(email, pass, { remember });
    rememberEmail(email);
    ["vaultPass", "vaultPass2", "vaultPassU"].forEach((id) => el(id) && (el(id).value = ""));
    el("accountDlg").close(); // nothing left to ask — the vault is in the sidebar
    renderVault();
    notifyVaultChange();
    toast(confirm !== undefined ? "Vault created ✓" : "Vault unlocked ✓");
  } catch (e) {
    showError(e.message || "Could not unlock");
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
}

/* Chooses between setup and unlock, then shows the dialog. Once unlocked there
   is nothing left to ask, so it hands off to the vault itself — which is where
   the account controls now live. */
async function openAccount() {
  showError("");
  if (vaultState.unlocked) return openVaultDialog();

  const dlg = el("accountDlg");
  if (!vaultState.signedIn) setPane("out");
  else {
    setPane((await vaultExists()) ? "locked" : "setup");
    const known = knownEmail();
    ["vaultEmail2", "vaultEmail3"].forEach((id) => el(id) && !el(id).value && (el(id).value = known));
  }
  if (!dlg.open) dlg.showModal();
}

export function wireVault() {
  if (!el("vault")) return;
  const dlg = el("accountDlg");

  onVaultState(renderVault);

  /* Normalise the markup's starting state immediately. Without this, a plain
     page load leaves every pane's inputs enabled — including password fields in
     panes nobody has opened — which is precisely what makes password managers
     disable themselves. setPane() otherwise only runs once a dialog is opened. */
  setPane(el("vault").dataset.vault || "out");

  el("vaultAddBtn").addEventListener("click", addCurrentToVault);
  el("vaultBoxSignIn").addEventListener("click", openAccount);
  el("vaultBoxUnlock").addEventListener("click", openAccount);

  el("vaultShowAll").addEventListener("click", () => openVaultDialog());
  el("vaultMore").addEventListener("click", () => openVaultDialog("docs"));
  el("vtabDocs").addEventListener("click", () => {
    vaultTab = "docs";
    el("vaultSearch").value = "";
    renderVaultGrid();
  });
  el("vtabLinks").addEventListener("click", () => {
    vaultTab = "links";
    el("vaultSearch").value = "";
    renderVaultGrid();
  });
  el("vaultDlgClose").addEventListener("click", () => el("vaultDlg").close());
  el("vaultDlg").addEventListener("click", (e) => e.target === el("vaultDlg") && el("vaultDlg").close());
  el("vaultSearch").addEventListener("input", debounce(renderVaultGrid, 120));
  el("shareSyncLine").addEventListener("click", () => {
    el("shareDlg").close();
    openAccount();
  });
  el("acctClose").addEventListener("click", () => dlg.close());
  dlg.addEventListener("click", (e) => e.target === dlg && dlg.close());

  el("vaultSend").addEventListener("click", doSend);
  el("vaultEmail").addEventListener("keydown", (e) => e.key === "Enter" && doSend());
  el("vaultBack").addEventListener("click", () => {
    showError("");
    setPane("out");
  });

  const create = () =>
    enter(el("vaultCreate"), el("vaultEmail2").value.trim(), el("vaultPass").value, {
      confirm: el("vaultPass2").value,
      remember: el("vaultRemember").checked,
    });
  el("vaultCreate").addEventListener("click", create);
  el("vaultPass2").addEventListener("keydown", (e) => e.key === "Enter" && create());

  const unlock = () =>
    enter(el("vaultUnlock"), el("vaultEmail3").value.trim(), el("vaultPassU").value, {
      remember: el("vaultRememberU").checked,
    });
  el("vaultUnlock").addEventListener("click", unlock);
  el("vaultPassU").addEventListener("keydown", (e) => e.key === "Enter" && unlock());

  // Drops the derived key and forgets it on this device, without ending the session.
  el("vaultLock").addEventListener("click", async () => {
    await lockVault();
    el("vaultDlg").close();
    el("vaultEmail3").value = knownEmail();
    renderVault();
    toast("Vault locked");
  });

  el("vaultOut").addEventListener("click", async () => {
    await signOut();
    el("vaultDlg").close();
    renderVault();
    toast("Signed out");
  });

  renderVault();
}

// Called at boot. A surviving session cookie tells us *who* you are; the master
// password is still needed before any of it can be decrypted.
export async function bootVault() {
  const params = new URLSearchParams(location.search);
  const signin = params.get("signin");
  if (signin) {
    // Drop the marker so a reload doesn't repeat the message.
    history.replaceState(null, "", location.pathname + location.hash);
    if (signin === "expired") toast("That sign-in link has expired — request a new one");
  }

  if (!(await refreshSession())) {
    // No session, so any key kept here is useless — don't leave it lying around.
    await clearStoredKey();
    renderVault();
    return;
  }

  // A key kept from last visit means no password prompt at all.
  const restored = await restoreKey();
  renderVault();
  if (restored) {
    notifyVaultChange(); // the pull may have brought in links or documents from elsewhere
    return;
  }

  // Arriving fresh from a magic link, open the dialog rather than making the
  // user hunt for where to type the password they were just told about.
  if (signin === "ok") await openAccount();
}
