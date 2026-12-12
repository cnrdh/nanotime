import { cpSync, existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import tailwindcss from "@tailwindcss/vite";

const appDir = fileURLToPath(new URL(".", import.meta.url));
const iconsSrcDir = resolve(appDir, "_qui/assets/icons");

function quietUiIconsPlugin() {
  let outDir = resolve(appDir, "dist");

  return {
    name: "quietui-icons",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use("/assets/icons", (req, res, next) => {
        const reqPath = (req.url || "/").split("?")[0].replace(/^\/+/, "");
        const filePath = resolve(iconsSrcDir, reqPath);
        if (
          !filePath.startsWith(iconsSrcDir + "/") ||
          !existsSync(filePath) ||
          !statSync(filePath).isFile()
        ) {
          return next();
        }
        const ext = extname(filePath).toLowerCase();
        if (ext === ".svg") {
          res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
        }
        res.end(readFileSync(filePath));
      });
    },
    writeBundle() {
      if (existsSync(iconsSrcDir)) {
        cpSync(iconsSrcDir, join(outDir, "assets", "icons"), {
          recursive: true,
        });
      }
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
    quietUiIconsPlugin(),
  ],
});
