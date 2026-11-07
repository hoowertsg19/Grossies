import { randomUUID } from "node:crypto";
import type { Agent as LegacyAgent, GrossieState, Task as LegacyTask } from "../domain.ts";
import type { Provenance, TaskStatus } from "./common.ts";
import type { CheckpointTaskSummary, CheckpointTestResult, CheckpointWorkspaceStatus, ContextCheckpoint } from "./memory.ts";
import type { Agent, Task } from "./orchestration.ts";
import { createStructuredError, DEFAULT_RETRY_POLICY } from "./validators.ts";

/** Adapta un agente de v0.1 (`domain.ts`) al contrato de arquitectura sin alterar el estado existente. */
export function toContractAgent(legacy: LegacyAgent): Agent {
  return {
    id: legacy.id,
    name: legacy.name,
    role: legacy.role,
    providerId: legacy.engine,
    preferredModel: legacy.preferredModel,
    permissions: ["read-only"],
    approvalRequiredFor: ["workspace-write", "git-merge", "external-command", "mcp-tool-call", "memory-promotion"],
    enabled: legacy.enabled,
    visual: legacy.visual
  };
}

/** Adapta una tarea de v0.1 (`domain.ts`) al contrato extendido sin simular el modelo efectivo. */
export function toContractTask(legacy: LegacyTask): Task {
  return {
    id: legacy.id,
    missionId: legacy.missionId,
    title: legacy.title,
    instructions: legacy.instructions,
    agentId: legacy.agentId,
    providerId: legacy.engine,
    requestedModel: null,
    effectiveModel: null,
    modelVerified: false,
    dependsOn: [...legacy.dependsOn],
    permissions: ["read-only"],
    approvalStatus: "not-required",
    status: legacy.status,
    attempt: legacy.status === "pending" ? 0 : 1,
    retryPolicy: { ...DEFAULT_RETRY_POLICY },
    timeoutMs: 300_000,
    worktreePath: null,
    output: legacy.output,
    structuredError: legacy.error
      ? createStructuredError({ code: "LEGACY_TASK_ERROR", category: "process", message: legacy.error, providerId: legacy.engine })
      : null,
    checkpointId: null,
    verificationId: null,
    createdAt: legacy.createdAt,
    startedAt: null,
    finishedAt: legacy.finishedAt
  };
}

/** Construye el resumen individual de una tarea para el checkpoint sin asignar procedencia IA a salidas vacías. */
export function summarizeCheckpointTask(
  t: Pick<LegacyTask, "id" | "title" | "agentId" | "engine" | "output" | "error" | "createdAt" | "finishedAt"> & {
    status: TaskStatus;
    dependsOn?: string[];
    requestedModel?: string | null;
    effectiveModel?: string | null;
    modelVerified?: boolean;
  }
): CheckpointTaskSummary {
  const trimmed = t.output.trim();
  const hasOutput = trimmed.length > 0;
  return {
    taskId: t.id,
    title: t.title,
    agentId: t.agentId,
    status: t.status,
    hasOutput,
    summary: hasOutput ? trimmed.slice(0, 2400) : "",
    provenance: hasOutput
      ? {
          sourceType: "agent",
          producerId: t.agentId,
          providerId: t.engine,
          effectiveModel: t.effectiveModel ?? null,
          trust: "untrusted-ai-output",
          recordedAt: t.finishedAt ?? t.createdAt
        }
      : null,
    error: t.error
      ? createStructuredError({ code: "TASK_ERROR", category: "process", message: t.error, providerId: t.engine })
      : null,
    ...(t.dependsOn ? { dependsOn: [...t.dependsOn] } : {}),
    ...(t.requestedModel !== undefined ? { requestedModel: t.requestedModel } : {}),
    ...(t.effectiveModel !== undefined ? { effectiveModel: t.effectiveModel } : {}),
    ...(t.modelVerified !== undefined ? { modelVerified: t.modelVerified } : {})
  };
}

/**
 * Genera un ContextCheckpoint portable a partir del estado actual.
 * - `pendingTaskIds` contiene únicamente tareas en estado `pending` (excluye `failed`, `running`, `interrupted`, etc.).
 * - No asigna `untrusted-ai-output` a tareas sin salida (`hasOutput: false`, `provenance: null`).
 */
export function buildCheckpointFromState(
  state: GrossieState,
  missionId: string,
  options?: {
    baseGitSha?: string | null;
    headGitSha?: string | null;
    modifiedFiles?: string[];
    testResults?: CheckpointTestResult[];
    workspaceStatus?: CheckpointWorkspaceStatus | null;
    verificationPassed?: boolean | null;
  }
): ContextCheckpoint {
  const mission = state.missions.find(m => m.id === missionId);
  if (!mission) throw new Error(`Misión inexistente: ${missionId}`);
  const project = state.projects.find(p => p.id === mission.projectId);
  if (!project) throw new Error(`Proyecto inexistente: ${mission.projectId}`);
  const now = new Date().toISOString();
  const missionTasks = state.tasks.filter(t => t.missionId === missionId);
  const provenance: Provenance = {
    sourceType: "system",
    producerId: "grossie-checkpoint-builder",
    providerId: null,
    effectiveModel: null,
    trust: "user-approved",
    recordedAt: now
  };
  const requiresAttention = missionTasks.find(t => t.status === "interrupted" || t.status === "failed");
  const nextPending = missionTasks.find(t => t.status === "pending");
  const nextRecommendedAction = requiresAttention
    ? `Supervisar tarea ${requiresAttention.status}: ${requiresAttention.title}`
    : nextPending?.title ?? "Revisar resultados de la misión";

  // M-3: verificationPassed nunca puede ser true sin evidencia verificable en testResults.
  const hasTestResults = Array.isArray(options?.testResults) && options.testResults.length > 0;
  const verificationPassed = hasTestResults
    ? options!.testResults!.every(r => r.passed === true)
    : (options?.verificationPassed === false ? false : null);

  return {
    id: randomUUID(),
    schemaVersion: 1,
    projectId: project.id,
    missionId: mission.id,
    missionObjective: mission.objective,
    createdAt: now,
    baseGitSha: options?.baseGitSha ?? null,
    headGitSha: options?.headGitSha ?? null,
    worktreePath: null,
    modifiedFiles: options?.modifiedFiles ?? [],
    approvedDecisions: project.memory ? [project.memory] : [],
    taskSummaries: missionTasks.map(t => summarizeCheckpointTask(t)),
    pendingTaskIds: missionTasks.filter(t => t.status === "pending").map(t => t.id),
    verificationPassed,
    ...(options?.testResults ? { testResults: options.testResults } : {}),
    ...(options?.workspaceStatus !== undefined ? { workspaceStatus: options.workspaceStatus } : {}),
    nextRecommendedAction,
    provenance
  };
}
