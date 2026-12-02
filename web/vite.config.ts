import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // Same origin in development, so auth cookies never cross a CORS boundary.
    // ws: the live socket at /api/live goes through the same proxy.
    proxy: { "/api": { target: "http://localhost:4000", ws: true } },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["src/test-setup.ts"],
  },
});
