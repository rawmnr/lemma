import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => ({
  plugins: [react()],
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
