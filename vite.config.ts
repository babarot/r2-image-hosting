import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const devPort = 5173;

export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    // The dev server runs src/worker/dev.ts, which stands in for Cloudflare Access and serves
    // the local R2 objects. Builds and deployments use the entry and values of wrangler.jsonc.
    cloudflare(
      command === "serve"
        ? {
            config: {
              main: "./src/worker/dev.ts",
              vars: {
                ACCESS_TEAM_DOMAIN: "dev.cloudflareaccess.com",
                ACCESS_AUD: "dev",
                PUBLIC_BASE_URL: `http://localhost:${devPort}/api/dev-objects`,
              },
            },
          }
        : {},
    ),
  ],
  server: { port: devPort, strictPort: true },
}));
