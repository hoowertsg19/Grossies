import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Task } from "./domain.ts";
import { Store } from "./store.ts";
import { buildContext } from "./context.ts";
import { canStart } from "./planner.ts";
import type { ProviderAdapter } from "./contracts/provider.ts";
import { CodexAdapter } from "./adapters/codex.ts";

interface LiveRunEntry {
  runId: string;
  controller: AbortController;
  adapter: ProviderAdapter;
}

const liveRuns = new Map<string, LiveRunEntry>();

export function isRunning(taskId: string): boolean {
  return liveRuns.has(taskId);
}

export async function cancelTask(taskId: string, reason = "Cancelado por el usuario"): Promise<boolean> {
  const entry = liveRuns.get(taskId);
  if (!entry) return false;
  entry.controller.abort(reason);
  await entry.adapter.cancel(entry.runId, reason);
  return true;
}

export async function executeCodex(
  store: Store,
  taskId: string,
  customAdapter?: ProviderAdapter
): Promise<void> {
  if (liveRuns.has(taskId)) {
    throw new Error("La tarea ya está en ejecución");
  }

  const adapter = customAdapter ?? new CodexAdapter({ logDir: join(store.home, "logs") });
  const runId = randomUUID();
  const controller = new AbortController();
  liveRuns.set(taskId, { runId, controller, adapter });

  let task!: Task;
  let prompt = "";
  let workspace = "";
  let projectId = "";

  try {
    await store.change(s => {
      const found = s.tasks.find(t => t.id === taskId);
      if (!found || found.engine !== "codex" || !canStart(found, s.tasks)) {
        throw new Error("Tarea no habilitada para ejecución en Codex");
      }
      const mission = s.missions.find(m => m.id === found.missionId);
      const project = s.projects.find(p => p.id === mission?.projectId);
      if (!mission || !project) {
        throw new Error("Proyecto o misión inexistente");
      }
      task = structuredClone(found);
      projectId = project.id;
      workspace = project.workspace;
      prompt = buildContext(s, found);
      found.status = "running";
      found.error = null;
      store.event(s, "task.started", `Codex inició análisis en solo lectura: ${found.title}`, found.id);
    });
  } catch (err) {
    liveRuns.delete(taskId);
    throw err;
  }

  let finalOutput = "";
  let finalStatus: Task["status"] = "failed";
  let finalError: string | null = null;
  let effectiveModel: string | null = null;

  try {
    for await (const ev of adapter.execute(
      {
        runId,
        taskId: task.id,
        missionId: task.missionId,
        projectId,
        workspace,
        goal: task.title,
        instructions: task.instructions,
        contextPacket: prompt,
        requestedModel: null,
        permissions: ["read-only"],
        timeoutMs: 5 * 60 * 1000
      },
      controller.signal
    )) {
      if (ev.effectiveModel && ev.modelVerified) {
        effectiveModel = ev.effectiveModel;
      }
      if (ev.finalOutput !== undefined) {
        finalOutput = ev.finalOutput;
      }
      if (ev.kind === "run.tool.called") {
        await store.change(s => {
          store.event(s, "task.progress", ev.message, task.id);
        });
      } else if (ev.kind === "run.completed") {
        finalStatus = "completed";
        finalError = null;
      } else if (ev.kind === "run.cancelled") {
        finalStatus = "interrupted";
        finalError = ev.error?.message || ev.message || "Ejecución cancelada";
      } else if (ev.kind === "run.failed") {
        finalStatus = "failed";
        finalError = ev.error?.message || ev.message || "Error en ejecución de Codex";
      }
    }
  } finally {
    liveRuns.delete(taskId);
  }

  await store.change(s => {
    const current = s.tasks.find(t => t.id === taskId);
    if (!current) return;
    current.finishedAt = new Date().toISOString();
    current.output = finalOutput;
    current.status = finalStatus;
    current.error = finalStatus === "completed" ? null : finalError;
    const modelNote = effectiveModel ? ` [modelo: ${effectiveModel}]` : "";
    const eventKind = finalStatus === "completed"
      ? "task.completed"
      : finalStatus === "interrupted"
        ? "task.cancelled"
        : "task.failed";
    store.event(s, eventKind, `${current.title}: ${current.status}${modelNote}`, current.id);
  });
}
