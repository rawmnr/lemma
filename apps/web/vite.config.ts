import { readFileSync } from "node:fs";
import { defineConfig, loadEnv, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

function offlineReader(): Plugin {
  return {
    name: "lemma-offline-reader",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const seen = new Set<string>();
        const assets = new Set<string>();
        const visit = (fileName: string) => {
          if (seen.has(fileName)) return;
          const chunk = bundle[fileName];
          if (!chunk || chunk.type !== "chunk") return;
          seen.add(fileName);
          assets.add(`/${fileName}`);
          for (const dependency of chunk.imports) visit(dependency);
          for (const asset of chunk.viteMetadata?.importedCss ?? [])
            assets.add(`/${asset}`);
          for (const asset of chunk.viteMetadata?.importedAssets ?? [])
            assets.add(`/${asset}`);
        };

        const chunks = Object.values(bundle).filter(
          (output) => output.type === "chunk",
        );
        for (const chunk of chunks) {
          if (chunk.isEntry) visit(chunk.fileName);
        }
        const html2canvasChunks = chunks.filter((chunk) =>
          chunk.moduleIds.some((id) => /\/html2canvas\//.test(id)),
        );
        for (const heavy of [/\/pages\/AdminPanel\.tsx$/, /\/html2canvas\//]) {
          const matches = chunks.filter((chunk) =>
            chunk.moduleIds.some((id) => heavy.test(id)),
          );
          if (
            !matches.length ||
            matches.some((chunk) => seen.has(chunk.fileName))
          )
            this.error(`${heavy} must be emitted outside the entry graph`);
        }
        for (const chunk of html2canvasChunks) visit(chunk.fileName);
        const reader = chunks.find((chunk) =>
          chunk.moduleIds.some((id) => /\/pages\/DocumentPage\.tsx$/.test(id)),
        );
        if (!reader || !seen.has(reader.fileName))
          this.error(
            "DocumentPage must be part of the offline shell entry graph",
          );

        // Put the hashes in the worker itself so new assets trigger installation.
        const worker = readFileSync(
          new URL("./public/lemma-sw.js", import.meta.url),
          "utf8",
        );
        this.emitFile({
          type: "asset",
          fileName: "lemma-sw.js",
          source: worker.replace(
            "/* build:reader-assets */ []",
            JSON.stringify([...assets].sort()),
          ),
        });
      },
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), offlineReader()],
  server: {
    proxy: {
      "/api": {
        target:
          loadEnv(mode, ".", "VITE_")["VITE_API_ORIGIN"] ||
          "http://localhost:3000",
        changeOrigin: true,
      },
    },
  },
}));
