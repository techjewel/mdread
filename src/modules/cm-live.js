/* Obsidian-style Live Preview for CodeMirror 6.
   Decorates the Lezer markdown syntax tree in place so the document looks like
   the reading view while keeping the underlying buffer 100% raw Markdown text
   (byte-for-byte saves, zero AST round-tripping, full Yjs compatibility).

   Block syntax (# headings, > quotes, --- rules, callout headers) reveals when
   the caret enters that line; inline syntax (**, *, ~~, `, [label](url),
   [[wiki links]]) reveals when the caret or selection touches that construct. */

import { RangeSetBuilder } from "@codemirror/state";
import { Decoration, ViewPlugin, WidgetType, EditorView } from "@codemirror/view";
import { syntaxTree } from "@codemirror/language";

// Mirrors CALLOUT_KIND in markdown.js so callouts match Read mode identically.
const CALLOUT_KIND = {
  note: "note", info: "note", todo: "note", abstract: "note", summary: "note", tldr: "note",
  example: "note", quote: "note", cite: "note",
  tip: "tip", hint: "tip", success: "tip", check: "tip", done: "tip",
  important: "important", question: "important", help: "important", faq: "important",
  warning: "warning", attention: "warning",
  caution: "caution", danger: "caution", error: "caution", bug: "caution", failure: "caution", fail: "caution",
};

const CALLOUT_RE = /^>[ \t]*\[!(\w+)\][+-]?[ \t]*(.*)$/;
const WIKI_RE = /\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g;

/* ---------------- selection helpers ---------------- */

function touchesSelection(state, from, to) {
  for (const r of state.selection.ranges) {
    if (r.from <= to && r.to >= from) return true;
  }
  return false;
}

function lineTouchesSelection(state, line) {
  return touchesSelection(state, line.from, line.to);
}

/* ---------------- widgets ---------------- */

class BulletWidget extends WidgetType {
  eq() { return true; }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-live-bullet";
    s.setAttribute("aria-hidden", "true");
    s.textContent = "•";
    return s;
  }
}

class HrWidget extends WidgetType {
  eq() { return true; }
  toDOM() {
    const s = document.createElement("span");
    s.className = "cm-live-hr";
    s.setAttribute("aria-hidden", "true");
    s.textContent = "✶ ✶ ✶";
    return s;
  }
}

class CheckboxWidget extends WidgetType {
  constructor(checked, markerFrom, markerTo) {
    super();
    this.checked = checked;
    this.markerFrom = markerFrom;
    this.markerTo = markerTo;
  }
  eq(other) {
    return other.checked === this.checked && other.markerFrom === this.markerFrom && other.markerTo === this.markerTo;
  }
  toDOM(view) {
    const wrap = document.createElement("span");
    wrap.className = "cm-live-check-wrap";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-live-check";
    input.checked = this.checked;
    input.setAttribute("aria-label", this.checked ? "Mark task incomplete" : "Mark task complete");
    input.addEventListener("mousedown", (e) => e.preventDefault());
    input.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const cur = view.state.sliceDoc(this.markerFrom, this.markerTo);
      if (!/^\[[ xX]\]$/.test(cur)) return;
      const next = cur === "[ ]" ? "[x]" : "[ ]";
      view.dispatch({
        changes: { from: this.markerFrom, to: this.markerTo, insert: next },
        userEvent: "input.toggle",
      });
    });
    wrap.appendChild(input);
    return wrap;
  }
  ignoreEvent(e) {
    return e.type === "mousedown" || e.type === "click";
  }
}

class CalloutTitleWidget extends WidgetType {
  constructor(kind, title) {
    super();
    this.kind = kind;
    this.title = title;
  }
  eq(other) {
    return other.kind === this.kind && other.title === this.title;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-live-callout-title";
    span.dataset.callout = this.kind;
    span.textContent = this.title;
    return span;
  }
}

class ImageChipWidget extends WidgetType {
  constructor(alt, url) {
    super();
    this.alt = alt;
    this.url = url;
  }
  eq(other) {
    return other.alt === this.alt && other.url === this.url;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-live-img-chip";
    span.title = this.url;
    const label = this.alt || this.url.split("/").pop() || "image";
    span.textContent = `🖼 ${label}`;
    return span;
  }
}

const hide = Decoration.replace({});
const bulletDeco = Decoration.replace({ widget: new BulletWidget() });
const hrDeco = Decoration.replace({ widget: new HrWidget() });

/* ---------------- decoration builder ---------------- */

export function buildLiveDecorations(view) {
  const { state } = view;
  const doc = state.doc;
  const tree = syntaxTree(state);
  const raw = []; // { from, to, deco }
  const codeRanges = []; // skip wiki-link scanning inside code
  const calloutFirstLines = new Set(); // line numbers whose leading `> [!KIND]` was already replaced

  const push = (from, to, deco) => raw.push({ from, to, deco });

  for (const { from: vFrom, to: vTo } of view.visibleRanges) {
    tree.iterate({
      from: vFrom,
      to: vTo,
      enter(ref) {
        const { name, from, to, node } = ref;

        /* ---- Headings ---- */
        const hMatch = /^(?:ATX|Setext)Heading([1-6])$/.exec(name);
        if (hMatch) {
          const level = hMatch[1];
          const line = doc.lineAt(from);
          push(line.from, line.from, Decoration.line({ class: `cm-live-h cm-live-h${level}` }));
          if (name.startsWith("ATX") && !lineTouchesSelection(state, line)) {
            for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
              if (ch.name === "HeaderMark") {
                let end = ch.to;
                // Eat trailing spaces after the opening `#` marks.
                if (ch.from <= line.from + 3) {
                  while (end < line.to && doc.sliceString(end, end + 1) === " ") end++;
                }
                push(ch.from, end, hide);
              }
            }
          }
          return;
        }

        /* ---- Fenced code blocks ---- */
        if (name === "FencedCode") {
          codeRanges.push([from, to]);
          const startLine = doc.lineAt(from).number;
          const endLine = doc.lineAt(to).number;
          for (let ln = startLine; ln <= endLine; ln++) {
            const line = doc.line(ln);
            const cls = [
              "cm-live-codeblock",
              ln === startLine ? "cm-live-codeblock-first" : "",
              ln === endLine ? "cm-live-codeblock-last" : "",
            ]
              .filter(Boolean)
              .join(" ");
            push(line.from, line.from, Decoration.line({ class: cls }));
            if ((ln === startLine || ln === endLine) && !lineTouchesSelection(state, line)) {
              push(line.from, line.from, Decoration.line({ class: "cm-live-fence" }));
            }
          }
          return false; // don't apply inline markdown decorations inside code
        }

        /* ---- Inline code ---- */
        if (name === "InlineCode") {
          codeRanges.push([from, to]);
          push(from, to, Decoration.mark({ class: "cm-live-code" }));
          if (!touchesSelection(state, from, to)) {
            for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
              if (ch.name === "CodeMark") push(ch.from, ch.to, hide);
            }
          }
          return false;
        }

        /* ---- Emphasis / Strong / Strikethrough ---- */
        if (name === "StrongEmphasis" || name === "Emphasis" || name === "Strikethrough") {
          const cls = name === "StrongEmphasis" ? "cm-live-strong" : name === "Emphasis" ? "cm-live-em" : "cm-live-strike";
          const markName = name === "Strikethrough" ? "StrikethroughMark" : "EmphasisMark";
          push(from, to, Decoration.mark({ class: cls }));
          if (!touchesSelection(state, from, to)) {
            for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
              if (ch.name === markName) push(ch.from, ch.to, hide);
            }
          }
          return;
        }

        /* ---- Links: [label](url) ---- */
        if (name === "Link") {
          let openBracket = null;
          let closeBracket = null;
          let urlNode = null;
          for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
            if (ch.name === "LinkMark") {
              const s = doc.sliceString(ch.from, ch.to);
              if (s === "[" && !openBracket) openBracket = ch;
              else if (s === "]" && !closeBracket) closeBracket = ch;
            } else if (ch.name === "URL") {
              urlNode = ch;
            }
          }
          // Skip bare `[...]` pseudo-links (callouts `[!NOTE]`, wiki links).
          if (!openBracket || !closeBracket || !urlNode) return;
          const url = doc.sliceString(urlNode.from, urlNode.to);
          if (openBracket.to < closeBracket.from) {
            push(
              openBracket.to,
              closeBracket.from,
              Decoration.mark({
                class: "cm-live-link",
                attributes: { "data-href": url, title: `${url} (⌘-click to open)` },
              })
            );
          }
          if (!touchesSelection(state, from, to)) {
            push(openBracket.from, openBracket.to, hide);
            push(closeBracket.from, to, hide);
          }
          return;
        }

        /* ---- Images: ![alt](url) ---- */
        if (name === "Image") {
          if (!touchesSelection(state, from, to)) {
            const text = doc.sliceString(from, to);
            const m = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(text);
            if (m) push(from, to, Decoration.replace({ widget: new ImageChipWidget(m[1], m[2]) }));
          }
          return false;
        }

        /* ---- Task lists & unordered list bullets ---- */
        if (name === "ListItem") {
          let listMark = null;
          let taskMarker = null;
          for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
            if (ch.name === "ListMark") listMark = ch;
            else if (ch.name === "Task") {
              for (let tc = ch.firstChild; tc; tc = tc.nextSibling) {
                if (tc.name === "TaskMarker") taskMarker = tc;
              }
            }
          }
          if (listMark && taskMarker) {
            const checked = /^\[[xX]\]$/.test(doc.sliceString(taskMarker.from, taskMarker.to));
            if (checked) {
              const line = doc.lineAt(taskMarker.from);
              if (taskMarker.to < line.to) {
                push(taskMarker.to, line.to, Decoration.mark({ class: "cm-live-task-done" }));
              }
            }
            if (!touchesSelection(state, listMark.from, taskMarker.to)) {
              push(
                listMark.from,
                taskMarker.to,
                Decoration.replace({ widget: new CheckboxWidget(checked, taskMarker.from, taskMarker.to) })
              );
            }
          } else if (listMark) {
            const markText = doc.sliceString(listMark.from, listMark.to);
            if (/^[-*+]$/.test(markText) && !touchesSelection(state, listMark.from, listMark.to)) {
              push(listMark.from, listMark.to, bulletDeco);
            }
          }
          return;
        }

        /* ---- Blockquotes & Callouts ---- */
        if (name === "Blockquote") {
          const startLine = doc.lineAt(from).number;
          const endLine = doc.lineAt(to).number;
          const firstLine = doc.line(startLine);
          const cm = CALLOUT_RE.exec(firstLine.text.trimStart());
          const kind = cm ? CALLOUT_KIND[cm[1].toLowerCase()] : null;

          for (let ln = startLine; ln <= endLine; ln++) {
            const line = doc.line(ln);
            const cls = kind
              ? [
                  "cm-live-callout",
                  `cm-live-callout-${kind}`,
                  ln === startLine ? "cm-live-callout-first" : "",
                  ln === endLine ? "cm-live-callout-last" : "",
                ]
                  .filter(Boolean)
                  .join(" ")
              : "cm-live-quote";
            push(line.from, line.from, Decoration.line({ class: cls }));
          }

          if (kind && !lineTouchesSelection(state, firstLine)) {
            calloutFirstLines.add(startLine);
            const title = cm[2].trim() || cm[1][0].toUpperCase() + cm[1].slice(1).toLowerCase();
            push(firstLine.from, firstLine.to, Decoration.replace({ widget: new CalloutTitleWidget(kind, title) }));
          }
          return;
        }

        if (name === "QuoteMark") {
          const line = doc.lineAt(from);
          if (calloutFirstLines.has(line.number)) return;
          if (!lineTouchesSelection(state, line)) {
            let end = to;
            if (end < line.to && doc.sliceString(end, end + 1) === " ") end++;
            push(from, end, hide);
          }
          return;
        }

        /* ---- Horizontal rules ---- */
        if (name === "HorizontalRule") {
          const line = doc.lineAt(from);
          if (doc.lineAt(to).number === line.number && !lineTouchesSelection(state, line)) {
            push(from, to, hrDeco);
          }
          return;
        }
      },
    });

    /* ---- [[wiki links]] (outside code blocks / inline code) ---- */
    const text = doc.sliceString(vFrom, vTo);
    WIKI_RE.lastIndex = 0;
    for (let m; (m = WIKI_RE.exec(text)); ) {
      const from = vFrom + m.index;
      const to = from + m[0].length;
      if (codeRanges.some(([cf, ct]) => from < ct && to > cf)) continue;
      const hasAlias = m[2] !== undefined;
      const labelFrom = hasAlias ? from + 2 + m[1].length + 1 : from + 2;
      const labelTo = to - 2;
      push(labelFrom, labelTo, Decoration.mark({ class: "cm-live-wikilink", attributes: { title: m[1].trim() } }));
      if (!touchesSelection(state, from, to)) {
        push(from, labelFrom, hide);
        push(labelTo, to, hide);
      }
    }
  }

  // Sort by (from, startSide, to) so RangeSetBuilder never rejects out-of-order ranges.
  raw.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);

  // Deduplicate identical line decorations and skip any overlapping replace ranges.
  const builder = new RangeSetBuilder();
  let lastReplaceEnd = -1;
  let lastLineKey = "";
  for (const { from, to, deco } of raw) {
    const isLine = from === to && deco.startSide < 0;
    if (isLine) {
      const key = `${from}:${deco.spec?.class || ""}`;
      if (key === lastLineKey) continue;
      lastLineKey = key;
      builder.add(from, to, deco);
      continue;
    }
    const isReplace = deco.spec?.widget !== undefined || deco === hide;
    if (isReplace) {
      if (from < lastReplaceEnd) continue;
      lastReplaceEnd = to;
    }
    builder.add(from, to, deco);
  }
  return builder.finish();
}

/* Cmd/Ctrl-click opens external links from inside Live Preview without leaving
   Edit mode. Plain click places the caret as expected. */
const linkClickHandler = EditorView.domEventHandlers({
  mousedown(e) {
    if (!(e.metaKey || e.ctrlKey)) return false;
    const link = e.target instanceof Element ? e.target.closest(".cm-live-link") : null;
    const href = link?.getAttribute("data-href");
    if (!href || !/^https?:\/\//i.test(href)) return false;
    e.preventDefault();
    window.open(href, "_blank", "noopener,noreferrer");
    return true;
  },
});

const livePlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = buildLiveDecorations(view);
    }
    update(update) {
      if (update.docChanged || update.selectionSet || update.viewportChanged) {
        this.decorations = buildLiveDecorations(update.view);
      }
    }
  },
  { decorations: (v) => v.decorations }
);

export const livePreview = [livePlugin, linkClickHandler];
