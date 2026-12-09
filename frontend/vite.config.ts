import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin, type ResolvedConfig, type Rollup } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Writes this release's file list into the built sw.js (see public/sw.js): every file under
 * /assets, which the worker keeps while deleting earlier releases' files, and the ones the app
 * can't open offline without, which it downloads before taking over: the entry chunk and
 * everything it imports, and the same for each page in OFFLINE_PAGES (pages.ts), followed through
 * the bundle graph rather than by name. The list changes with every release, so sw.js does too and
 * phones install each one. A build whose sw.js has no slot for the list, or that can't find an
 * offline page's chunk, fails rather than ship a worker that keeps nothing.
 */
function offlineFiles(): Plugin {
  const SLOT = "/* offline-files */ null";
  let config: ResolvedConfig;
  let list: { assets: string[]; shell: string[] } | undefined;
  return {
    name: "tripplanner-offline-files",
    apply: "build",
    configResolved(c) { config = c; },
    buildStart() {
      const sw = path.join(config.publicDir, "sw.js");
      if (!fs.existsSync(sw) || !fs.readFileSync(sw, "utf8").includes(SLOT)) this.error(`${sw} has no ${SLOT} for the file list`);
    },
    async generateBundle(_options, bundle) {
      const url = (file: string) => config.base + file;
      const chunks = Object.values(bundle).filter((f): f is Rollup.OutputChunk => f.type === "chunk");
      const entries = chunks.filter((c) => c.isEntry);
      if (entries.length !== 1) this.error(`expected one entry chunk, found ${entries.length}`);

      // Which pages must work offline, and the module behind each: read from pages.ts itself.
      const pagesFile = path.join(config.root, "src/pages.ts");
      const pagesSrc = fs.readFileSync(pagesFile, "utf8");
      const offline = [.../export const OFFLINE_PAGES\s*=\s*\[([^\]]*)\]/.exec(pagesSrc)?.[1].matchAll(/["']([^"']+)["']/g) ?? []].map((m) => m[1]);
      const pageModule = new Map(
        [...pagesSrc.matchAll(/lazyPage\(\s*\(\)\s*=>\s*import\(\s*["']([^"']+)["']\s*\)\s*,\s*["']([^"']+)["']/g)].map((m) => [m[2], m[1]]),
      );
      if (!offline.length) this.error(`no OFFLINE_PAGES found in ${pagesFile}`);

      const shell = new Set<string>();
      const walk = (chunk: Rollup.OutputChunk) => {
        if (shell.has(url(chunk.fileName))) return;
        shell.add(url(chunk.fileName));
        chunk.viteMetadata?.importedCss.forEach((f) => shell.add(url(f)));
        chunk.viteMetadata?.importedAssets.forEach((f) => shell.add(url(f)));
        for (const file of chunk.imports) walk(bundle[file] as Rollup.OutputChunk); // static imports only
      };
      walk(entries[0]);
      for (const page of offline) {
        const spec = pageModule.get(page);
        const id = spec && (await this.resolve(spec, pagesFile))?.id;
        const chunk = id && (chunks.find((c) => c.facadeModuleId === id) ?? chunks.find((c) => c.moduleIds.includes(id)));
        if (!chunk) this.error(`no chunk found for the offline page ${page} (${spec ?? "not a lazyPage in pages.ts"})`);
        walk(chunk);
      }
      const assets = Object.keys(bundle).filter((f) => f.startsWith(`${config.build.assetsDir}/`)).map(url).sort();
      list = { assets, shell: [...shell].sort() };
    },
    writeBundle(options) {
      const file = path.join(options.dir ?? path.resolve(config.root, config.build.outDir), "sw.js");
      const src = fs.readFileSync(file, "utf8");
      if (!list || src.split(SLOT).length !== 2) this.error(`${file} needs exactly one ${SLOT} for the file list`);
      fs.writeFileSync(file, src.replace(SLOT, JSON.stringify(list)));
      const names = list.shell.map((f) => path.basename(f)).join(" ");
      config.logger.info(`sw.js: ${list.assets.length} files under /assets, ${list.shell.length} precached for offline: ${names}`);
    },
  };
}

/**
 * Libraries change far less often than the app, and in files of their own they keep their
 * hashed names from one release to the next, so a phone downloads them once. (App chunks are
 * renamed by almost every release: each imports from the main bundle, whose name changes.)
 * CSS stays with whatever imports it: main.tsx imports leaflet.css, and a "leaflet" chunk
 * holding it would put all of Leaflet's JavaScript on the first screen.
 */
function vendorChunk(id: string): string | undefined {
  if (!id.includes("/node_modules/") || id.endsWith(".css")) return;
  if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return "react";
  if (/\/node_modules\/(leaflet|react-leaflet|@react-leaflet\/core)\//.test(id)) return "leaflet";
  // Google Maps and the two packages it brings with it.
  if (/\/node_modules\/(@vis\.gl\/react-google-maps|@googlemaps\/js-api-loader|fast-equals)\//.test(id)) return "gmaps";
}

export default defineConfig({
  plugins: [react(), offlineFiles()],
  // lucide-react is left to Rollup on purpose: one chunk of every icon would load with the
  // first screen, since App itself uses icons.
  build: { rollupOptions: { output: { manualChunks: vendorChunk } } },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:8090",
    },
  },
});
