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

/** Claves de configuración de OpenCode que nunca deben heredarse desde el entorno externo. */
const BLOCKED_OPENCODE_ENV_KEYS = new Set([
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG_PROJECT_DISABLE",
  "OPENCODE_DISABLE_PROJECT_CONFIG",
  "OPENCODE_DISABLE_CLAUDE_CODE",
  "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS"
]);

export interface OpenCodeV2Rule {
  readonly action: string;
  readonly resource: string;
  readonly effect: "allow" | "deny" | "ask";
}

/**
 * Reglas V2 de permisos de solo lectura para OpenCode 2.x.
 * En `@opencode/Permission`, las reglas se evalúan con `.findLast()`, por lo que:
 * 1. Se establece `*: deny` como base por defecto.
 * 2. Se habilita únicamente la lectura de archivos del workspace (`read`), que en OpenCode 2.x
 *    evalúa rutas y directorios mediante `FileAccess.authorizeRead`.
 * 3. Después de `read: *`, se colocan reglas `deny` explícitas para archivos sensibles (`.env`, claves, secretos, tokens).
 * 4. Para evitar fugas indirectas de contenido sensible a través de herramientas de búsqueda (N-2),
 *    se deniegan preventivamente `grep`, `glob`, `list` y `codesearch`.
 * 5. Al final se colocan reglas `deny` explícitas e incondicionales para escritura, shell, subagentes, directorios externos, red y preguntas interactivas.
 */
export const READONLY_OPENCODE_V2_PERMISSIONS: readonly OpenCodeV2Rule[] = [
  { action: "*", resource: "*", effect: "deny" },
  { action: "read", resource: "*", effect: "allow" },
  { action: "read", resource: "*.env", effect: "deny" },
  { action: "read", resource: "*.env.*", effect: "deny" },
  { action: "read", resource: "*secret*", effect: "deny" },
  { action: "read", resource: "*credential*", effect: "deny" },
  { action: "read", resource: "*.pem", effect: "deny" },
  { action: "read", resource: "*.key", effect: "deny" },
  { action: "read", resource: "*.pfx", effect: "deny" },
  { action: "read", resource: "*.p12", effect: "deny" },
  { action: "read", resource: "*id_rsa*", effect: "deny" },
  { action: "read", resource: "*id_ed25519*", effect: "deny" },
  { action: "read", resource: "*auth.json*", effect: "deny" },
  { action: "read", resource: "*.npmrc", effect: "deny" },
  { action: "read", resource: "*.netrc", effect: "deny" },
  { action: "grep", resource: "*", effect: "deny" },
  { action: "glob", resource: "*", effect: "deny" },
  { action: "list", resource: "*", effect: "deny" },
  { action: "codesearch", resource: "*", effect: "deny" },
  { action: "shell", resource: "*", effect: "deny" },
  { action: "edit", resource: "*", effect: "deny" },
  { action: "multiedit", resource: "*", effect: "deny" },
  { action: "todowrite", resource: "*", effect: "deny" },
  { action: "subagent", resource: "*", effect: "deny" },
  { action: "external_directory", resource: "*", effect: "deny" },
  { action: "webfetch", resource: "*", effect: "deny" },
  { action: "websearch", resource: "*", effect: "deny" },
  { action: "browser", resource: "*", effect: "deny" },
  { action: "question", resource: "*", effect: "deny" }
];

/**
 * Políticas V2 (`opencode.config.policy`) evaluadas en el hook `permission.evaluate` (con prioridad sobre permisos guardados en SQLite)
 * y en la inicialización de integraciones (`integration.use` para bloquear servidores MCP, skills y plugins globales: N-1).
 * También bloquea a nivel de políticas cualquier uso de herramientas de búsqueda, edición, shell y lectura sensible (N-2).
 */
export const READONLY_OPENCODE_V2_POLICIES: readonly OpenCodeV2Rule[] = [
  { action: "integration.use", resource: "mcp:*", effect: "deny" },
  { action: "integration.use", resource: "skill:*", effect: "deny" },
  { action: "integration.use", resource: "plugin:*", effect: "deny" },
  { action: "tool.use", resource: "grep:*", effect: "deny" },
  { action: "tool.use", resource: "glob:*", effect: "deny" },
  { action: "tool.use", resource: "list:*", effect: "deny" },
  { action: "tool.use", resource: "codesearch:*", effect: "deny" },
  { action: "tool.use", resource: "shell:*", effect: "deny" },
  { action: "tool.use", resource: "edit:*", effect: "deny" },
  { action: "tool.use", resource: "multiedit:*", effect: "deny" },
  { action: "tool.use", resource: "todowrite:*", effect: "deny" },
  { action: "tool.use", resource: "subagent:*", effect: "deny" },
  { action: "tool.use", resource: "external_directory:*", effect: "deny" },
  { action: "tool.use", resource: "webfetch:*", effect: "deny" },
  { action: "tool.use", resource: "websearch:*", effect: "deny" },
  { action: "tool.use", resource: "browser:*", effect: "deny" },
  { action: "tool.use", resource: "question:*", effect: "deny" },
  { action: "tool.use", resource: "read:*.env", effect: "deny" },
  { action: "tool.use", resource: "read:*.env.*", effect: "deny" },
  { action: "tool.use", resource: "read:*secret*", effect: "deny" },
  { action: "tool.use", resource: "read:*credential*", effect: "deny" },
  { action: "tool.use", resource: "read:*.pem", effect: "deny" },
  { action: "tool.use", resource: "read:*.key", effect: "deny" },
  { action: "tool.use", resource: "read:*.pfx", effect: "deny" },
  { action: "tool.use", resource: "read:*.p12", effect: "deny" },
  { action: "tool.use", resource: "read:*id_rsa*", effect: "deny" },
  { action: "tool.use", resource: "read:*id_ed25519*", effect: "deny" },
  { action: "tool.use", resource: "read:*auth.json*", effect: "deny" },
  { action: "tool.use", resource: "read:*.npmrc", effect: "deny" },
  { action: "tool.use", resource: "read:*.netrc", effect: "deny" }
];

/**
 * Documento canónico de configuración V2 de solo lectura para OpenCode 2.x.
 * Sobrescribe los permisos del agente `build` al final de la cadena de documentos y deshabilita otros agentes (`plan`, `explore`, `general`).
 */
export const READONLY_OPENCODE_CONFIG_OBJECT = {
  share: "disabled",
  default_agent: "build",
  permissions: READONLY_OPENCODE_V2_PERMISSIONS,
  policies: READONLY_OPENCODE_V2_POLICIES,
  agents: {
    build: {
      permissions: READONLY_OPENCODE_V2_PERMISSIONS
    },
    plan: { disabled: true },
    explore: { disabled: true },
    general: { disabled: true }
  }
} as const;

/**
 * Configuración aislada de solo lectura para OpenCode V2 inyectada por `OPENCODE_CONFIG_CONTENT`.
 * Nunca modifica la configuración global del usuario en disco y bloquea preventivamente
 * shell, edición/escritura, lectura de secretos, subagentes, directorios externos, red, MCP y skills.
 */
export const READONLY_OPENCODE_CONFIG = JSON.stringify(READONLY_OPENCODE_CONFIG_OBJECT);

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
 * Construye un entorno filtrado para OpenCode V2:
 * - Inyecta la política V2 de solo lectura en `OPENCODE_CONFIG_CONTENT`.
 * - Deshabilita la carga de configuraciones de proyecto (`opencode.json`, `.opencode`) y de `.claude`/`.agents` del workspace inspeccionado.
 * - Elimina cualquier ruta de configuración externa (`OPENCODE_CONFIG`, `OPENCODE_CONFIG_DIR`) y secretos de terceros.
 */
export function buildSafeOpenCodeEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
  options: SafeOpenCodeEnvOptions = {}
): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (BLOCKED_OPENCODE_ENV_KEYS.has(upper)) continue;
    if (BASE_ENV_KEYS.has(upper) || (options.allowOpenCodeCredentialEnv === true && OPENCODE_CREDENTIAL_KEYS.has(upper))) {
      safe[key] = value;
    }
  }
  safe.OPENCODE_CONFIG_CONTENT = READONLY_OPENCODE_CONFIG;
  safe.OPENCODE_CONFIG_PROJECT_DISABLE = "1";
  safe.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  safe.OPENCODE_DISABLE_CLAUDE_CODE = "1";
  safe.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = "1";
  return safe;
}

/**
 * Verifica que el entorno efectivo que se pasará a OpenCode contenga intactas
 * las barreras preventivas V2 y el aislamiento de configuraciones de proyecto.
 */
export function verifyEffectiveOpenCodeEnv(env: NodeJS.ProcessEnv): { valid: boolean; reason: string | null } {
  if (env.OPENCODE_CONFIG_CONTENT !== READONLY_OPENCODE_CONFIG) {
    return { valid: false, reason: "OPENCODE_CONFIG_CONTENT ausente o alterado respecto a la política V2 de solo lectura" };
  }
  if (env.OPENCODE_CONFIG_PROJECT_DISABLE !== "1" || env.OPENCODE_DISABLE_PROJECT_CONFIG !== "1") {
    return { valid: false, reason: "El bloqueo de configuración de proyecto de OpenCode no está activo" };
  }
  if (env.OPENCODE_DISABLE_CLAUDE_CODE !== "1" || env.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS !== "1") {
    return { valid: false, reason: "El bloqueo de skills/configuración externa (.claude/.agents) no está activo" };
  }
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === "OPENCODE_CONFIG" || upper === "OPENCODE_CONFIG_DIR") {
      return { valid: false, reason: `Variable de entorno externa no permitida: ${key}` };
    }
  }
  return { valid: true, reason: null };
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
