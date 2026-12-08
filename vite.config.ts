import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  build: {
    target: "es2022",
    rollupOptions: {
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          const file = id.replaceAll("\\", "/");
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(file)) return "react-runtime";
          if (file.includes("/node_modules/@tauri-apps/")) return "tauri-api";
        },
      },
    },
  },
  clearScreen: false,
});
