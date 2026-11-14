import { lstat, readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve } from "node:path";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".wasm": "application/wasm"
};

export interface StaticAssetPayload {
  readonly content: Buffer;
  readonly contentType: string;
}

/**
 * Resuelve de forma segura archivos estáticos y binarios 3D (.glb, .png, .json) dentro de `<rootDir>/public`.
 * Bloquea path traversal (`..`), bytes nulos y enlaces simbólicos que escapen del directorio público.
 */
export async function readPublicAsset(
  rootDir: string,
  pathname: string
): Promise<StaticAssetPayload | null> {
  const mappedRelative =
    pathname === "/"
      ? "index.html"
      : pathname === "/styles.css"
        ? "styles.css"
        : pathname === "/app.js"
          ? "app.js"
          : pathname.startsWith("/assets/")
            ? pathname.slice(1)
            : null;

  if (!mappedRelative) return null;

  let decodedRel: string;
  try {
    decodedRel = decodeURIComponent(mappedRelative);
  } catch {
    throw new Error("Ruta de asset malformada");
  }

  if (
    decodedRel.includes("\0") ||
    decodedRel.includes("..") ||
    decodedRel.includes("\\") ||
    isAbsolute(decodedRel)
  ) {
    throw new Error("Ruta de asset no permitida");
  }

  const publicDir = resolve(rootDir, "public");
  const candidate = resolve(publicDir, decodedRel);
  const rel = relative(publicDir, candidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("Acceso fuera de public/ rechazado");
  }

  const realPublic = await realpath(publicDir);
  const st = await lstat(candidate);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error("Asset no válido");
  }
  const realCandidate = await realpath(candidate);
  const realRel = relative(realPublic, realCandidate);
  if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
    throw new Error("Enlace simbólico fuera de public/ rechazado");
  }

  const ext = extname(realCandidate).toLowerCase();
  const contentType = MIME_TYPES[ext];
  if (!contentType) {
    throw new Error("Tipo de archivo estático no soportado");
  }

  const content = await readFile(realCandidate);
  return { content, contentType };
}
