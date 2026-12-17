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
          .filter((file) => /^assets\/Geist.*\.woff2$/i.test(file))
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

/**
 * Inlines the trimmed main stylesheet (`assets/index-*.css`, ~10 KB gzip) into
 * `index.html` so there are zero render-blocking CSS requests on cold loads.
 * Print CSS stays external (`media="print"`, non-render-blocking).
 */
function inlineMainCssPlugin() {
  return {
    name: "inline-main-css",
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        const bundle = ctx?.bundle;
        if (!bundle) return html;
        let out = html;
        for (const [fileName, chunk] of Object.entries(bundle)) {
          if (
            chunk.type !== "asset" ||
            !/^assets\/index-[^/]+\.css$/i.test(fileName)
          ) {
            continue;
          }
          const hrefRe = new RegExp(
            `<link\\s+rel="stylesheet"[^>]*href="/${
              fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
            }"[^>]*>`,
            "i",
          );
          if (!hrefRe.test(out)) continue;
          const css = typeof chunk.source === "string"
            ? chunk.source
            : Buffer.from(chunk.source).toString("utf8");
          const safeCss = css.replace(/<\/style/gi, "<\\/style");
          out = out.replace(hrefRe, `<style>${safeCss}</style>`);
          delete bundle[fileName];
        }
        return out;
      },
    },
  };
}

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
        target: process.env.VITE_API_PROXY || "http://localhost:8000",
        changeOrigin: true,
      },
    },
  },
  plugins: [
    tailwindcss({}),
    preloadFontsPlugin(),
    inlineMainCssPlugin(),
  ],
});
