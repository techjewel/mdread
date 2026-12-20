// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { EditorState, EditorSelection, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { markdownLanguage } from "@codemirror/lang-markdown";
import { livePreview } from "../src/modules/cm-live.js";
import { toggleWrap, toggleHeading, toggleQuote, toggleTask, linkSel, isWrapped } from "../src/modules/cm-toolbar.js";
import { mountEditor } from "../src/modules/cm.js";

function makeView(doc, anchor = doc.length, head = anchor) {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const state = EditorState.create({
    doc,
    selection: EditorSelection.single(anchor, head),
    extensions: [markdownLanguage, livePreview],
  });
  const view = new EditorView({ state, parent });
  return { view, parent, destroy: () => { view.destroy(); parent.remove(); } };
}

describe("cm-toolbar formatting commands", () => {
  it("toggles inline wrapping cleanly in both directions", () => {
    const { view, destroy } = makeView("hello world", 6, 11);
    let lastEvent = null;
    const origDispatch = view.dispatch.bind(view);
    view.dispatch = (...args) => {
      origDispatch(...args);
      const tr = args[0];
      if (tr?.annotation) lastEvent = tr.annotation(Transaction.userEvent);
    };

    toggleWrap("**")(view);
    expect(view.state.doc.toString()).toBe("hello **world**");
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe("world");
    expect(isWrapped(view.state, "**")).toBe(true);
    expect(lastEvent).toBe("input.format");

    // Calling again unwraps when markers are outside the selection.
    toggleWrap("**")(view);
    expect(view.state.doc.toString()).toBe("hello world");
    expect(isWrapped(view.state, "**")).toBe(false);

    // Selecting including the markers also unwraps cleanly.
    toggleWrap("~~")(view);
    view.dispatch({ selection: EditorSelection.single(6, 15) });
    toggleWrap("~~")(view);
    expect(view.state.doc.toString()).toBe("hello world");
    destroy();
  });

  it("toggles headings, blockquotes, tasks, and links without mangling surrounding text", () => {
    const { view, destroy } = makeView("alpha\nbeta", 0, 5);

    toggleHeading(2)(view);
    expect(view.state.doc.toString()).toBe("## alpha\nbeta");
    toggleHeading(3)(view);
    expect(view.state.doc.toString()).toBe("### alpha\nbeta");
    toggleHeading(3)(view);
    expect(view.state.doc.toString()).toBe("alpha\nbeta");

    // Quote & unquote across multiple lines.
    view.dispatch({ selection: EditorSelection.single(0, 10) });
    toggleQuote(view);
    expect(view.state.doc.toString()).toBe("> alpha\n> beta");
    toggleQuote(view);
    expect(view.state.doc.toString()).toBe("alpha\nbeta");

    // Task toggle.
    view.dispatch({ selection: EditorSelection.single(0, 5) });
    toggleTask(view);
    expect(view.state.doc.toString()).toBe("- [ ] alpha\nbeta");
    toggleTask(view);
    expect(view.state.doc.toString()).toBe("alpha\nbeta");

    // Link insertion selects "url".
    view.dispatch({ selection: EditorSelection.single(0, 5) });
    linkSel(view);
    expect(view.state.doc.toString()).toBe("[alpha](url)\nbeta");
    const r = view.state.selection.main;
    expect(view.state.sliceDoc(r.from, r.to)).toBe("url");
    destroy();
  });
});

describe("cm-live Obsidian-style Live Preview", () => {
  it("hides heading and inline markers off-cursor and reveals them when touched", () => {
    const doc = "# Title\n\nSome **bold** and [docs](https://example.com) and [[Notes|My Notes]].\n\nTail";
    // Caret sits on the last line ("Tail").
    const { view, destroy } = makeView(doc, doc.length);

    expect(view.dom.querySelector(".cm-live-h1")).not.toBeNull();
    expect(view.dom.querySelector(".cm-live-h1").textContent).toBe("Title"); // `# ` hidden
    expect(view.dom.querySelector(".cm-live-strong").textContent).toBe("bold"); // `**` hidden
    expect(view.dom.querySelector(".cm-live-link").textContent).toBe("docs"); // `[` and `](url)` hidden
    expect(view.dom.querySelector(".cm-live-wikilink").textContent).toBe("My Notes"); // `[[Notes|` and `]]` hidden

    // Move caret onto the heading line -> `# ` reveals.
    view.dispatch({ selection: EditorSelection.cursor(3) });
    expect(view.dom.querySelector(".cm-live-h1").textContent).toBe("# Title");

    // Move caret inside `**bold**` -> `**` reveals.
    const boldPos = doc.indexOf("bold") + 1;
    view.dispatch({ selection: EditorSelection.cursor(boldPos) });
    expect(view.dom.querySelector(".cm-live-strong").textContent).toBe("**bold**");
    destroy();
  });

  it("renders interactive task checkboxes that toggle the underlying markdown", () => {
    const doc = "- [ ] Buy milk\n\nTail";
    const { view, destroy } = makeView(doc, doc.length);

    const box = view.dom.querySelector("input.cm-live-check");
    expect(box).not.toBeNull();
    expect(box.checked).toBe(false);

    box.click();
    expect(view.state.doc.toString()).toBe("- [x] Buy milk\n\nTail");
    expect(view.dom.querySelector("input.cm-live-check").checked).toBe(true);
    expect(view.dom.querySelector(".cm-live-task-done")).not.toBeNull();

    view.dom.querySelector("input.cm-live-check").click();
    expect(view.state.doc.toString()).toBe("- [ ] Buy milk\n\nTail");
    destroy();
  });

  it("renders callouts and ignores wiki links inside fenced code blocks", () => {
    const doc = "> [!NOTE] Heads up\n> Body\n\n```md\n[[NotALink]]\n```\n\nTail";
    const { view, destroy } = makeView(doc, doc.length);

    expect(view.dom.querySelector(".cm-live-callout-note")).not.toBeNull();
    expect(view.dom.querySelector(".cm-live-callout-title")?.textContent).toBe("Heads up");
    expect(view.dom.querySelector(".cm-live-codeblock")).not.toBeNull();
    expect(view.dom.querySelector(".cm-live-wikilink")).toBeNull();
    destroy();
  });

  it("switches cleanly between Live Preview and Source without altering document text", () => {
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const original = "# Heading\n\n**bold** text\n\nEnd";
    const ed = mountEditor(parent, original, { onEdit: () => {}, onImages: () => {}, live: true });

    expect(ed.getText()).toBe(original);
    expect(parent.querySelector(".cm-live-h1")).not.toBeNull();

    ed.setLive(false);
    expect(parent.querySelector(".cm-live-h1")).toBeNull();
    expect(ed.getText()).toBe(original);

    ed.setLive(true);
    expect(parent.querySelector(".cm-live-h1")).not.toBeNull();
    expect(ed.getText()).toBe(original);

    parent.remove();
  });
});
