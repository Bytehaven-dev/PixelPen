import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import pkg from "./package.json" with { type: "json" };

export default defineConfig({
  plugins: [react(), {
    name: "pixelpen-frontend-notices",
    apply: "build",
    generateBundle(_, bundle) {
      const chunks = Object.values(bundle).filter(chunk => chunk.type === "chunk");
      for (const credit of [
        "Meta Platforms, Inc. and affiliates.", "Lucide Icons and Contributors", "Cole Bemis",
        "Tauri Apps Contributors", "The Tauri Programme in the Commons Conservancy",
        "Microsoft Corporation.", "Arjun Barrett", "three.js authors",
      ]) {
        if (!chunks.some(chunk => chunk.code.includes(credit))) {
          this.error(`Missing bundled third-party notice for ${credit}`);
        }
      }
    },
  }],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  build: {
    target: "es2022",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react-runtime",
              test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
            },
            {
              name: "icons",
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/,
            },
            {
              name: "drawing",
              test: /[\\/]src[\\/]core[\\/](drawing|selection)[\\/]/,
            },
            {
              name: "animation",
              test: /[\\/]src[\\/]core[\\/](layers|timeline)[\\/]/,
            },
            {
              name: "bridge",
              test: /[\\/]src[\\/]core[\\/]bridge\.ts$/,
            },
            {
              name: "tauri-api",
              test: /[\\/]node_modules[\\/]@tauri-apps[\\/]/,
            },
          ],
        },
      },
    },
  },
  clearScreen: false,
});
