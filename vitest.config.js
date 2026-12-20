import { defineConfig } from "vitest/config";

// Kept apart from vite.config.js so tests don't load the PWA plugin. Default
// environment is plain Node (WebCrypto, CompressionStream, atob/btoa built in);
// DOM-dependent tests (markdown.test.js) opt into jsdom via a file pragma.
export default defineConfig({
  test: { include: ["test/**/*.test.js"], environment: "node" },
});
