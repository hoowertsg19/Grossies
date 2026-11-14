import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateAllGlbAssets } from "./validate-glb.ts";

const here = fileURLToPath(new URL("..", import.meta.url));
const rootDir = resolve(here);

async function resolveBlenderBinary(): Promise<string> {
  const candidates = [
    process.env.BLENDER_BIN,
    "D:\\Blender 5.3\\blender.exe",
    "C:\\Program Files\\Blender Foundation\\Blender 5.3\\blender.exe",
    "blender"
  ].filter((c): c is string => Boolean(c));

  for (const candidate of candidates) {
    if (!candidate.includes("\\") && !candidate.includes("/")) {
      return candidate;
    }
    try {
      await access(candidate);
      return candidate;
    } catch {
      // try next candidate
    }
  }
  throw new Error("No se encontró Blender 5.3. Define BLENDER_BIN para regenerar los assets.");
}

async function runBlenderScript(blenderBin: string, scriptPath: string): Promise<void> {
  await new Promise<void>((resolveRun, rejectRun) => {
    const proc = spawn(blenderBin, ["-b", "-P", scriptPath], {
      cwd: rootDir,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stderr = "";
    proc.stdout.on("data", chunk => process.stdout.write(chunk));
    proc.stderr.on("data", chunk => {
      stderr += chunk.toString();
    });
    proc.on("error", rejectRun);
    proc.on("close", code => {
      if (code === 0) {
        resolveRun();
      } else {
        rejectRun(new Error(`Blender salió con código ${String(code)}: ${stderr}`));
      }
    });
  });
}

async function main(): Promise<void> {
  const blenderBin = await resolveBlenderBinary();
  const buildScript = join(rootDir, "blender", "scripts", "build_all_assets.py");
  console.log(`Regenerando assets 3D con ${blenderBin}...`);
  await runBlenderScript(blenderBin, buildScript);
  const summaries = await validateAllGlbAssets(rootDir, true);
  console.log(`Manifest actualizado con ${summaries.length} modelo(s) GLB.`);
}

await main();
