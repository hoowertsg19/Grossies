import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Engine, Task } from "./domain.ts";
import { Store } from "./store.ts";
import { buildContext } from "./context.ts";
import { canStart } from "./planner.ts";
import type { ProviderAdapter } from "./contracts/provider.ts";
import { CodexAdapter } from "./adapters/codex.ts";
import { OpenCodeAdapter } from "./adapters/opencode.ts";
import { PolicyEngine } from "./security/index.ts";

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
  let policyBlocked = false;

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
      requestedModel = found.requestedModel ?? agent?.preferredModel ?? null;

      // GROS-20: Evaluación preventiva mediante motor de políticas de seguridad
      const taskPermissions = found.permissions ?? ["read-only"];
      const requireNoShell = Boolean(found.requireNoShell);
      const policyCheck = PolicyEngine.evaluateTaskExecution({
        taskId: found.id,
        missionId: found.missionId,
        providerId: engine,
        permissions: taskPermissions,
        workspace: project.workspace,
        requireNoShell,
        approvalStatus: "not-required"
      });

      if (policyCheck.decision !== "ALLOW") {
        policyBlocked = true;
        found.status = "failed";
        found.error = policyCheck.reason;
        found.finishedAt = new Date().toISOString();
        store.event(s, "task.failed", `Política de seguridad (${policyCheck.decision}): ${policyCheck.reason}`, found.id);
        void store.securityAudit.logEvent({
          missionId: found.missionId,
          taskId: found.id,
          runId,
          providerId: engine,
          requestedModel: requestedModel ?? null,
          action: policyCheck.action,
          policyApplied: policyCheck.policyName,
          decision: policyCheck.decision,
          reason: policyCheck.reason,
          details: policyCheck.details
        });
        return;
      }

      prompt = buildContext(s, found);
      found.status = "running";
      found.error = null;
      store.event(s, "task.started", `${providerLabel} inició análisis en solo lectura: ${found.title}`, found.id);
      void store.securityAudit.logEvent({
        missionId: found.missionId,
        taskId: found.id,
        runId,
        providerId: engine,
        requestedModel: requestedModel ?? null,
        action: policyCheck.action,
        policyApplied: policyCheck.policyName,
        decision: "ALLOW",
        reason: policyCheck.reason,
        details: { workspace: project.workspace, permissions: taskPermissions }
      });
    });
  } catch (err) {
    liveRuns.delete(taskId);
    throw err;
  }

  if (policyBlocked) {
    liveRuns.delete(taskId);
    return;
  }

  let finalOutput = "";
  let finalStatus: Task["status"] = "failed";
  let finalError: string | null = null;
  let effectiveModel: string | null = null;
  let sessionId: string | null = null;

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
      if (ev.requestedModel && !requestedModel) {
        requestedModel = ev.requestedModel;
      }
      if (ev.effectiveModel && ev.modelVerified) {
        effectiveModel = ev.effectiveModel;
      }
      if (ev.sessionId) {
        sessionId = ev.sessionId;
      }
      if (ev.finalOutput !== undefined) {
        finalOutput = ev.finalOutput;
      }
      if (ev.kind === "run.tool.called") {
        await store.change(s => {
          store.event(s, "task.progress", ev.message, task.id);
        });
        void store.securityAudit.logEvent({
          missionId: task.missionId,
          taskId: task.id,
          runId,
          providerId: engine,
          requestedModel,
          action: "workspace.read",
          policyApplied: "PERMIT_READONLY_TOOL",
          decision: "ALLOW",
          reason: `Herramienta invocada: ${ev.message}`,
          details: { message: ev.message }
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
    current.requestedModel = requestedModel ?? current.requestedModel ?? null;
    current.effectiveModel = effectiveModel ?? current.effectiveModel ?? null;
    current.sessionId = sessionId ?? current.sessionId ?? null;
    const modelNote = effectiveModel ? ` [modelo: ${effectiveModel}]` : "";
    const sessionNote = sessionId ? ` [sesión: ${sessionId}]` : "";
    const eventKind = finalStatus === "completed"
      ? "task.completed"
      : finalStatus === "interrupted"
        ? "task.cancelled"
        : "task.failed";
    store.event(s, eventKind, `${current.title}: ${current.status}${modelNote}${sessionNote}`, current.id);
  });

  void store.securityAudit.logEvent({
    missionId: task.missionId,
    taskId: task.id,
    runId,
    providerId: engine,
    requestedModel,
    action: "workspace.read",
    policyApplied: "TASK_LIFECYCLE",
    decision: finalStatus === "completed" ? "ALLOW" : "DENY",
    reason: `Tarea finalizada con estado ${finalStatus}${finalError ? `: ${finalError}` : ""}`,
    details: { finalStatus, effectiveModel, finalError, sessionId }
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
