import { promises as fs } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { GrossieState, EventLog } from "./domain.ts";
import { AGENTS } from "./domain.ts";
import type {
  CheckpointTestResult,
  ContextCheckpoint,
  MemoryCategory,
  MemoryEntry,
  MemoryStore
} from "./contracts/index.ts";
import { buildCheckpointFromState } from "./contracts/legacy-bridge.ts";
import {
  formatHandoffJson,
  formatHandoffMarkdown,
  inspectGitState,
  isSafeIdentifier,
  validateCheckpoint,
  validateMemoryEntry,
  type GitRunner
} from "./handoff.ts";
import { redactDeep, redactSecrets } from "./adapters/redaction.ts";
import { validateProjectWorkspace } from "./adapters/process-utils.ts";

const VALID_TASK_STATUSES = new Set([
  "pending",
  "awaiting-approval",
  "running",
  "completed",
  "failed",
  "interrupted",
  "cancelled"
]);

export function validateGrossieState(raw: unknown): { valid: boolean; reason?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, reason: "El estado raíz debe ser un objeto JSON" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    return { valid: false, reason: `Versión de esquema incompatible: ${String(obj.version)}` };
  }
  for (const col of ["agents", "projects", "missions", "tasks", "events"] as const) {
    if (!Array.isArray(obj[col])) {
      return { valid: false, reason: `La colección '${col}' debe ser un arreglo` };
    }
  }
  for (const p of obj.projects as unknown[]) {
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      return { valid: false, reason: "Proyecto inválido en projects" };
    }
    const proj = p as Record<string, unknown>;
    if (
      !isSafeIdentifier(proj.id) ||
      typeof proj.name !== "string" ||
      typeof proj.workspace !== "string" ||
      typeof proj.memory !== "string"
    ) {
      return { valid: false, reason: "Campos obligatorios inválidos en project" };
    }
  }
  for (const m of obj.missions as unknown[]) {
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      return { valid: false, reason: "Misión inválida en missions" };
    }
    const mis = m as Record<string, unknown>;
    if (!isSafeIdentifier(mis.id) || !isSafeIdentifier(mis.projectId) || typeof mis.objective !== "string") {
      return { valid: false, reason: "Campos obligatorios inválidos en mission" };
    }
  }
  for (const t of obj.tasks as unknown[]) {
    if (!t || typeof t !== "object" || Array.isArray(t)) {
      return { valid: false, reason: "Tarea inválida en tasks" };
    }
    const task = t as Record<string, unknown>;
    if (
      !isSafeIdentifier(task.id) ||
      !isSafeIdentifier(task.missionId) ||
      typeof task.title !== "string" ||
      typeof task.status !== "string" ||
      !VALID_TASK_STATUSES.has(task.status) ||
      !Array.isArray(task.dependsOn) ||
      typeof task.output !== "string"
    ) {
      return { valid: false, reason: "Campos obligatorios inválidos en task" };
    }
  }
  if (obj.memoryEntries !== undefined) {
    if (!Array.isArray(obj.memoryEntries)) {
      return { valid: false, reason: "memoryEntries debe ser un arreglo" };
    }
    for (const entry of obj.memoryEntries) {
      const check = validateMemoryEntry(entry);
      if (!check.valid) return { valid: false, reason: `memoryEntries corrupto: ${check.reason}` };
    }
  }
  if (obj.checkpoints !== undefined) {
    if (!Array.isArray(obj.checkpoints)) {
      return { valid: false, reason: "checkpoints debe ser un arreglo" };
    }
    for (const cp of obj.checkpoints) {
      const check = validateCheckpoint(cp);
      if (!check.valid) return { valid: false, reason: `checkpoints corrupto: ${check.reason}` };
    }
  }
  return { valid: true };
}

export class Store implements MemoryStore {
  private file: string;
  readonly home: string;
  private workspace: string;
  private data: GrossieState | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private checkpointsDir: string;

  constructor(home: string, workspace: string) {
    this.home = resolve(home);
    this.workspace = resolve(workspace);
    this.file = join(this.home, "state.json");
    this.checkpointsDir = join(this.home, "checkpoints");
  }

  private createDefaultState(): GrossieState {
    return {
      version: 1,
      agents: AGENTS,
      projects: [{
        id: "grossie",
        name: "Grossie (demo local)",
        workspace: resolve(this.workspace),
        memory: "Grossie es un coordinador de agentes. Priorizar seguridad, verificación y contexto persistente.",
        createdAt: new Date().toISOString()
      }],
      missions: [],
      tasks: [],
      events: [],
      memoryEntries: [],
      checkpoints: []
    };
  }

  async init(): Promise<void> {
    await fs.mkdir(this.home, { recursive: true });
    await fs.mkdir(this.checkpointsDir, { recursive: true });

    try {
      const raw = await fs.readFile(this.file, "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(`JSON inválido en ${this.file}`);
      }
      const check = validateGrossieState(parsed);
      if (!check.valid) {
        throw new Error(`Esquema incompatible o estructura inválida en ${this.file}: ${check.reason}`);
      }
      const validState = parsed as GrossieState;
      this.data = {
        ...validState,
        memoryEntries: Array.isArray(validState.memoryEntries) ? validState.memoryEntries : [],
        checkpoints: Array.isArray(validState.checkpoints) ? validState.checkpoints : []
      };
    } catch (e: unknown) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        this.data = this.createDefaultState();
        await this.save();
      } else {
        // M-1: Respaldar SIEMPRE el archivo corrupto antes de escribir el estado seguro;
        // si falla el respaldo, abortar para no destruir datos del usuario.
        const backupFile = `${this.file}.corrupt.${Date.now()}-${randomUUID().slice(0, 8)}.bak`;
        await fs.copyFile(this.file, backupFile);
        this.data = this.createDefaultState();
        this.event(
          this.data,
          "system.recovery",
          `Archivo corrupto preservado en ${backupFile}. Se restauró un estado base seguro.`
        );
        await this.save();
      }
    }

    // Una caída o reinicio no puede dejar una tarea marcada como running eternamente.
    // Se recuperan como interrupted sin auto-ejecución inmediata.
    let recovered = false;
    const affectedMissions = new Set<string>();
    for (const t of this.data!.tasks) {
      if (t.status === "running") {
        t.status = "interrupted";
        t.error = "Proceso interrumpido; revisar antes de reintentar.";
        recovered = true;
        affectedMissions.add(t.missionId);
      }
    }

    if (recovered) {
      await this.save();
      for (const mId of affectedMissions) {
        try {
          const cp = buildCheckpointFromState(this.snapshot(), mId);
          await this.saveCheckpoint(cp);
        } catch { /* ignore */ }
      }
    }
  }

  snapshot(): GrossieState {
    return structuredClone(this.data!);
  }

  async change(fn: (s: GrossieState) => void | Promise<void>): Promise<GrossieState> {
    const p = this.queue.then(async () => {
      await fn(this.data!);
      this.data!.events = this.data!.events.slice(-150);
      await this.save();
      return this.snapshot();
    });
    this.queue = p.catch(() => {});
    return p;
  }

  /**
   * C-1: Verifica que `targetPath` permanezca estrictamente dentro del directorio raíz `baseDir`
   * (resolviendo `realpath` de `baseDir` y del directorio padre) y rechaza enlaces simbólicos
   * o junctions tanto en el directorio contenedor como en el archivo destino.
   */
  private async assertContainedTarget(baseDir: string, targetPath: string): Promise<string> {
    const realBase = await fs.realpath(baseDir);
    const resolvedTarget = resolve(targetPath);
    const rel = relative(resolve(baseDir), resolvedTarget);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Rechazado por seguridad: ruta fuera del directorio autorizado (${targetPath})`);
    }
    const parentDir = dirname(resolvedTarget);
    const parentStat = await fs.lstat(parentDir);
    if (parentStat.isSymbolicLink()) {
      throw new Error(`Rechazado por seguridad: el directorio contenedor es un enlace simbólico o junction (${parentDir})`);
    }
    const realParent = await fs.realpath(parentDir);
    const parentRel = relative(realBase, realParent);
    if (parentRel.startsWith("..") || isAbsolute(parentRel)) {
      throw new Error(`Rechazado por seguridad: el directorio real escapa del directorio autorizado (${parentDir})`);
    }
    try {
      const st = await fs.lstat(resolvedTarget);
      if (st.isSymbolicLink()) {
        throw new Error(`Rechazado por seguridad: no se permite escribir ni leer a través de enlaces simbólicos (${targetPath})`);
      }
      const realTarget = await fs.realpath(resolvedTarget);
      const realRel = relative(realBase, realTarget);
      if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
        throw new Error(`Rechazado por seguridad: el destino real escapa del directorio autorizado (${targetPath})`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return resolvedTarget;
  }

  private async resolveCheckpointFile(fileName: string): Promise<string> {
    if (/[\\/]/.test(fileName) || fileName.includes("..") || fileName.includes("\0")) {
      throw new Error(`Nombre de archivo de checkpoint inválido: ${fileName}`);
    }
    await fs.mkdir(this.checkpointsDir, { recursive: true });
    const candidate = join(this.checkpointsDir, fileName);
    return this.assertContainedTarget(this.home, candidate);
  }

  /**
   * C-1 y m-2: Escritura atómica sin `unlink(targetPath)` destructivo y con limpieza garantizada
   * del archivo temporal `.tmp` en caso de error.
   */
  private async atomicWrite(targetPath: string, content: string): Promise<void> {
    const safeTarget = await this.assertContainedTarget(this.home, targetPath);
    const tmp = `${safeTarget}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, content, "utf8");
    try {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await fs.rename(tmp, safeTarget);
          return;
        } catch (err) {
          lastErr = err;
          await new Promise(r => setTimeout(r, 25 * (attempt + 1)));
        }
      }
      throw lastErr;
    } catch (err) {
      try {
        await fs.unlink(tmp);
      } catch { /* ignore */ }
      throw err;
    }
  }

  private async save(): Promise<void> {
    await this.atomicWrite(this.file, JSON.stringify(this.data, null, 2));
  }

  event(s: GrossieState, kind: string, message: string, taskId?: string): EventLog {
    const ev: EventLog = {
      id: randomUUID(),
      at: new Date().toISOString(),
      kind,
      message: redactSecrets(message),
      ...(taskId ? { taskId } : {})
    };
    s.events.push(ev);
    return ev;
  }

  // --- Implementación de MemoryStore ---

  async getApprovedMemory(projectId: string): Promise<MemoryEntry[]> {
    if (!isSafeIdentifier(projectId)) {
      throw new Error("Identificador de proyecto inválido");
    }
    const all = this.data?.memoryEntries || [];
    return all.filter(
      m => m.projectId === projectId && validateMemoryEntry(m).valid && m.provenance.trust === "user-approved"
    );
  }

  async appendMemoryEntry(entry: MemoryEntry): Promise<void> {
    const check = validateMemoryEntry(entry);
    if (!check.valid) {
      throw new Error(`MemoryEntry inválida: ${check.reason}`);
    }
    const safeEntry = redactDeep(entry);
    await this.change(s => {
      s.memoryEntries = s.memoryEntries || [];
      s.memoryEntries.push(safeEntry);
      if (safeEntry.provenance.trust === "user-approved" && safeEntry.provenance.sourceType === "user") {
        const p = s.projects.find(proj => proj.id === safeEntry.projectId);
        if (p) {
          const note = `\n\n[${safeEntry.category}] ${safeEntry.title}\n${safeEntry.content.slice(0, 1200)}`;
          if (p.memory.length + note.length <= 12000 && !p.memory.includes(safeEntry.title)) {
            p.memory += note;
          }
        }
      }
      this.event(s, "memory.updated", `Memoria actualizada: ${safeEntry.title}`);
    });
  }

  async promoteTaskFinding(
    taskId: string,
    approvedBy: string,
    category: MemoryCategory,
    summary?: string
  ): Promise<MemoryEntry> {
    if (!isSafeIdentifier(taskId)) {
      throw new Error("Identificador de tarea inválido");
    }
    const approver = typeof approvedBy === "string" ? approvedBy.trim() : "";
    if (
      approver.length < 2 ||
      AGENTS.some(a => a.id.toLowerCase() === approver.toLowerCase()) ||
      approver.toLowerCase().startsWith("grossie-")
    ) {
      throw new Error("Se requiere un identificador de aprobador humano válido (no un agente ni el sistema)");
    }

    let createdEntry!: MemoryEntry;

    await this.change(s => {
      const task = s.tasks.find(t => t.id === taskId);
      if (!task || task.status !== "completed" || !task.output) {
        throw new Error("No hay resultado completado aprobado para incorporar a la memoria");
      }
      const mission = s.missions.find(m => m.id === task.missionId);
      const project = s.projects.find(p => p.id === mission?.projectId);
      if (!mission || !project) throw new Error("Misión o proyecto inexistente");

      const content = redactSecrets(summary || task.output).slice(0, 5000);
      const candidateEntry: MemoryEntry = {
        id: randomUUID(),
        projectId: project.id,
        missionId: mission.id,
        taskId: task.id,
        category,
        title: task.title,
        content,
        provenance: {
          sourceType: "user",
          producerId: approver,
          providerId: null,
          effectiveModel: null,
          trust: "user-approved",
          recordedAt: new Date().toISOString()
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      const check = validateMemoryEntry(candidateEntry);
      if (!check.valid) throw new Error(`Fallo al validar entrada promovida: ${check.reason}`);
      createdEntry = candidateEntry;

      s.memoryEntries = s.memoryEntries || [];
      s.memoryEntries.push(createdEntry);

      const note = `\n\n[${new Date().toISOString().slice(0, 10)}] ${task.title}\n${content.slice(0, 1200)}`;
      if (project.memory.length + note.length <= 12000) {
        project.memory += note;
      }
      this.event(s, "memory.updated", `Hallazgo promovido por usuario (${approver}): ${task.title}`, task.id);
    });

    return createdEntry;
  }

  async saveCheckpoint(checkpoint: ContextCheckpoint): Promise<void> {
    const valid = validateCheckpoint(checkpoint);
    if (!valid.valid) {
      throw new Error(`Checkpoint inválido: ${valid.reason}`);
    }

    const safeCheckpoint = redactDeep(checkpoint);
    const p = this.queue.then(async () => {
      const cpFile = await this.resolveCheckpointFile(`${safeCheckpoint.id}.json`);
      const latestFile = await this.resolveCheckpointFile(`latest-${safeCheckpoint.missionId}.json`);
      const payload = JSON.stringify(safeCheckpoint, null, 2);

      await this.atomicWrite(cpFile, payload);
      await this.atomicWrite(latestFile, payload);

      if (this.data) {
        this.data.checkpoints = this.data.checkpoints || [];
        const existingIdx = this.data.checkpoints.findIndex(c => c.id === safeCheckpoint.id);
        if (existingIdx >= 0) {
          this.data.checkpoints[existingIdx] = safeCheckpoint;
        } else {
          this.data.checkpoints.push(safeCheckpoint);
        }
        this.data.checkpoints = this.data.checkpoints.slice(-50);
        this.event(this.data, "checkpoint.saved", `Checkpoint guardado para misión: ${safeCheckpoint.missionObjective.slice(0, 80)}`);
        await this.save();
      }
    });

    this.queue = p.catch(() => {});
    await p;
  }

  async getLatestCheckpoint(missionId: string): Promise<ContextCheckpoint | null> {
    if (!isSafeIdentifier(missionId)) {
      throw new Error("Identificador de misión inválido");
    }

    try {
      const latestFile = await this.resolveCheckpointFile(`latest-${missionId}.json`);
      const raw = await fs.readFile(latestFile, "utf8");
      const parsed = JSON.parse(raw) as ContextCheckpoint;
      if (validateCheckpoint(parsed).valid && parsed.missionId === missionId) {
        return parsed;
      }
    } catch {
      // Fallback a memoria si el archivo aún no existe
    }

    if (this.data?.checkpoints) {
      const matches = this.data.checkpoints
        .filter(c => c.missionId === missionId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      if (matches.length > 0) return structuredClone(matches[0]);
    }
    return null;
  }

  async getCheckpoint(checkpointId: string): Promise<ContextCheckpoint | null> {
    if (!isSafeIdentifier(checkpointId)) {
      throw new Error("Identificador de checkpoint inválido");
    }

    try {
      const cpFile = await this.resolveCheckpointFile(`${checkpointId}.json`);
      const raw = await fs.readFile(cpFile, "utf8");
      const parsed = JSON.parse(raw) as ContextCheckpoint;
      if (validateCheckpoint(parsed).valid && parsed.id === checkpointId) {
        return parsed;
      }
    } catch {
      // Fallback a memoria
    }

    if (this.data?.checkpoints) {
      const found = this.data.checkpoints.find(c => c.id === checkpointId);
      if (found) return structuredClone(found);
    }
    return null;
  }

  async exportCheckpointMarkdown(checkpointId: string): Promise<string> {
    if (!isSafeIdentifier(checkpointId)) {
      throw new Error("Identificador de checkpoint inválido");
    }
    const cp = await this.getCheckpoint(checkpointId) ?? await this.getLatestCheckpoint(checkpointId);
    if (!cp) throw new Error(`Checkpoint inexistente: ${checkpointId}`);
    const memory = await this.getApprovedMemory(cp.projectId);
    return formatHandoffMarkdown(cp, memory);
  }

  async exportCheckpointJson(checkpointId: string): Promise<string> {
    if (!isSafeIdentifier(checkpointId)) {
      throw new Error("Identificador de checkpoint inválido");
    }
    const cp = await this.getCheckpoint(checkpointId) ?? await this.getLatestCheckpoint(checkpointId);
    if (!cp) throw new Error(`Checkpoint inexistente: ${checkpointId}`);
    const memory = await this.getApprovedMemory(cp.projectId);
    return formatHandoffJson(cp, memory);
  }

  async createCheckpointForMission(
    missionId: string,
    options?: {
      baseGitSha?: string | null;
      headGitSha?: string | null;
      testResults?: CheckpointTestResult[];
      modifiedFiles?: string[];
      verificationPassed?: boolean | null;
      gitRunner?: GitRunner;
    }
  ): Promise<ContextCheckpoint> {
    if (!isSafeIdentifier(missionId)) {
      throw new Error("Identificador de misión inválido");
    }
    const snap = this.snapshot();
    const mission = snap.missions.find(m => m.id === missionId);
    if (!mission) throw new Error(`Misión inexistente: ${missionId}`);
    const project = snap.projects.find(p => p.id === mission.projectId);
    if (!project) throw new Error(`Proyecto inexistente: ${mission.projectId}`);

    // M-2: Inspeccionar el workspace real perteneciente al proyecto de la misión (no this.workspace)
    const wsCheck = await validateProjectWorkspace(project.workspace);
    const git = wsCheck.valid
      ? await inspectGitState(wsCheck.resolvedPath, options?.gitRunner)
      : { baseGitSha: null, headGitSha: null, clean: null, modifiedFiles: [], untrackedFiles: [] };

    const cp = buildCheckpointFromState(snap, missionId, {
      baseGitSha: options?.baseGitSha ?? git.baseGitSha,
      headGitSha: options?.headGitSha ?? git.headGitSha,
      modifiedFiles: options?.modifiedFiles ?? git.modifiedFiles,
      testResults: options?.testResults,
      workspaceStatus: {
        clean: git.clean,
        untrackedFiles: git.untrackedFiles,
        modifiedFiles: git.modifiedFiles
      },
      verificationPassed: options?.verificationPassed
    });

    await this.saveCheckpoint(cp);
    return cp;
  }
}

export { Store as PersistentMemoryStore };
