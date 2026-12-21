import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

/**
 * Injects `<link rel="preload" as="font" type="font/woff2" crossorigin>` for
 * emitted Geist woff2 assets so fonts download in parallel with CSS instead of
 * waiting for CSS parsing (HTML -> CSS -> woff2 chain).
 */
function preloadFontsPlugin() {
  return {
    name: "preload-fonts",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        const bundle = ctx?.bundle;
        if (!bundle) return html;
        const fontLinks = Object.keys(bundle)
          .filter((file) => /^assets\/GeistVariable.*\.woff2$/i.test(file))
          .sort()
          .map(
            (file) =>
              `  <link rel="preload" as="font" type="font/woff2" href="/${file}" crossorigin />`,
          )
          .join("\n");
        if (!fontLinks) return html;
        return html.replace(
          /<link rel="stylesheet"/,
          `${fontLinks}\n  <link rel="stylesheet"`,
        );
      },
    },
  };
}

const apiProxyTarget = process.env.VITE_API_PROXY || "http://localhost:8000";
const isLocalApiProxy = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(
  apiProxyTarget,
);

export default defineConfig({
  esbuild: {
    target: "es2022",
  },
  build: {
    target: "es2022",
  },
  resolve: {
    alias: {
      "t0/server": new URL("../server", import.meta.url).pathname,
    },
  },
  server: {
    proxy: {
      "/api": {
        target: apiProxyTarget,
        // Preserve Host: localhost:5173 for local API so OAuth redirect_uri
        // and same-origin CSRF checks match the browser origin.
        changeOrigin: !isLocalApiProxy,
        ws: true,
      },
    },
  },
  plugins: [
    tailwindcss({}),
    preloadFontsPlugin(),
  ],
});
