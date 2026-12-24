import { describe, it, expect } from "vitest";
import { slug } from "../src/modules/util.js";

describe("slug", () => {
  it("keeps letters and vowel signs of non-Latin scripts", () => {
    expect(slug("ভূমিকা")).toBe("ভূমিকা");
    expect(slug("সংস্করণ ২: নতুন")).toBe("সংস্করণ-২-নতুন");
    expect(slug("র\u200d্যাম")).toBe("র\u200d্যাম"); // the joiner is part of the word
    expect(slug("Über uns")).toBe("über-uns");
  });

  it("leaves English heading ids as they were", () => {
    expect(slug("  What's new in v2.0? — FAQ_list ¶")).toBe("whats-new-in-v20-faq_list");
    expect(slug("⚠️ Warning")).toBe("warning");
    expect(slug("👨\u200d💻 Developer guide")).toBe("developer-guide");
    expect(slug("1️⃣ Install")).toBe("1-install");
    expect(slug("???")).toBe("section");
  });
});
