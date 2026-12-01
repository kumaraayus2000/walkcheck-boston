import { defineConfig } from "vite";
// maplibre-gl alone is ~800 kB minified (225 kB gzipped); one chunk is fine for a single-page app.
export default defineConfig({ build: { chunkSizeWarningLimit: 1000 } });
