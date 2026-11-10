/**
 * GROS-15: Gestor de espacios de trabajo Git aislados (Worktrees).
 *
 * Responsabilidades:
 * 1. Crear worktrees exclusivos por misión y tarea a partir de un commit SHA validado.
 * 2. Bloquear concurrencia simultánea mediante locks basados en PID y expiración.
 * 3. Recuperar bloqueos obsoletos (stale locks) de forma supervisada.
 * 4. Impedir escapes del workspace (symlinks, junctions, path traversal).
 * 5. Rollback local seguro sin afectar el repositorio principal del usuario.
 */

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { SecurityAuditLogger } from "../security/audit-logger.ts";
import type { WorktreeLockInfo, WorktreeMetadata } from "./types.ts";
import { isSafeIdentifier } from "../handoff.ts";

export interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | null;
}

export async function runGitCommand(
  args: readonly string[],
  cwd: string,
  timeoutMs = 15_000
): Promise<GitExecResult> {
  return new Promise(res => {
    try {
      const child = spawn("git", args as string[], {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      let stdout = "";
      let stderr = "";
      let settled = false;

      const finish = (ok: boolean, code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        res({ ok, stdout, stderr, code });
      };

      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch { /* ignore */ }
        finish(false, null);
      }, timeoutMs);

      child.stdout?.on("data", b => {
        stdout = (stdout + b.toString()).slice(0, 500_000);
      });
      child.stderr?.on("data", b => {
        stderr = (stderr + b.toString()).slice(0, 500_000);
      });
      child.on("error", err => {
        stderr += `\n${err.message}`;
        finish(false, null);
      });
      child.on("close", code => finish(code === 0, code));
    } catch (err) {
      res({ ok: false, stdout: "", stderr: (err as Error).message, code: null });
    }
  });
}

function isProcessAlive(pid: number): boolean {
  if (pid <= 0 || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM"; // Vive pero no tenemos permiso para señalizarlo
  }
}

/**
 * Protección ante reutilización de PID:
 * Comprueba si el proceso que actualmente ostenta el PID en el sistema operativo
 * fue iniciado significativamente después de la adquisición del bloqueo.
 */
async function checkPidReuse(pid: number, lockAcquiredMs: number): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      const child = spawn(
        "powershell",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `try { $p = Get-Process -Id ${pid} -ErrorAction Stop; [Math]::Floor([DateTimeOffset]::new($p.StartTime).ToUnixTimeMilliseconds()) } catch { 'ERR' }`
        ],
        { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
      );

      const out = await new Promise<string>(res => {
        let stdout = "";
        child.stdout?.on("data", b => { stdout += b.toString(); });
        child.on("close", () => res(stdout.trim()));
        setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
          res("");
        }, 3000);
      });

      const actualStartTimeMs = parseInt(out, 10);
      if (!Number.isNaN(actualStartTimeMs) && actualStartTimeMs > 0) {
        // Si el proceso vivo comenzó más de 5000ms después del lock, el PID fue reciclado
        if (actualStartTimeMs > lockAcquiredMs + 5000) {
          return true;
        }
      }
    } else {
      const child = spawn("ps", ["-p", String(pid), "-o", "lstart="], {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"]
      });
      const out = await new Promise<string>(res => {
        let stdout = "";
        child.stdout?.on("data", b => { stdout += b.toString(); });
        child.on("close", () => res(stdout.trim()));
        setTimeout(() => {
          try { child.kill(); } catch { /* ignore */ }
          res("");
        }, 2000);
      });
      if (out) {
        const parsedTime = Date.parse(out);
        if (!Number.isNaN(parsedTime) && parsedTime > lockAcquiredMs + 5000) {
          return true;
        }
      }
    }
  } catch {
    // Si la verificación externa no está disponible, no asumir reutilización por defecto
  }
  return false;
}

/**
 * Verifica si el propietario de un bloqueo sigue vivo y conserva el control legítimo del recurso.
 */
async function verifyLockOwner(lockInfo: WorktreeLockInfo): Promise<{
  alive: boolean;
  legitimateOwner: boolean;
  reason?: string;
}> {
  const pid = lockInfo.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    return { alive: false, legitimateOwner: false, reason: "PID de proceso inválido en archivo de bloqueo" };
  }

  // 1. Si coincide con el proceso actual: propietario vivo y legítimo
  if (pid === process.pid) {
    return { alive: true, legitimateOwner: true, reason: "Proceso actual es el propietario legítimo" };
  }

  // 2. Comprobar existencia en el sistema operativo
  const alive = isProcessAlive(pid);
  if (!alive) {
    return { alive: false, legitimateOwner: false, reason: `El proceso propietario (PID ${pid}) ya no existe en el sistema` };
  }

  // 3. Protección contra reutilización de PID
  if (lockInfo.processStartTime && Number.isFinite(lockInfo.processStartTime)) {
    const lockAcquiredMs = Date.parse(lockInfo.acquiredAt);
    if (!Number.isNaN(lockAcquiredMs)) {
      const reused = await checkPidReuse(pid, lockAcquiredMs);
      if (reused) {
        return {
          alive: false,
          legitimateOwner: false,
          reason: `Reutilización de PID detectada: el proceso original terminó y un nuevo proceso recicló el PID ${pid}`
        };
      }
    }
  }

  return { alive: true, legitimateOwner: true, reason: `Proceso legítimo activo con PID ${pid}` };
}

export interface WorktreeManagerOptions {
  readonly worktreesRoot: string;
  readonly auditLogger?: SecurityAuditLogger;
}

export class WorktreeManager {
  readonly worktreesRoot: string;
  private readonly auditLogger?: SecurityAuditLogger;
  private readonly activeWorktrees = new Map<string, WorktreeMetadata>();
  private readonly inMemoryAllocations = new Set<string>();

  constructor(options: WorktreeManagerOptions) {
    this.worktreesRoot = resolve(options.worktreesRoot);
    this.auditLogger = options.auditLogger;
  }

  async init(): Promise<void> {
    await fs.mkdir(this.worktreesRoot, { recursive: true });
  }

  /**
   * Valida que el path pertenezca estrictamente al directorio de worktrees
   * y que no contenga enlaces simbólicos ni junctions.
   */
  private async assertContainedPath(candidate: string): Promise<string> {
    const realRoot = await fs.realpath(this.worktreesRoot).catch(() => resolve(this.worktreesRoot));
    const resolved = resolve(candidate);
    let realCandidate = resolved;
    try {
      realCandidate = await fs.realpath(resolved);
    } catch {
      try {
        const parentDir = dirname(resolved);
        const realParent = await fs.realpath(parentDir);
        realCandidate = join(realParent, basename(resolved));
      } catch {
        // El directorio padre tampoco existe aún en disco; usar resolved
      }
    }
    const rel = relative(realRoot, realCandidate);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Ruta fuera del directorio de worktrees autorizado: ${candidate}`);
    }
    try {
      const st = await fs.lstat(resolved);
      if (st.isSymbolicLink()) {
        throw new Error(`Rechazado por seguridad: no se permiten enlaces simbólicos en worktrees (${candidate})`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return resolved;
  }

  /**
   * Verifica la propiedad de Grossie sobre el directorio de un worktree
   * mediante el marcador interno `.grossie-worktree.json`.
   */
  async verifyOwnership(worktreePath: string, expectedWorktreeId?: string): Promise<{
    valid: boolean;
    metadata: WorktreeMetadata | null;
    reason?: string;
  }> {
    const markerFile = join(worktreePath, ".grossie-worktree.json");
    try {
      const raw = await fs.readFile(markerFile, "utf8");
      const meta = JSON.parse(raw) as WorktreeMetadata;
      if (!meta || typeof meta !== "object" || !meta.worktreeId) {
        return { valid: false, metadata: null, reason: "Marcador de metadatos corrupto" };
      }
      if (expectedWorktreeId && meta.worktreeId !== expectedWorktreeId) {
        return { valid: false, metadata: meta, reason: `ID de worktree no coincide: esperado ${expectedWorktreeId}, recibido ${meta.worktreeId}` };
      }
      return { valid: true, metadata: meta };
    } catch {
      return { valid: false, metadata: null, reason: "El directorio no contiene el marcador legítimo de Grossie (.grossie-worktree.json)" };
    }
  }

  /**
   * Comprueba el estado del bloqueo `worktree.lock.json`.
   * Garantías de seguridad:
   * 1. Un proceso vivo y legítimo conserva su lock aunque supere el TTL.
   * 2. Un bloqueo vencido no autoriza automáticamente eliminación, rollback ni reutilización.
   * 3. La recuperación exige comprobar fehacientemente que el propietario original ya no controla el recurso.
   */
  private async checkLock(worktreePath: string, _maxLockAgeMs = 3600_000): Promise<{
    locked: boolean;
    stale: boolean;
    activeOwnerAlive: boolean;
    lockInfo: WorktreeLockInfo | null;
    reason?: string;
  }> {
    const lockFile = join(worktreePath, "worktree.lock.json");
    try {
      const raw = await fs.readFile(lockFile, "utf8");
      const lockInfo = JSON.parse(raw) as WorktreeLockInfo;
      if (!lockInfo || typeof lockInfo !== "object" || !lockInfo.pid) {
        return { locked: true, stale: true, activeOwnerAlive: false, lockInfo: null, reason: "Lock file corrupto o incompleto" };
      }

      const ownerStatus = await verifyLockOwner(lockInfo);

      // Regla de oro: Si el propietario sigue vivo y es legítimo, conserva su lock incondicionalmente
      if (ownerStatus.alive && ownerStatus.legitimateOwner) {
        return {
          locked: true,
          stale: false,
          activeOwnerAlive: true,
          lockInfo,
          reason: `Worktree en uso activo por proceso legítimo (PID: ${lockInfo.pid})`
        };
      }

      // Proceso confirmado muerto o PID reciclado
      return {
        locked: true,
        stale: true,
        activeOwnerAlive: false,
        lockInfo,
        reason: ownerStatus.reason || `Proceso propietario (PID ${lockInfo.pid}) inactivo`
      };
    } catch {
      return { locked: false, stale: false, activeOwnerAlive: false, lockInfo: null };
    }
  }

  /**
   * Crea un worktree exclusivo a partir de un commit SHA validado.
   */
  async createWorktree(params: {
    repoRoot: string;
    missionId: string;
    taskId: string;
    runId: string;
    baseSha: string;
    projectId?: string;
  }): Promise<WorktreeMetadata> {
    if (!isSafeIdentifier(params.missionId) || !isSafeIdentifier(params.taskId)) {
      throw new Error("Identificadores de misión o tarea inválidos");
    }

    const repoRoot = resolve(params.repoRoot);
    // 1. Validar que repoRoot es un repositorio Git válido
    const revRoot = await runGitCommand(["rev-parse", "--show-toplevel"], repoRoot);
    if (!revRoot.ok) {
      throw new Error(`El directorio ${repoRoot} no es un repositorio Git válido`);
    }

    // 2. Validar baseSha contra el repositorio
    const cleanSha = params.baseSha.trim();
    const shaCheck = await runGitCommand(["rev-parse", "--verify", `${cleanSha}^{commit}`], repoRoot);
    if (!shaCheck.ok || !shaCheck.stdout.trim()) {
      throw new Error(`El commit base SHA ${cleanSha} no existe o no es un commit válido en el repositorio`);
    }
    const validatedBaseSha = shaCheck.stdout.trim();

    // 3. Resolver y asegurar ruta del worktree
    const worktreeId = `wt-${params.missionId}-${params.taskId}`;
    const candidatePath = join(this.worktreesRoot, worktreeId);
    const worktreePath = await this.assertContainedPath(candidatePath);

    // 4. Bloqueo de asignación para prevenir carreras de concurrencia intra e inter-proceso
    if (this.inMemoryAllocations.has(worktreeId)) {
      throw new Error(
        `EWORKTREE_LOCKED: El worktree ${worktreeId} ya está en proceso de asignación concurrente`
      );
    }
    this.inMemoryAllocations.add(worktreeId);

    const allocLockPath = join(this.worktreesRoot, `${worktreeId}.alloc.lock`);
    let acquiredAllocLock = false;
    try {
      await fs.writeFile(
        allocLockPath,
        JSON.stringify({ pid: process.pid, runId: params.runId, time: Date.now() }),
        { flag: "wx", encoding: "utf8" }
      );
      acquiredAllocLock = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        const allocRaw = await fs.readFile(allocLockPath, "utf8").catch(() => null);
        let allocPid: number | null = null;
        let allocRunId: string | null = null;
        if (allocRaw) {
          try {
            const parsed = JSON.parse(allocRaw);
            allocPid = parsed.pid;
            allocRunId = parsed.runId;
          } catch { /* ignore */ }
        }
        if (allocPid && isProcessAlive(allocPid) && allocRunId !== params.runId) {
          throw new Error(
            `EWORKTREE_LOCKED: El worktree ${worktreeId} está siendo asignado concurrentemente por otra tarea (PID: ${allocPid})`
          );
        }
        // Proceso asignador muerto: limpiar alloc lock obsoleto y reintentar
        await fs.rm(allocLockPath, { force: true }).catch(() => {});
        try {
          await fs.writeFile(
            allocLockPath,
            JSON.stringify({ pid: process.pid, runId: params.runId, time: Date.now() }),
            { flag: "wx", encoding: "utf8" }
          );
          acquiredAllocLock = true;
        } catch {
          throw new Error(
            `EWORKTREE_LOCKED: Conflicto de concurrencia al asignar ${worktreeId}`
          );
        }
      } else {
        throw err;
      }
    }

    try {
      // 5. Control de concurrencia y verificación de bloqueo existente
      const lockStatus = await this.checkLock(worktreePath);
      if (lockStatus.locked && !lockStatus.stale) {
        throw new Error(
          `EWORKTREE_LOCKED: El worktree ${worktreeId} ya está en uso exclusivo por la tarea ${lockStatus.lockInfo?.taskId} (PID: ${lockStatus.lockInfo?.pid})`
        );
      }

      if (lockStatus.locked && lockStatus.stale) {
        // BARRERA DE SEGURIDAD: Verificar propiedad de Grossie antes de cualquier manipulación o rollback
        const ownerCheck = await this.verifyOwnership(worktreePath, worktreeId);
        if (!ownerCheck.valid) {
          throw new Error(
            `EWORKTREE_SECURITY: Rechazado por seguridad al intentar recuperar worktree obsoleto: ${ownerCheck.reason} (${worktreePath})`
          );
        }

        if (this.auditLogger) {
          void this.auditLogger.logEvent({
            missionId: params.missionId,
            taskId: params.taskId,
            runId: params.runId,
            providerId: "system",
            action: "git.worktree",
            policyApplied: "RECOVER_STALE_WORKTREE_LOCK",
            decision: "ALLOW",
            reason: `Recuperación de bloqueo obsoleto en ${worktreeId} (${lockStatus.reason}). Liberando worktree anterior.`,
            details: { staleLock: lockStatus.lockInfo, previousReason: lockStatus.reason }
          });
        }
        await this.rollbackWorktree(worktreeId, { repoRoot, remove: true, reason: "Limpieza de bloqueo obsoleto confirmado" });
      }

      // 6. Crear el worktree con branch dedicado
      const branchName = `grossie/${worktreeId}-${params.runId.slice(0, 8)}`;
      // Eliminar rama previa si existió de una corrida abortada
      await runGitCommand(["branch", "-D", branchName], repoRoot);

      const addRes = await runGitCommand(
        ["worktree", "add", "-b", branchName, worktreePath, validatedBaseSha],
        repoRoot
      );
      if (!addRes.ok) {
        throw new Error(`Fallo al crear Git worktree: ${addRes.stderr || addRes.stdout}`);
      }

      // 7. Escribir marcador de propiedad y metadatos
      const metadata: WorktreeMetadata = {
        worktreeId,
        projectId: params.projectId ?? "grossie",
        missionId: params.missionId,
        taskId: params.taskId,
        runId: params.runId,
        repoRoot,
        worktreePath,
        branchName,
        baseSha: validatedBaseSha,
        createdAt: new Date().toISOString(),
        lockedByPid: process.pid
      };

      const markerFile = join(worktreePath, ".grossie-worktree.json");
      await fs.writeFile(markerFile, JSON.stringify(metadata, null, 2), "utf8");

      // 8. Escribir lock file enriquecido con timestamp de proceso para prevención de PID reuse
      const lockInfo: WorktreeLockInfo = {
        worktreeId,
        missionId: params.missionId,
        taskId: params.taskId,
        runId: params.runId,
        pid: process.pid,
        acquiredAt: metadata.createdAt,
        processStartTime: Date.now() - Math.floor(process.uptime() * 1000),
        ownerToken: randomUUID()
      };
      await fs.writeFile(join(worktreePath, "worktree.lock.json"), JSON.stringify(lockInfo, null, 2), "utf8");

      this.activeWorktrees.set(worktreeId, metadata);

      if (this.auditLogger) {
        void this.auditLogger.logEvent({
          missionId: params.missionId,
          taskId: params.taskId,
          runId: params.runId,
          providerId: "system",
          action: "git.worktree",
          policyApplied: "WORKTREE_ALLOCATION",
          decision: "ALLOW",
          reason: `Worktree asignado exclusivamente en ${worktreePath} desde commit ${validatedBaseSha.slice(0, 8)}`,
          details: { metadata }
        });
      }

      return metadata;
    } finally {
      this.inMemoryAllocations.delete(worktreeId);
      if (acquiredAllocLock) {
        await fs.rm(allocLockPath, { force: true }).catch(() => {});
      }
    }
  }

  /**
   * Rollback local seguro: descarta cambios o elimina el worktree
   * verificando previamente que sea propiedad legítima de Grossie.
   */
  async rollbackWorktree(
    worktreeId: string,
    options: {
      repoRoot?: string;
      remove?: boolean;
      reason?: string;
    } = {}
  ): Promise<boolean> {
    const candidatePath = join(this.worktreesRoot, worktreeId);
    let worktreePath = candidatePath;
    try {
      worktreePath = await this.assertContainedPath(candidatePath);
    } catch {
      return false;
    }

    // Verificar si el directorio existe
    try {
      await fs.access(worktreePath);
    } catch {
      this.activeWorktrees.delete(worktreeId);
      return false;
    }

    // VERIFICACIÓN DE PROPIEDAD: nunca tocar directorios que no tengan el marcador
    const ownerCheck = await this.verifyOwnership(worktreePath, worktreeId);
    if (!ownerCheck.valid) {
      throw new Error(`Rechazado por seguridad: ${ownerCheck.reason} (${worktreePath})`);
    }

    const metadata = ownerCheck.metadata!;
    const effectiveRepo = options.repoRoot || metadata.repoRoot;

    // 1. Descartar cualquier cambio sucio en el worktree preservando marcadores internos
    await runGitCommand(["reset", "--hard", "HEAD"], worktreePath);
    await runGitCommand(["clean", "-fd", "-e", ".grossie-worktree.json", "-e", "worktree.lock.json"], worktreePath);

    // 2. Si se solicita remoción completa
    if (options.remove === true) {
      await runGitCommand(["worktree", "remove", "--force", worktreePath], effectiveRepo);
      await runGitCommand(["worktree", "prune"], effectiveRepo);
      await runGitCommand(["branch", "-D", metadata.branchName], effectiveRepo);

      // Eliminar directorio residual si aún existe
      try {
        await fs.rm(worktreePath, { recursive: true, force: true });
      } catch { /* ignore */ }
      try {
        await fs.rm(join(this.worktreesRoot, `${worktreeId}.alloc.lock`), { force: true });
      } catch { /* ignore */ }
    }

    this.activeWorktrees.delete(worktreeId);

    if (this.auditLogger) {
      void this.auditLogger.logEvent({
        missionId: metadata.missionId,
        taskId: metadata.taskId,
        runId: metadata.runId,
        providerId: "system",
        action: "git.worktree",
        policyApplied: "WORKTREE_ROLLBACK",
        decision: "ALLOW",
        reason: `Rollback ejecutado en ${worktreeId}: ${options.reason || "operación completada"}`,
        details: { worktreeId, removed: options.remove === true }
      });
    }

    return true;
  }

  getWorktree(worktreeId: string): WorktreeMetadata | undefined {
    return this.activeWorktrees.get(worktreeId);
  }
}
