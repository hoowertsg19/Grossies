import { access, readFile, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { posix, win32 } from "node:path";

/**
 * Resolución segura del comando Codex SIN shell.
 *
 * - Windows + binario nativo (`codex.exe`): se ejecuta directamente con `shell: false`.
 * - Windows + shim npm (`codex.cmd`): se lee el shim, se extrae el entrypoint JS
 *   (`%dp0%\node_modules\...\codex.js`), se verifica que exista dentro del directorio
 *   del shim y se ejecuta con `process.execPath` y `shell: false`. Nunca se pasa
 *   texto a `cmd.exe`, por lo que no hay concatenación de argumentos (DEP0190).
 * - POSIX: se ejecuta el archivo `codex` localizado en PATH con `shell: false`.
 *
 * Si el shim o el entrypoint no son legibles por permisos (EACCES/EPERM), el estado
 * es `blocked` y NO se intentan rutas alternativas: se respeta la restricción del entorno.
 */

export type CliState = "missing" | "blocked" | "unsupported" | "executable";

export interface ResolvedCommand {
  state: CliState;
  /** Ejecutable a lanzar con shell: false (solo si state === "executable"). */
  command: string | null;
  /** Argumentos fijos previos a los argumentos de Codex (p. ej. entrypoint JS). */
  prefixArgs: string[];
  /** Ruta localizada en PATH (diagnóstico local; no se expone por HTTP). */
  locatedAt: string | null;
  reason: string;
}

export interface ResolverDeps {
  readFile: (path: string, encoding: "utf8") => Promise<string>;
  access: (path: string, mode: number) => Promise<void>;
  isFile: (path: string) => Promise<boolean>;
  realpath: (path: string) => Promise<string>;
}

const defaultDeps: ResolverDeps = {
  readFile: (p, e) => readFile(p, e),
  access: (p, m) => access(p, m),
  isFile: async p => { try { return (await stat(p)).isFile(); } catch { return false; } },
  realpath: p => realpath(p)
};

const PERMISSION_CODES = new Set(["EACCES", "EPERM"]);

function isPermissionError(err: unknown): boolean {
  return PERMISSION_CODES.has((err as NodeJS.ErrnoException)?.code ?? "");
}

function getPathImpl(platform: NodeJS.Platform = process.platform) {
  return platform === "win32" ? win32 : posix;
}

function pathEntries(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  if (!env) return [];
  const key = Object.keys(env).find(k => k.toUpperCase() === "PATH");
  const raw = key ? env[key] ?? "" : "";
  const p = getPathImpl(platform);
  return raw.split(p.delimiter).map(entry => entry.trim().replace(/^"|"$/g, "")).filter(entry => entry && p.isAbsolute(entry));
}

/** Busca un nombre de archivo en los directorios de PATH sin ejecutarlo. */
export async function locateInPath(
  fileNames: string[],
  env: NodeJS.ProcessEnv,
  deps: ResolverDeps = defaultDeps,
  platform: NodeJS.Platform = process.platform
): Promise<string | null> {
  const p = getPathImpl(platform);
  for (const dir of pathEntries(env, platform)) {
    for (const name of fileNames) {
      const candidate = p.join(dir, name);
      if (await deps.isFile(candidate)) return candidate;
    }
  }
  return null;
}

const SHIM_JS_ENTRY_PATTERN = /"%(?:~)?dp0%\\?([^"%]+?\.(?:js|mjs|cjs))"/i;
const SHIM_EXE_ENTRY_PATTERN = /"%(?:~)?dp0%\\?((?!node\.exe\b)[^"%]+?\.exe)"\s+%\*/i;

/** Extrae el entrypoint JS o binario nativo (.exe) de un shim npm (`cmd-shim`) y verifica que no salga de su carpeta. */
export async function resolveShimEntrypoint(
  shimPath: string,
  deps: ResolverDeps = defaultDeps,
  platform: NodeJS.Platform = (shimPath.includes("\\") || shimPath.endsWith(".cmd")) ? "win32" : process.platform
): Promise<ResolvedCommand> {
  let content: string;
  try {
    content = await deps.readFile(shimPath, "utf8");
  } catch (err) {
    return isPermissionError(err)
      ? { state: "blocked", command: null, prefixArgs: [], locatedAt: shimPath, reason: "El shim de CLI existe pero el entorno deniega su lectura (EACCES/EPERM)" }
      : { state: "unsupported", command: null, prefixArgs: [], locatedAt: shimPath, reason: "No se pudo leer el shim de CLI" };
  }
  const jsMatch = content.match(SHIM_JS_ENTRY_PATTERN);
  const exeMatch = jsMatch ? null : content.match(SHIM_EXE_ENTRY_PATTERN);
  const match = jsMatch ?? exeMatch;
  const isNativeExe = Boolean(!jsMatch && exeMatch);
  if (!match) {
    return { state: "unsupported", command: null, prefixArgs: [], locatedAt: shimPath, reason: "El shim no declara un entrypoint verificable; no se ejecutará mediante shell" };
  }
  const p = getPathImpl(platform);
  const shimDir = p.dirname(shimPath);
  const entry = p.resolve(shimDir, match[1].replace(/\\/g, "/"));
  try {
    await deps.access(entry, constants.R_OK);
    const realEntry = await deps.realpath(entry);
    const realDir = await deps.realpath(shimDir);
    const rel = p.relative(realDir, realEntry);
    if (rel.startsWith("..") || p.isAbsolute(rel)) {
      return { state: "unsupported", command: null, prefixArgs: [], locatedAt: shimPath, reason: "El entrypoint del shim apunta fuera de su directorio" };
    }
    if (isNativeExe) {
      return { state: "executable", command: realEntry, prefixArgs: [], locatedAt: shimPath, reason: "Binario nativo verificado desde shim; se ejecuta sin shell" };
    }
    return { state: "executable", command: process.execPath, prefixArgs: [realEntry], locatedAt: shimPath, reason: "Entrypoint JS verificado; se ejecuta con Node sin shell" };
  } catch (err) {
    return isPermissionError(err)
      ? { state: "blocked", command: null, prefixArgs: [], locatedAt: shimPath, reason: "El entrypoint de CLI existe pero el entorno deniega su acceso (EACCES/EPERM)" }
      : { state: "unsupported", command: null, prefixArgs: [], locatedAt: shimPath, reason: "El entrypoint declarado por el shim no existe" };
  }
}

export async function resolveCliCommand(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  deps: ResolverDeps = defaultDeps
): Promise<ResolvedCommand> {
  if (platform === "win32") {
    const native = await locateInPath([`${name}.exe`], env, deps, platform);
    if (native) return { state: "executable", command: native, prefixArgs: [], locatedAt: native, reason: "Binario nativo localizado" };
    const shim = await locateInPath([`${name}.cmd`], env, deps, platform);
    if (shim) return resolveShimEntrypoint(shim, deps, platform);
    return { state: "missing", command: null, prefixArgs: [], locatedAt: null, reason: `${name} CLI no localizada en PATH` };
  }
  const bin = await locateInPath([name], env, deps, platform);
  if (!bin) return { state: "missing", command: null, prefixArgs: [], locatedAt: null, reason: `${name} CLI no localizada en PATH` };
  try {
    await deps.access(bin, constants.X_OK);
    return { state: "executable", command: bin, prefixArgs: [], locatedAt: bin, reason: "Ejecutable localizado" };
  } catch (err) {
    return { state: "blocked", command: null, prefixArgs: [], locatedAt: bin, reason: isPermissionError(err) ? `${name} localizada sin permiso de ejecución` : `${name} localizada pero no ejecutable` };
  }
}

export async function resolveCodexCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  deps: ResolverDeps = defaultDeps
): Promise<ResolvedCommand> {
  return resolveCliCommand("codex", env, platform, deps);
}

export async function resolveOpenCodeCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  deps: ResolverDeps = defaultDeps
): Promise<ResolvedCommand> {
  return resolveCliCommand("opencode", env, platform, deps);
}
