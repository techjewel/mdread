/* Formatting commands and a floating selection toolbar for CodeMirror 6.
   All commands edit raw Markdown byte-for-byte and tag their transactions with
   userEvent "input.format" so undo, dirty state, and Yjs co-editing all work. */

import { EditorSelection, StateField } from "@codemirror/state";
import { showTooltip } from "@codemirror/view";

const format = (view, spec) => {
  view.dispatch(view.state.update(spec, { userEvent: "input.format", scrollIntoView: true }));
  return true;
};

/* ---------------- inline wrap toggle ---------------- */

export function isWrapped(state, pre, post = pre) {
  const r = state.selection.main;
  const doc = state.doc;
  const sel = doc.sliceString(r.from, r.to);
  if (sel.length >= pre.length + post.length && sel.startsWith(pre) && sel.endsWith(post)) return true;
  if (r.from >= pre.length && r.to + post.length <= doc.length) {
    return doc.sliceString(r.from - pre.length, r.from) === pre && doc.sliceString(r.to, r.to + post.length) === post;
  }
  return false;
}

// Wrap or unwrap every selection range cleanly, keeping inner text selected.
export const toggleWrap = (pre, post = pre) => (view) =>
  format(
    view,
    view.state.changeByRange((r) => {
      const doc = view.state.doc;
      const sel = doc.sliceString(r.from, r.to);
      // Case 1: markers sit inside the selection (`**word**`).
      if (sel.length >= pre.length + post.length && sel.startsWith(pre) && sel.endsWith(post)) {
        const inner = sel.slice(pre.length, sel.length - post.length);
        return {
          changes: { from: r.from, to: r.to, insert: inner },
          range: EditorSelection.range(r.from, r.from + inner.length),
        };
      }
      // Case 2: markers sit immediately outside the selection.
      if (
        r.from >= pre.length &&
        r.to + post.length <= doc.length &&
        doc.sliceString(r.from - pre.length, r.from) === pre &&
        doc.sliceString(r.to, r.to + post.length) === post
      ) {
        return {
          changes: [
            { from: r.from - pre.length, to: r.from, insert: "" },
            { from: r.to, to: r.to + post.length, insert: "" },
          ],
          range: EditorSelection.range(r.from - pre.length, r.to - pre.length),
        };
      }
      // Case 3: wrap it.
      return {
        changes: [
          { from: r.from, insert: pre },
          { from: r.to, insert: post },
        ],
        range: EditorSelection.range(r.from + pre.length, r.to + pre.length),
      };
    })
  );

/* ---------------- block toggles ---------------- */

function selectedLines(state) {
  const seen = new Set();
  const lines = [];
  for (const r of state.selection.ranges) {
    const start = state.doc.lineAt(r.from).number;
    const end = state.doc.lineAt(r.to).number;
    for (let n = start; n <= end; n++) {
      if (!seen.has(n)) {
        seen.add(n);
        lines.push(state.doc.line(n));
      }
    }
  }
  return lines;
}

export const toggleHeading = (level) => (view) => {
  const prefix = "#".repeat(level) + " ";
  const changes = [];
  for (const line of selectedLines(view.state)) {
    const m = /^(#{1,6})[ \t]+/.exec(line.text);
    if (m && m[1].length === level) {
      changes.push({ from: line.from, to: line.from + m[0].length, insert: "" });
    } else if (m) {
      changes.push({ from: line.from, to: line.from + m[0].length, insert: prefix });
    } else {
      changes.push({ from: line.from, insert: prefix });
    }
  }
  return format(view, { changes });
};

export const toggleQuote = (view) => {
  const lines = selectedLines(view.state);
  const allQuoted = lines.every((l) => /^>[ \t]?/.test(l.text));
  const changes = lines.map((line) => {
    if (allQuoted) {
      const m = /^>[ \t]?/.exec(line.text);
      return { from: line.from, to: line.from + (m ? m[0].length : 0), insert: "" };
    }
    return { from: line.from, insert: "> " };
  });
  return format(view, { changes });
};

export const toggleTask = (view) => {
  const lines = selectedLines(view.state);
  const allTasks = lines.every((l) => /^\s*[-*+]\s+\[[ xX]\]\s+/.test(l.text));
  const changes = lines.map((line) => {
    if (allTasks) {
      const m = /^(\s*)[-*+]\s+\[[ xX]\]\s+/.exec(line.text);
      return { from: line.from + m[1].length, to: line.from + m[0].length, insert: "" };
    }
    const bullet = /^(\s*)[-*+]\s+/.exec(line.text);
    if (bullet) {
      return { from: line.from + bullet[1].length, to: line.from + bullet[0].length, insert: "- [ ] " };
    }
    const indent = /^(\s*)/.exec(line.text)[1];
    return { from: line.from + indent.length, insert: "- [ ] " };
  });
  return format(view, { changes });
};

// [selection](url), with "url" selected so the next paste or keystroke fills it.
export const linkSel = (view) =>
  format(
    view,
    view.state.changeByRange((r) => {
      const text = view.state.sliceDoc(r.from, r.to) || "text";
      const url = r.from + text.length + 3;
      return {
        changes: { from: r.from, to: r.to, insert: `[${text}](url)` },
        range: EditorSelection.range(url, url + 3),
      };
    })
  );

/* ---------------- floating selection toolbar ---------------- */

const headingLevelAt = (state) => {
  const line = state.doc.lineAt(state.selection.main.from);
  const m = /^(#{1,6})[ \t]+/.exec(line.text);
  return m ? m[1].length : 0;
};

const QUOTE_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true"><path d="M5 7v10M9 8h10M9 12h8M9 16h10" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`;
const TASK_SVG = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="3.5" stroke="currentColor" stroke-width="1.6"/><path d="M8.5 12.2l2.4 2.4 4.8-5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const TOOLS = [
  { id: "bold", label: "B", title: "Bold (⌘B)", cls: "cm-fmtbar__b", run: toggleWrap("**"), active: (s) => isWrapped(s, "**") },
  { id: "italic", label: "I", title: "Italic (⌘I)", cls: "cm-fmtbar__i", run: toggleWrap("*"), active: (s) => isWrapped(s, "*") && !isWrapped(s, "**") },
  { id: "strike", label: "S", title: "Strikethrough (⇧⌘X)", cls: "cm-fmtbar__s", run: toggleWrap("~~"), active: (s) => isWrapped(s, "~~") },
  { id: "code", label: "</>", title: "Inline code (⌘`)", cls: "cm-fmtbar__code", run: toggleWrap("`"), active: (s) => isWrapped(s, "`") },
  { sep: true },
  { id: "h1", label: "H1", title: "Heading 1 (⌥⌘1)", run: toggleHeading(1), active: (s) => headingLevelAt(s) === 1 },
  { id: "h2", label: "H2", title: "Heading 2 (⌥⌘2)", run: toggleHeading(2), active: (s) => headingLevelAt(s) === 2 },
  { id: "h3", label: "H3", title: "Heading 3 (⌥⌘3)", run: toggleHeading(3), active: (s) => headingLevelAt(s) === 3 },
  { sep: true },
  { id: "quote", svg: QUOTE_SVG, title: "Quote", run: toggleQuote, active: (s) => /^>[ \t]?/.test(s.doc.lineAt(s.selection.main.from).text) },
  { id: "task", svg: TASK_SVG, title: "Task list", run: toggleTask, active: (s) => /^\s*[-*+]\s+\[[ xX]\]\s+/.test(s.doc.lineAt(s.selection.main.from).text) },
  { id: "link", label: "Link", title: "Link (⌘K)", run: linkSel, active: () => false },
];

function makeTooltip(state) {
  const r = state.selection.main;
  if (r.empty) return null;
  return {
    pos: r.from,
    end: r.to,
    above: true,
    strictSide: false,
    create(view) {
      const dom = document.createElement("div");
      dom.className = "cm-fmtbar";
      dom.setAttribute("role", "toolbar");
      dom.setAttribute("aria-label", "Formatting");

      const btns = [];
      for (const t of TOOLS) {
        if (t.sep) {
          const sep = document.createElement("span");
          sep.className = "cm-fmtbar__sep";
          sep.setAttribute("aria-hidden", "true");
          dom.appendChild(sep);
          continue;
        }
        const b = document.createElement("button");
        b.type = "button";
        b.className = `cm-fmtbar__btn ${t.cls || ""}`.trim();
        if (t.svg) b.innerHTML = t.svg;
        else b.textContent = t.label;
        b.title = t.title;
        b.setAttribute("aria-label", t.title);
        // Prevent mousedown from collapsing the selection before the command runs.
        b.addEventListener("mousedown", (e) => {
          e.preventDefault();
          t.run(view);
        });
        dom.appendChild(b);
        btns.push([b, t]);
      }

      const syncActive = (st) => {
        for (const [b, t] of btns) b.classList.toggle("is-on", !!t.active(st));
      };
      syncActive(view.state);

      return {
        dom,
        update(u) {
          if (u.docChanged || u.selectionSet) syncActive(u.state);
        },
      };
    },
  };
}

export const selectionToolbar = StateField.define({
  create: makeTooltip,
  update(prev, tr) {
    if (!tr.docChanged && !tr.selection) return prev;
    return makeTooltip(tr.state);
  },
  provide: (f) => showTooltip.from(f),
});
