// Manual Vite config — replaces @lovable.dev/vite-tanstack-config.
// Targets Vercel via Nitro's vercel preset (auto-detected from VERCEL env).
// Reproduces every plugin the Lovable wrapper hid: tanstackStart, viteReact,
// tailwindcss, tsConfigPaths, @ alias, React/TanStack dedupe, and VITE_*
// env injection. componentTagger + error-logger were dev-only Lovable
// devtools and are intentionally omitted — they do not affect production.
import path from "node:path";
import { defineConfig, loadEnv } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import tsConfigPaths from "vite-tsconfig-paths";
import { nitro } from "nitro/vite";

// Make all .env values available to server routes via process.env (matches
// Lovable's behavior so SUPABASE_SERVICE_ROLE_KEY, RESEND_API_KEY, etc. work).
// Do NOT expose secrets without VITE_ prefix to the client bundle.
const serverEnv = loadEnv(process.env.NODE_ENV || "development", process.cwd(), "");
Object.assign(process.env, serverEnv);

export default defineConfig({
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      // entities pinning — same trick the Lovable config used to keep
      // react-email / cheerio / html-react-parser on a single entities version.
      "entities/lib/decode.js": path.resolve(__dirname, "node_modules/entities/lib/decode.js"),
      "entities/lib/encode.js": path.resolve(__dirname, "node_modules/entities/lib/encode.js"),
      entities: path.resolve(__dirname, "node_modules/entities"),
    },
    dedupe: ["react", "react-dom", "@tanstack/react-router", "@tanstack/react-start"],
  },
  plugins: [
    tsConfigPaths(),
    tailwindcss(),
    tanstackRouter({ target: "react", autoCodeSplitting: true }),
    tanstackStart(),
    viteReact(),
    // Nitro builds the server. Preset is auto-selected: locally → 'node-server',
    // on Vercel CI (VERCEL=1) → 'vercel'. Force with NITRO_PRESET if needed.
    nitro(),
  ],
});
