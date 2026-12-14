// Only the retained, non-shipping desktop regression fixtures use the old import layout.
import { existsSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import web from "../frontend/vitest.config";

const legacy = resolve(__dirname, "src");
const frontend = resolve(__dirname, "../frontend/src");
const backend = resolve(__dirname, "../backend/src");

export default {
  ...web,
  resolve: {
    dedupe: ["vue", "pinia", "highlight.js", "vuetify", "vue-router", "@vue/test-utils", "vitest", "marked", "katex", "dompurify"],
  },
  plugins: [
    ...web.plugins,
    {
      name: "legacy-renderer-fixtures",
      enforce: "pre",
      resolveId(id: string, importer?: string) {
        if (!importer) return;
        if (resolve(importer).startsWith(frontend + sep)) {
          if (id.startsWith("@/")) return this.resolve(resolve(frontend, "renderer", id.slice(2)), importer);
          if (id.startsWith("@shared/")) return this.resolve(resolve(frontend, "shared", id.slice(8)), importer);
          return;
        }
        if (!resolve(importer).startsWith(legacy + sep)) return;
        const path = id.startsWith("@/") ? resolve(legacy, "renderer", id.slice(2))
          : id.startsWith("@shared/") ? resolve(legacy, "shared", id.slice(8))
          : id.startsWith(".") ? resolve(dirname(importer), id) : null;
        if (!path?.startsWith(legacy + sep)) return;
        const suffix = path.slice(legacy.length);
        if (suffix.replaceAll("\\", "/") === "/main/message-update-coalescer") {
          return resolve(backend, "agent/message-update-coalescer.ts").replaceAll("\\", "/");
        }
        for (const root of [legacy, frontend, backend]) {
          const candidate = (root + suffix).replace(/\.js$/, ".ts");
          for (const file of [candidate, candidate + ".ts"]) {
            if (existsSync(file)) return file.replaceAll("\\", "/");
          }
        }
      },
    },
  ],
  test: { environment: "happy-dom", include: ["../pix/src/renderer/**/*.test.ts"] },
};
