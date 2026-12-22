import { defineConfig } from "@antelopejs/interface-core/config";

import { type Backend, openBackend } from "../backend";

let backend: Backend | undefined;

export default defineConfig({
  name: "file-storage-gcs-test",
  cacheFolder: ".antelope/cache",
  modules: {
    local: { source: { type: "local", path: "." } },
  },
  test: {
    folder: "dist/test/conformance",
    setup: async () => {
      backend = await openBackend();
      return { modules: { local: { config: backend.config } } };
    },
    cleanup: async () => {
      await backend?.close();
    },
  },
});
