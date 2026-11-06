import { promises as fs } from "node:fs";
import { resolve, join } from "node:path";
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
  validateCheckpoint
} from "./handoff.ts";
import { redactDeep, redactSecrets } from "./adapters/redaction.ts";

export class Store implements MemoryStore {
  private file: string;
  readonly home: string;
  private workspace: string;
  private data: GrossieState | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private checkpointsDir: string;

  constructor(home: string, workspace: string) {
    this.home = home;
    this.workspace = workspace;
    this.file = join(home, "state.json");
    this.checkpointsDir = join(home, "checkpoints");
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
      const parsed = JSON.parse(raw) as GrossieState;
      if (!parsed || typeof parsed !== "object" || parsed.version !== 1 || !Array.isArray(parsed.projects)) {
        throw new Error(`Esquema incompatible o estructura inválida en ${this.file}`);
      }
      this.data = parsed;
      this.data.memoryEntries = Array.isArray(this.data.memoryEntries) ? this.data.memoryEntries : [];
      this.data.checkpoints = Array.isArray(this.data.checkpoints) ? this.data.checkpoints : [];
    } catch (e: unknown) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        this.data = this.createDefaultState();
        await this.save();
      } else {
        // Datos corruptos o esquema incompatible: NO se destruye la información, se respalda
        const backupFile = `${this.file}.corrupt.${Date.now()}.bak`;
        try {
          await fs.copyFile(this.file, backupFile);
        } catch { /* ignore */ }
        this.data = this.createDefaultState();
        await this.save();
        this.event(
          this.data,
          "system.recovery",
          `Archivo corrupto preservado en ${backupFile}. Se restauró un estado base seguro.`
        );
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

  private async atomicWrite(targetPath: string, content: string): Promise<void> {
    const tmp = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, content, "utf8");
    try {
      await fs.rename(tmp, targetPath);
    } catch {
      try {
        await fs.unlink(targetPath);
      } catch { /* ignore */ }
      await fs.rename(tmp, targetPath);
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
    const all = this.data?.memoryEntries || [];
    return all.filter(m => m.projectId === projectId && m.provenance.trust === "user-approved");
  }

  async appendMemoryEntry(entry: MemoryEntry): Promise<void> {
    const safeEntry = redactDeep(entry);
    await this.change(s => {
      s.memoryEntries = s.memoryEntries || [];
      s.memoryEntries.push(safeEntry);
      if (safeEntry.provenance.trust === "user-approved") {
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
      createdEntry = {
        id: randomUUID(),
        projectId: project.id,
        missionId: mission.id,
        taskId: task.id,
        category,
        title: task.title,
        content,
        provenance: {
          sourceType: "user",
          producerId: approvedBy,
          providerId: null,
          effectiveModel: null,
          trust: "user-approved",
          recordedAt: new Date().toISOString()
        },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      s.memoryEntries = s.memoryEntries || [];
      s.memoryEntries.push(createdEntry);

      const note = `\n\n[${new Date().toISOString().slice(0, 10)}] ${task.title}\n${content.slice(0, 1200)}`;
      if (project.memory.length + note.length <= 12000) {
        project.memory += note;
      }
      this.event(s, "memory.updated", `Hallazgo promovido por usuario: ${task.title}`, task.id);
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
      await fs.mkdir(this.checkpointsDir, { recursive: true });
      const cpFile = join(this.checkpointsDir, `${safeCheckpoint.id}.json`);
      const latestFile = join(this.checkpointsDir, `latest-${safeCheckpoint.missionId}.json`);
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
    if (this.data?.checkpoints) {
      const matches = this.data.checkpoints
        .filter(c => c.missionId === missionId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      if (matches.length > 0) return structuredClone(matches[0]);
    }

    try {
      const latestFile = join(this.checkpointsDir, `latest-${missionId}.json`);
      const raw = await fs.readFile(latestFile, "utf8");
      const parsed = JSON.parse(raw) as ContextCheckpoint;
      return validateCheckpoint(parsed).valid ? parsed : null;
    } catch {
      return null;
    }
  }

  async getCheckpoint(checkpointId: string): Promise<ContextCheckpoint | null> {
    if (this.data?.checkpoints) {
      const found = this.data.checkpoints.find(c => c.id === checkpointId);
      if (found) return structuredClone(found);
    }

    try {
      const cpFile = join(this.checkpointsDir, `${checkpointId}.json`);
      const raw = await fs.readFile(cpFile, "utf8");
      const parsed = JSON.parse(raw) as ContextCheckpoint;
      return validateCheckpoint(parsed).valid ? parsed : null;
    } catch {
      return null;
    }
  }

  async exportCheckpointMarkdown(checkpointId: string): Promise<string> {
    const cp = await this.getCheckpoint(checkpointId) ?? await this.getLatestCheckpoint(checkpointId);
    if (!cp) throw new Error(`Checkpoint inexistente: ${checkpointId}`);
    const memory = await this.getApprovedMemory(cp.projectId);
    return formatHandoffMarkdown(cp, memory);
  }

  async exportCheckpointJson(checkpointId: string): Promise<string> {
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
    }
  ): Promise<ContextCheckpoint> {
    const git = await inspectGitState(this.workspace);
    const snap = this.snapshot();
    const cp = buildCheckpointFromState(snap, missionId, {
      baseGitSha: options?.baseGitSha ?? git.baseGitSha,
      headGitSha: options?.headGitSha ?? git.headGitSha,
      modifiedFiles: options?.modifiedFiles ?? git.modifiedFiles,
      testResults: options?.testResults,
      workspaceStatus: {
        clean: git.clean,
        untrackedFiles: [],
        modifiedFiles: git.modifiedFiles
      },
      verificationPassed: options?.verificationPassed
    });

    await this.saveCheckpoint(cp);
    return cp;
  }
}

export { Store as PersistentMemoryStore };
