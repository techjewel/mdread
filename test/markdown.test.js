// @vitest-environment jsdom
import { describe, it, expect, beforeAll } from "vitest";

/* markdown.js imports dom.js, which caches #reading and #tocList at module
   evaluation time. Set up the minimal DOM skeleton before importing it. */
let renderMarkdown;
let patchMarkdown;
let reading;
let tocList;

beforeAll(async () => {
  document.body.innerHTML = `<div id="app">
    <div id="reading"></div>
    <div id="tocList"></div>
  </div>`;
  reading = document.getElementById("reading");
  tocList = document.getElementById("tocList");
  const mod = await import("../src/modules/markdown.js");
  renderMarkdown = mod.renderMarkdown;
  patchMarkdown = mod.patchMarkdown;
});

describe("markdown sanitization (XSS)", () => {
  it("strips scripts, inline event handlers, iframes, and javascript: URLs", () => {
    const hostile = [
      `# Safe title`,
      `<script>window.__xss = 1</script>`,
      `<img src="x" onerror="window.__xss = 2">`,
      `<a href="javascript:alert(1)">click</a>`,
      `<iframe src="https://evil.example"></iframe>`,
      `<svg onload="window.__xss = 3"><circle r="10"/></svg>`,
    ].join("\n\n");

    renderMarkdown(hostile);

    expect(reading.querySelector("script")).toBeNull();
    expect(reading.querySelector("iframe")).toBeNull();
    for (const el of reading.querySelectorAll("*")) {
      for (const attr of [...el.attributes]) {
        expect(attr.name.toLowerCase()).not.toMatch(/^on/);
        if (attr.name === "href") expect(attr.value.toLowerCase()).not.toMatch(/^javascript:/);
      }
    }
    expect(window.__xss).toBeUndefined();
  });
});

describe("markdown rendering features", () => {
  it("renders GitHub alerts and Obsidian callouts with custom titles", () => {
    renderMarkdown([
      `> [!NOTE]\n> A GitHub note.`,
      `> [!tip] Pro tip\n> An Obsidian callout.`,
      `> Plain blockquote`,
    ].join("\n\n"));

    const callouts = [...reading.querySelectorAll("blockquote.callout")];
    expect(callouts).toHaveLength(2);
    expect(callouts[0].dataset.callout).toBe("note");
    expect(callouts[0].querySelector(".callout__title").textContent).toBe("Note");
    expect(callouts[1].dataset.callout).toBe("tip");
    expect(callouts[1].querySelector(".callout__title").textContent).toBe("Pro tip");

    const plain = reading.querySelector("blockquote:not(.callout)");
    expect(plain.textContent.trim()).toBe("Plain blockquote");
  });

  it("wraps tables in .table-wrap, deduplicates heading IDs, and builds TOC", () => {
    renderMarkdown([
      `# Intro`,
      `## Setup`,
      `## Setup`,
      `| A | B |\n| - | - |\n| 1 | 2 |`,
    ].join("\n\n"));

    expect(reading.querySelectorAll(".table-wrap > table")).toHaveLength(1);

    const headings = [...reading.querySelectorAll("h1, h2")];
    expect(headings.map((h) => h.id)).toEqual(["intro", "setup", "setup-2"]);
    expect(headings[0].querySelector("a.anchor").getAttribute("href")).toBe("#intro");

    const tocLinks = [...tocList.querySelectorAll("a")];
    expect(tocLinks.map((a) => [a.dataset.id, a.textContent])).toEqual([
      ["intro", "Intro"],
      ["setup", "Setup"],
      ["setup-2", "Setup"],
    ]);
  });

  it("gives Bangla headings ids that percent-encoded links resolve to", () => {
    renderMarkdown([`[যান](#ভূমিকা)`, `## ভূমিকা`, `## ইনস্টলেশন`].join("\n\n"));

    const headings = [...reading.querySelectorAll("h2")];
    expect(headings.map((h) => h.id)).toEqual(["ভূমিকা", "ইনস্টলেশন"]);

    // marked percent-encodes the href; the browser decodes it to find the id.
    const href = reading.querySelector("p a").getAttribute("href");
    expect(decodeURIComponent(href.slice(1))).toBe(headings[0].id);
  });

  it("marks external links noopener and defers local image srcs", () => {
    renderMarkdown(`See [docs](https://example.org/guide) and ![pic](./diagram.png)`);

    const link = reading.querySelector("a");
    expect(link.target).toBe("_blank");
    expect(link.rel).toBe("noopener noreferrer");

    const img = reading.querySelector("img");
    expect(img.getAttribute("src")).toBeNull();
    expect(img.dataset.src).toBe("./diagram.png");
  });
});

describe("patchMarkdown incremental patching", () => {
  it("preserves unchanged DOM nodes and mutates only the edited paragraph in place", () => {
    renderMarkdown(`# Heading\n\nFirst paragraph.\n\nSecond paragraph.\n\n\`\`\`js\nconst x = 1;\n\`\`\``);

    const [h1, p1, p2, pre] = [...reading.children];
    const tocBefore = tocList.firstChild;

    patchMarkdown(`# Heading\n\nFirst paragraph.\n\nSecond paragraph edited!\n\n\`\`\`js\nconst x = 1;\n\`\`\``);

    // Unchanged heading, first paragraph, code block, and TOC stay identical DOM instances.
    expect(reading.children[0]).toBe(h1);
    expect(reading.children[1]).toBe(p1);
    expect(reading.children[2]).toBe(p2); // morphed in place, not replaced
    expect(reading.children[2].textContent).toBe("Second paragraph edited!");
    expect(reading.children[3]).toBe(pre);
    expect(tocList.firstChild).toBe(tocBefore);

    // Changing a heading rebuilds the TOC with the new id.
    patchMarkdown(`# Renamed\n\nFirst paragraph.\n\nSecond paragraph edited!\n\n\`\`\`js\nconst x = 1;\n\`\`\``);
    expect(reading.children[0].id).toBe("renamed");
    expect(tocList.querySelector("a").dataset.id).toBe("renamed");
  });
});
