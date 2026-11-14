import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface GlbSummary {
  readonly fileName: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly version: number;
  readonly meshes: string[];
  readonly materials: string[];
  readonly animations: string[];
  readonly skinJoints: number[];
  readonly totalVertices: number;
  readonly totalTriangles: number;
}

interface GltfAccessorLike {
  readonly count?: number;
}

interface GltfPrimitiveLike {
  readonly attributes?: Record<string, number>;
  readonly indices?: number;
}

interface GltfMeshLike {
  readonly name?: string;
  readonly primitives?: GltfPrimitiveLike[];
}

interface GltfJsonChunk {
  readonly asset?: { readonly version?: string };
  readonly meshes?: GltfMeshLike[];
  readonly materials?: Array<{ readonly name?: string }>;
  readonly animations?: Array<{ readonly name?: string }>;
  readonly skins?: Array<{ readonly joints?: number[] }>;
  readonly accessors?: GltfAccessorLike[];
}

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a; // "JSON"
const CHUNK_BIN = 0x004e4942; // "BIN\0"

export async function inspectGlbFile(filePath: string, fileName: string): Promise<GlbSummary> {
  const buffer = await readFile(filePath);
  if (buffer.length < 28) {
    throw new Error(`${fileName}: archivo demasiado corto (${buffer.length} bytes)`);
  }

  const magic = buffer.readUInt32LE(0);
  const version = buffer.readUInt32LE(4);
  const declaredLength = buffer.readUInt32LE(8);
  if (magic !== GLB_MAGIC) {
    throw new Error(`${fileName}: cabecera GLB inválida (0x${magic.toString(16)})`);
  }
  if (version !== 2) {
    throw new Error(`${fileName}: versión glTF no soportada (${version})`);
  }
  if (declaredLength !== buffer.length) {
    throw new Error(`${fileName}: longitud declarada (${declaredLength}) != real (${buffer.length})`);
  }

  const jsonLen = buffer.readUInt32LE(12);
  const jsonType = buffer.readUInt32LE(16);
  if (jsonType !== CHUNK_JSON) {
    throw new Error(`${fileName}: primer chunk no es JSON`);
  }

  const jsonOffset = 20;
  const jsonEnd = jsonOffset + jsonLen;
  if (jsonEnd > buffer.length) {
    throw new Error(`${fileName}: chunk JSON truncado`);
  }

  const gltf = JSON.parse(buffer.subarray(jsonOffset, jsonEnd).toString("utf8")) as GltfJsonChunk;
  if (jsonEnd + 8 <= buffer.length) {
    const binType = buffer.readUInt32LE(jsonEnd + 4);
    if (binType !== CHUNK_BIN) {
      throw new Error(`${fileName}: segundo chunk inesperado`);
    }
  }

  const accessors = gltf.accessors ?? [];
  let totalVertices = 0;
  let totalTriangles = 0;
  for (const mesh of gltf.meshes ?? []) {
    for (const prim of mesh.primitives ?? []) {
      const posIdx = prim.attributes?.POSITION;
      if (typeof posIdx === "number" && accessors[posIdx]?.count) {
        totalVertices += accessors[posIdx].count ?? 0;
      }
      if (typeof prim.indices === "number" && accessors[prim.indices]?.count) {
        totalTriangles += Math.floor((accessors[prim.indices].count ?? 0) / 3);
      }
    }
  }

  const sha256 = createHash("sha256").update(buffer).digest("hex");
  return {
    fileName,
    bytes: buffer.length,
    sha256,
    version,
    meshes: (gltf.meshes ?? []).map(m => m.name || "unnamed"),
    materials: (gltf.materials ?? []).map(m => m.name || "unnamed"),
    animations: (gltf.animations ?? []).map(a => a.name || "unnamed"),
    skinJoints: (gltf.skins ?? []).map(s => s.joints?.length ?? 0),
    totalVertices,
    totalTriangles
  };
}

export const REQUIRED_CHARACTER_CLIPS = [
  "Idle",
  "Walk",
  "Typing",
  "AwaitingApproval",
  "Thinking",
  "Reviewing",
  "Handoff",
  "Sitting",
  "Celebrating",
  "Error",
  "Cancelled"
] as const;

export const REQUIRED_CHARACTER_MESHES = [
  "Head_Geo",
  "Torso_Geo",
  "Arm_L_Geo",
  "Arm_R_Geo",
  "Hand_Claw_L_Geo",
  "Hand_Claw_R_Geo",
  "Hips_Geo",
  "Leg_L_Geo",
  "Leg_R_Geo"
] as const;

export const REQUIRED_WORKSTATION_MESHES = [
  "Desk_Top_Geo",
  "Monitor_Main_Screen",
  "Monitor_Secondary_Screen",
  "Chair_Seat_Geo",
  "Keyboard_Tile_Geo",
  "Status_Beacon_Orb"
] as const;

export const REQUIRED_ENVIRONMENT_MESHES = [
  "Zone_CommandCenter",
  "Zone_ArchitectureStudio",
  "Zone_DevelopmentLab",
  "Zone_MemoryArchive",
  "Zone_QASecurity",
  "Zone_ProviderHub",
  "Zone_MeetingTable",
  "Meeting_Table_Geo",
  "Provider_Beacon_codex",
  "Provider_Beacon_opencode",
  "Provider_Beacon_claude",
  "Provider_Beacon_gemini"
] as const;

export async function validateAllGlbAssets(rootDir: string, writeManifest = false): Promise<GlbSummary[]> {
  const modelsDir = join(rootDir, "public", "assets", "models");
  const files = (await readdir(modelsDir)).filter(f => f.endsWith(".glb")).sort();
  if (files.length === 0) {
    throw new Error(`No se encontraron archivos .glb en ${modelsDir}`);
  }

  const summaries: GlbSummary[] = [];
  for (const file of files) {
    const summary = await inspectGlbFile(join(modelsDir, file), file);
    if (summary.meshes.length === 0 || summary.materials.length === 0) {
      throw new Error(`${file}: el modelo debe contener meshes y materiales PBR`);
    }
    if (summary.totalVertices === 0 || summary.totalTriangles === 0) {
      throw new Error(`${file}: el modelo no contiene geometría válida`);
    }
    summaries.push(summary);
  }

  const charGlb = summaries.find(s => s.fileName === "character_base.glb");
  if (!charGlb) {
    throw new Error("Falta public/assets/models/character_base.glb");
  }
  for (const mesh of REQUIRED_CHARACTER_MESHES) {
    if (!charGlb.meshes.includes(mesh)) {
      throw new Error(`character_base.glb: falta el mesh obligatorio '${mesh}'`);
    }
  }
  for (const clip of REQUIRED_CHARACTER_CLIPS) {
    if (!charGlb.animations.includes(clip)) {
      throw new Error(`character_base.glb: falta el clip de animación '${clip}'`);
    }
  }
  if (charGlb.skinJoints.length === 0 || charGlb.skinJoints[0] < 10) {
    throw new Error("character_base.glb: falta esqueleto/skin articulado válido");
  }

  const wsGlb = summaries.find(s => s.fileName === "workstation_modular.glb");
  if (!wsGlb) {
    throw new Error("Falta public/assets/models/workstation_modular.glb");
  }
  for (const mesh of REQUIRED_WORKSTATION_MESHES) {
    if (!wsGlb.meshes.includes(mesh)) {
      throw new Error(`workstation_modular.glb: falta el mesh obligatorio '${mesh}'`);
    }
  }

  const envGlb = summaries.find(s => s.fileName === "grossie_hq_env.glb");
  if (!envGlb) {
    throw new Error("Falta public/assets/models/grossie_hq_env.glb");
  }
  for (const mesh of REQUIRED_ENVIRONMENT_MESHES) {
    if (!envGlb.meshes.includes(mesh)) {
      throw new Error(`grossie_hq_env.glb: falta el mesh obligatorio '${mesh}'`);
    }
  }

  if (writeManifest) {
    const manifestPath = join(rootDir, "public", "assets", "manifest.json");
    const manifest = {
      schemaVersion: 1,
      generator: "Blender 5.3 Procedural Pipeline",
      generatedAt: new Date().toISOString(),
      models: summaries
    };
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  }

  return summaries;
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const writeManifest = process.argv.includes("--write-manifest");
  const summaries = await validateAllGlbAssets(rootDir, writeManifest);
  for (const s of summaries) {
    console.log(
      `✓ ${s.fileName}: ${(s.bytes / 1024).toFixed(1)} KB | ${s.meshes.length} meshes | ${s.totalTriangles} tris | ${s.animations.length} anims`
    );
  }
}
