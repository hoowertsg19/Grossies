import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";

const ALLOWED_ENV_KEYS = new Set([
  "PATH",
  "Path",
  "PATHEXT",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USERPROFILE",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "CODEX_HOME",
  "TERM",
  "LANG",
  "NO_COLOR",
  "FORCE_COLOR",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS"
]);

/**
 * Construye un entorno filtrado con solo las variables indispensables para que
 * el CLI local resuelva binarios y lea su sesión oficial sin heredar secretos ajenos.
 */
export function buildSafeCodexEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value !== undefined && ALLOWED_ENV_KEYS.has(key)) {
      safe[key] = value;
    }
  }
  return safe;
}

const BLOCKED_PATH_PATTERNS = [
  /^[A-Za-z]:\\Windows(\\|$)/i,
  /^\/(etc|proc|sys|dev)(\/|$)/,
  /[\\/]\.ssh([\\/]|$)/i
];

/**
 * Comprueba que el directorio del proyecto exista realmente en disco y no sea
 * una ruta del sistema operativo ni una ruta heredada inexistente.
 */
export async function validateProjectWorkspace(
  workspacePath: string
): Promise<{ valid: boolean; resolvedPath: string; reason: string | null }> {
  const trimmed = (workspacePath || "").trim();
  if (!trimmed || trimmed.length > 500) {
    return { valid: false, resolvedPath: "", reason: "Ruta de workspace vacía o demasiado larga" };
  }
  const resolvedPath = resolve(trimmed);
  for (const pattern of BLOCKED_PATH_PATTERNS) {
    if (pattern.test(resolvedPath)) {
      return { valid: false, resolvedPath, reason: `Ruta bloqueada por política de seguridad: ${resolvedPath}` };
    }
  }
  try {
    const info = await stat(resolvedPath);
    if (!info.isDirectory()) {
      return { valid: false, resolvedPath, reason: `La ruta no es un directorio válido: ${resolvedPath}` };
    }
    return { valid: true, resolvedPath, reason: null };
  } catch {
    return {
      valid: false,
      resolvedPath,
      reason: `El directorio del proyecto no existe o no es accesible: ${resolvedPath}`
    };
  }
}

export type KillerSpawnFn = typeof spawn;

/**
 * Termina de forma limpia el proceso hijo y su árbol de subprocesos.
 * En Windows utiliza `taskkill.exe /PID <pid> /T /F` para evitar procesos huérfanos
 * cuando el CLI fue iniciado mediante un envoltorio `.cmd`.
 */
export async function terminateProcessTree(
  child: Pick<ChildProcess, "pid" | "exitCode" | "killed" | "kill" | "stdin" | "stdout" | "stderr">,
  platform: NodeJS.Platform = process.platform,
  killerSpawn: KillerSpawnFn = spawn
): Promise<void> {
  try {
    child.stdin?.end();
    child.stdin?.destroy();
  } catch { /* stream ya cerrado */ }

  if (child.exitCode !== null) return;

  if (platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
    await new Promise<void>(resolveKill => {
      try {
        const killer = killerSpawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          stdio: "ignore"
        });
        const timer = setTimeout(() => {
          try { killer.kill(); } catch { /* ignore */ }
          resolveKill();
        }, 3000);
        killer.on("error", () => { clearTimeout(timer); resolveKill(); });
        killer.on("close", () => { clearTimeout(timer); resolveKill(); });
      } catch {
        resolveKill();
      }
    });
  }

  try {
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGKILL");
    }
  } catch { /* proceso ya terminado */ }
}
