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
import { isAbsolute, join, relative, resolve } from "node:path";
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

export interface WorktreeManagerOptions {
  readonly worktreesRoot: string;
  readonly auditLogger?: SecurityAuditLogger;
}

export class WorktreeManager {
  readonly worktreesRoot: string;
  private readonly auditLogger?: SecurityAuditLogger;
  private readonly activeWorktrees = new Map<string, WorktreeMetadata>();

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
    const rel = relative(realRoot, resolved);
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
   * Comprueba y gestiona el archivo de bloqueo `worktree.lock.json`.
   */
  private async checkLock(worktreePath: string, maxLockAgeMs = 3600_000): Promise<{
    locked: boolean;
    stale: boolean;
    lockInfo: WorktreeLockInfo | null;
  }> {
    const lockFile = join(worktreePath, "worktree.lock.json");
    try {
      const raw = await fs.readFile(lockFile, "utf8");
      const lockInfo = JSON.parse(raw) as WorktreeLockInfo;
      const alive = isProcessAlive(lockInfo.pid);
      if (!alive) {
        return { locked: true, stale: true, lockInfo };
      }
      // m-1 (GROS-15): Protección ante reutilización de PID en sistemas de larga actividad mediante TTL
      const acquiredAtMs = Date.parse(lockInfo.acquiredAt);
      if (!Number.isNaN(acquiredAtMs) && Date.now() - acquiredAtMs > maxLockAgeMs) {
        return { locked: true, stale: true, lockInfo };
      }
      return { locked: true, stale: false, lockInfo };
    } catch {
      return { locked: false, stale: false, lockInfo: null };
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

    // 4. Control de concurrencia y bloqueo existente
    const lockStatus = await this.checkLock(worktreePath);
    if (lockStatus.locked && !lockStatus.stale) {
      throw new Error(
        `EWORKTREE_LOCKED: El worktree ${worktreeId} ya está en uso exclusivo por la tarea ${lockStatus.lockInfo?.taskId} (PID: ${lockStatus.lockInfo?.pid})`
      );
    }

    if (lockStatus.locked && lockStatus.stale) {
      // Recuperar bloqueo obsoleto de proceso anterior
      if (this.auditLogger) {
        void this.auditLogger.logEvent({
          missionId: params.missionId,
          taskId: params.taskId,
          runId: params.runId,
          providerId: "system",
          action: "git.worktree",
          policyApplied: "RECOVER_STALE_WORKTREE_LOCK",
          decision: "ALLOW",
          reason: `Bloqueo obsoleto detectado en ${worktreeId} (PID muerto: ${lockStatus.lockInfo?.pid}). Liberando worktree anterior.`,
          details: { staleLock: lockStatus.lockInfo }
        });
      }
      await this.rollbackWorktree(worktreeId, { repoRoot, remove: true, reason: "Limpieza de bloqueo obsoleto" });
    }

    // 5. Crear el worktree con branch dedicado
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

    // 6. Escribir marcador de propiedad y metadatos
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

    // 7. Escribir lock file
    const lockInfo: WorktreeLockInfo = {
      worktreeId,
      missionId: params.missionId,
      taskId: params.taskId,
      runId: params.runId,
      pid: process.pid,
      acquiredAt: metadata.createdAt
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
