import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "sirdeny",
    entrypoint,
    compatibilityDate: "2026-12-31",
    workersDev: true,
    assets: {
      notFoundHandling: "404-page",
      runWorkerFirst: ["/api/*", "/admin*"]
    },
    observability: {
      enabled: true,
      traces: {
        enabled: true
      }
    },
    env: {
      ASSETS: bindings.assets(),
      DB: bindings.d1({ id: "4019e6a3-c66c-49a2-9139-f741b520d188", name: "doplk-chat" }),
      TURNSTILE_SITE_KEY: bindings.secret(),
      TURNSTILE_SECRET: bindings.secret(),
      ADMIN_EMAIL: bindings.secret(),
      ACCESS_TEAM_DOMAIN: bindings.secret(),
      ACCESS_AUD: bindings.secret()
    }
  }
});