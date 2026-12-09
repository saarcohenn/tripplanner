import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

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
  plugins: [react()],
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
