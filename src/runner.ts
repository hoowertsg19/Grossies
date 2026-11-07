import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Engine, Task } from "./domain.ts";
import { Store } from "./store.ts";
import { buildContext } from "./context.ts";
import { canStart } from "./planner.ts";
import type { ProviderAdapter } from "./contracts/provider.ts";
import { CodexAdapter } from "./adapters/codex.ts";
import { OpenCodeAdapter } from "./adapters/opencode.ts";

interface LiveRunEntry {
  runId: string;
  controller: AbortController;
  adapter: ProviderAdapter;
}

export interface RunnerAdapters {
  codex?: ProviderAdapter;
  opencode?: ProviderAdapter;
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

async function executeWithEngine(
  store: Store,
  taskId: string,
  expectedEngine: Exclude<Engine, "manual"> | null,
  adapters: RunnerAdapters = {}
): Promise<void> {
  if (liveRuns.has(taskId)) {
    throw new Error("La tarea ya está en ejecución");
  }

  const snap = store.snapshot();
  const initialTask = snap.tasks.find(t => t.id === taskId);
  const engine: Exclude<Engine, "manual"> = expectedEngine
    ?? (initialTask?.engine === "opencode" ? "opencode" : "codex");

  const providerLabel = engine === "opencode" ? "OpenCode" : "Codex";
  const adapter: ProviderAdapter = engine === "opencode"
    ? (adapters.opencode ?? new OpenCodeAdapter({ logDir: join(store.home, "logs") }))
    : (adapters.codex ?? new CodexAdapter({ logDir: join(store.home, "logs") }));

  const runId = randomUUID();
  const controller = new AbortController();
  liveRuns.set(taskId, { runId, controller, adapter });

  let task!: Task;
  let prompt = "";
  let workspace = "";
  let projectId = "";
  let requestedModel: string | null = null;

  try {
    await store.change(s => {
      const found = s.tasks.find(t => t.id === taskId);
      if (
        !found ||
        (expectedEngine ? found.engine !== expectedEngine : (found.engine !== "codex" && found.engine !== "opencode")) ||
        !canStart(found, s.tasks)
      ) {
        throw new Error(`Tarea no habilitada para ejecución en ${providerLabel}`);
      }
      const mission = s.missions.find(m => m.id === found.missionId);
      const project = s.projects.find(p => p.id === mission?.projectId);
      if (!mission || !project) {
        throw new Error("Proyecto o misión inexistente");
      }
      const agent = s.agents.find(a => a.id === found.agentId);
      task = structuredClone(found);
      projectId = project.id;
      workspace = project.workspace;
      requestedModel = agent?.preferredModel ?? null;
      prompt = buildContext(s, found);
      found.status = "running";
      found.error = null;
      store.event(s, "task.started", `${providerLabel} inició análisis en solo lectura: ${found.title}`, found.id);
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
        requestedModel,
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
        finalError = ev.error?.message || ev.message || `Error en ejecución de ${providerLabel}`;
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

export async function executeCodex(
  store: Store,
  taskId: string,
  customAdapter?: ProviderAdapter
): Promise<void> {
  return executeWithEngine(store, taskId, "codex", { codex: customAdapter });
}

export async function executeOpenCode(
  store: Store,
  taskId: string,
  customAdapter?: ProviderAdapter
): Promise<void> {
  return executeWithEngine(store, taskId, "opencode", { opencode: customAdapter });
}

export async function executeTask(
  store: Store,
  taskId: string,
  adapters: RunnerAdapters = {}
): Promise<void> {
  return executeWithEngine(store, taskId, null, adapters);
}
