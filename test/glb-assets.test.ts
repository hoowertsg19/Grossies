import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  inspectGlbFile,
  REQUIRED_CHARACTER_CLIPS,
  REQUIRED_CHARACTER_MESHES,
  REQUIRED_ENVIRONMENT_MESHES,
  REQUIRED_WORKSTATION_MESHES,
  validateAllGlbAssets
} from "../scripts/validate-glb.ts";

const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("GLB-ASSETS.1: Todos los modelos GLB pasan validación binaria, rig y clips en Blender manifest", async () => {
  const summaries = await validateAllGlbAssets(rootDir, false);
  const names = summaries.map(s => s.fileName).sort();
  assert.deepEqual(names, [
    "character_base.glb",
    "grossie_hq_env.glb",
    "workstation_modular.glb"
  ]);

  const manifestRaw = await readFile(join(rootDir, "public", "assets", "manifest.json"), "utf8");
  const manifest = JSON.parse(manifestRaw) as {
    schemaVersion: number;
    models: Array<{ fileName: string; sha256: string; bytes: number; totalTriangles: number }>;
  };

  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.models.length, 3);

  for (const summary of summaries) {
    const entry = manifest.models.find(m => m.fileName === summary.fileName);
    assert.ok(entry, `manifest.json debe registrar ${summary.fileName}`);
    assert.equal(entry.sha256, summary.sha256, `SHA-256 debe coincidir para ${summary.fileName}`);
    assert.equal(entry.bytes, summary.bytes, `Tamaño debe coincidir para ${summary.fileName}`);
    assert.ok(summary.bytes > 10_000 && summary.bytes < 2_000_000, `${summary.fileName} dentro de presupuesto web`);
    assert.ok(summary.totalTriangles < 40_000, `${summary.fileName} dentro de presupuesto de triángulos (${summary.totalTriangles})`);
  }
});

test("GLB-ASSETS.2: character_base.glb expone esqueleto completo, accesorios y 11 clips", async () => {
  const summary = await inspectGlbFile(
    join(rootDir, "public", "assets", "models", "character_base.glb"),
    "character_base.glb"
  );

  for (const mesh of REQUIRED_CHARACTER_MESHES) {
    assert.ok(summary.meshes.includes(mesh), `Falta mesh de personaje '${mesh}'`);
  }
  for (const clip of REQUIRED_CHARACTER_CLIPS) {
    assert.ok(summary.animations.includes(clip), `Falta clip '${clip}'`);
  }
  assert.ok(summary.skinJoints[0] >= 12, `Se esperan al menos 12 articulaciones en skin (actual: ${summary.skinJoints[0]})`);
  assert.ok(summary.meshes.includes("Accessory_Crown"));
  assert.ok(summary.meshes.includes("Accessory_VisorHat"));
  assert.ok(summary.meshes.includes("Accessory_Goggles"));
  assert.ok(summary.meshes.includes("Accessory_TechCap"));
  assert.ok(summary.meshes.includes("Accessory_Headset"));
  assert.ok(summary.meshes.includes("Accessory_QAHelmet"));
  assert.ok(summary.meshes.includes("Accessory_ToolPad"));
});

test("GLB-ASSETS.3: workstation_modular.glb y grossie_hq_env.glb contienen todas las zonas y estaciones requeridas", async () => {
  const ws = await inspectGlbFile(
    join(rootDir, "public", "assets", "models", "workstation_modular.glb"),
    "workstation_modular.glb"
  );
  for (const mesh of REQUIRED_WORKSTATION_MESHES) {
    assert.ok(ws.meshes.includes(mesh), `Falta mesh de estación '${mesh}'`);
  }

  const env = await inspectGlbFile(
    join(rootDir, "public", "assets", "models", "grossie_hq_env.glb"),
    "grossie_hq_env.glb"
  );
  for (const mesh of REQUIRED_ENVIRONMENT_MESHES) {
    assert.ok(env.meshes.includes(mesh), `Falta mesh de entorno '${mesh}'`);
  }
  for (let i = 1; i <= 6; i++) {
    assert.ok(env.meshes.includes(`Meeting_Chair_${i}`), `Falta silla modular Meeting_Chair_${i}`);
  }
});
