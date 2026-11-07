import { spawn, type ChildProcess } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { parse, resolve } from "node:path";

/** Variables mínimas para resolver binarios, perfil de usuario, sesión de CLI y red corporativa. */
const BASE_ENV_KEYS = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PROGRAMDATA",
  "PROGRAMFILES", "PROGRAMFILES(X86)", "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOME",
  "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
  "XDG_STATE_HOME", "XDG_CACHE_HOME", "CODEX_HOME", "NVM_HOME", "NVM_SYMLINK", "NVM_DIR",
  "TERM", "LANG", "LC_ALL", "NO_COLOR", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"
]);

/** Credenciales propias de Codex: solo se transmiten con opt-in explícito. */
const CODEX_CREDENTIAL_KEYS = new Set(["CODEX_API_KEY", "OPENAI_API_KEY"]);

/** Credenciales directas de OpenCode: solo se transmiten con opt-in explícito. */
const OPENCODE_CREDENTIAL_KEYS = new Set(["OPENCODE_API_KEY"]);

/**
 * Configuración aislada de solo lectura para OpenCode inyectada por variable de entorno.
 * Nunca modifica la configuración global del usuario en disco y bloquea activamente
 * edición, escritura, shell (`bash`), parches, subagentes (`task`), directorios externos y compartición pública.
 */
export const READONLY_OPENCODE_CONFIG = JSON.stringify({
  share: "disabled",
  permission: {
    edit: "deny",
    write: "deny",
    bash: "deny",
    patch: "deny",
    multiedit: "deny",
    task: "deny",
    external_directory: "deny",
    webfetch: "deny"
  },
  tools: {
    write: false,
    edit: false,
    bash: false,
    patch: false,
    multiedit: false,
    task: false
  }
});

export interface SafeEnvOptions {
  /** Permite pasar CODEX_API_KEY / OPENAI_API_KEY. Por defecto false: se usa la sesión de `codex login`. */
  allowCodexCredentialEnv?: boolean;
}

export interface SafeOpenCodeEnvOptions {
  /** Permite pasar OPENCODE_API_KEY explícitamente. Por defecto false: se usa el almacén local de `opencode auth`. */
  allowOpenCodeCredentialEnv?: boolean;
}

/**
 * Construye un entorno filtrado por lista blanca (comparación sin mayúsculas, como Windows).
 * Nunca hereda secretos ajenos (DATABASE_URL, GITHUB_TOKEN, AWS_*, etc.).
 */
export function buildSafeCodexEnv(sourceEnv: NodeJS.ProcessEnv = process.env, options: SafeEnvOptions = {}): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (BASE_ENV_KEYS.has(upper) || (options.allowCodexCredentialEnv === true && CODEX_CREDENTIAL_KEYS.has(upper))) {
      safe[key] = value;
    }
  }
  return safe;
}

/**
 * Construye un entorno filtrado para OpenCode e inyecta la política de solo lectura en `OPENCODE_CONFIG_CONTENT`
 * sin tocar la configuración global del usuario ni filtrar tokens de terceros.
 */
export function buildSafeOpenCodeEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  options: SafeOpenCodeEnvOptions = {}
): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (BASE_ENV_KEYS.has(upper) || (options.allowOpenCodeCredentialEnv === true && OPENCODE_CREDENTIAL_KEYS.has(upper))) {
      safe[key] = value;
    }
  }
  safe.OPENCODE_CONFIG_CONTENT = READONLY_OPENCODE_CONFIG;
  return safe;
}

const BLOCKED_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube", ".codex", ".opencode", ".docker"]);
const BLOCKED_WINDOWS_PREFIXES = [/^[A-Za-z]:\\Windows(\\|$)/i, /^[A-Za-z]:\\Program Files( \(x86\))?(\\|$)/i, /^[A-Za-z]:\\ProgramData(\\|$)/i];
const BLOCKED_POSIX_PREFIXES = [/^\/(etc|proc|sys|dev|boot|root|bin|sbin|usr|lib|lib64|var)(\/|$)/];

function blockedReason(path: string): string | null {
  const { root } = parse(path);
  if (path === root || path === root.replace(/[\\/]$/, "")) return "La raíz de una unidad no es un workspace válido";
  if (BLOCKED_WINDOWS_PREFIXES.some(p => p.test(path)) || BLOCKED_POSIX_PREFIXES.some(p => p.test(path))) {
    return "Ruta de sistema protegida";
  }
  const segments = path.split(/[\\/]+/).map(s => s.toLowerCase());
  if (segments.some(s => BLOCKED_SEGMENTS.has(s))) return "Ruta con credenciales o configuración sensible";
  return null;
}

export interface WorkspaceValidation {
  valid: boolean;
  /** Ruta canónica (realpath) cuando es válida; ruta resuelta en caso contrario. */
  resolvedPath: string;
  reason: string | null;
}

/**
 * Valida un workspace usando su ruta canónica (`fs.realpath`), de modo que symlinks y
 * junctions hacia rutas protegidas sean rechazados. También detecta rutas heredadas inexistentes.
 */
export async function validateProjectWorkspace(workspacePath: string): Promise<WorkspaceValidation> {
  const trimmed = (workspacePath || "").trim();
  if (!trimmed || trimmed.length > 500 || trimmed.includes("\0")) {
    return { valid: false, resolvedPath: "", reason: "Ruta de workspace vacía, inválida o demasiado larga" };
  }
  const resolvedPath = resolve(trimmed);
  const superficial = blockedReason(resolvedPath);
  if (superficial) return { valid: false, resolvedPath, reason: `${superficial}: ${resolvedPath}` };
  let canonical: string;
  try {
    canonical = await realpath(resolvedPath);
  } catch {
    return { valid: false, resolvedPath, reason: `El directorio del proyecto no existe o no es accesible: ${resolvedPath}` };
  }
  const real = blockedReason(canonical);
  if (real) return { valid: false, resolvedPath, reason: `${real} (destino real del enlace: ${canonical})` };
  try {
    if (!(await stat(canonical)).isDirectory()) return { valid: false, resolvedPath, reason: `La ruta no es un directorio: ${canonical}` };
  } catch {
    return { valid: false, resolvedPath, reason: `El directorio no es accesible: ${canonical}` };
  }
  return { valid: true, resolvedPath: canonical, reason: null };
}

export type KillerSpawnFn = typeof spawn;
type Killable = Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "killed" | "kill" | "stdin" | "stdout" | "stderr">;

/**
 * Termina el árbol completo del proceso y libera sus pipes.
 * - Windows: `taskkill.exe /PID <pid> /T /F` (shell: false).
 * - POSIX: el hijo se lanza con `detached: true`, así que se mata su grupo (`kill(-pid)`).
 * Destruir stdout/stderr evita que un descendiente que herede los pipes bloquee el evento `close`.
 */
export async function terminateProcessTree(
  child: Killable,
  platform: NodeJS.Platform = process.platform,
  killerSpawn: KillerSpawnFn = spawn
): Promise<void> {
  try { child.stdin?.destroy(); } catch { /* ya cerrado */ }
  const alive = child.exitCode === null && child.signalCode === null;
  if (alive && typeof child.pid === "number" && child.pid > 0) {
    if (platform === "win32") {
      await new Promise<void>(done => {
        try {
          const killer = killerSpawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
          const timer = setTimeout(() => { try { killer.kill(); } catch { /* ignore */ } done(); }, 5000);
          killer.on("error", () => { clearTimeout(timer); done(); });
          killer.on("close", () => { clearTimeout(timer); done(); });
        } catch { done(); }
      });
    } else {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* grupo inexistente o ya terminado */ }
    }
    try { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); } catch { /* ya terminado */ }
  }
  try { child.stdout?.destroy(); } catch { /* ignore */ }
  try { child.stderr?.destroy(); } catch { /* ignore */ }
}
