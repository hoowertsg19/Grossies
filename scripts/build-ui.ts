import { build } from "esbuild";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL("..", import.meta.url));
const rootDir = resolve(here);
const entry = resolve(rootDir, "src", "ui", "main.tsx");
const outfile = resolve(rootDir, "public", "app.js");

async function main(): Promise<void> {
  const result = await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    minify: true,
    sourcemap: false,
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"'
    },
    logLevel: "warning",
    metafile: true
  });

  if (result.errors.length > 0) {
    throw new Error(`esbuild falló con ${result.errors.length} error(es)`);
  }

  const info = await stat(outfile);
  console.log(`Built public/app.js (${(info.size / 1024).toFixed(1)} KB)`);
}

await main();
