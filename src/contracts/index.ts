import { randomUUID } from "node:crypto";
import type { Agent as LegacyAgent, GrossieState, Task as LegacyTask } from "../domain.ts";
import type {
  ApprovalStatus,
  ErrorCategory,
  PermissionScope,
  Provenance,
  ProviderId,
  RetryPolicy,
  StructuredError
} from "./common.ts";
import type { ContextCheckpoint } from "./memory.ts";
import type { Agent, Task } from "./orchestration.ts";
import type { QuotaSnapshot } from "./provider.ts";

export type * from "./common.ts";
export type * from "./provider.ts";
export type * from "./memory.ts";
export type * from "./orchestration.ts";

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 2,
  backoffMs: 2_000,
  retryOnCategories: ["timeout", "process", "provider-unavailable"],
  allowProviderFallback: true
};

/** Crea un QuotaSnapshot honesto cuando el proveedor no expone cuota verificable. */
export function createUnknownQuota(providerId: ProviderId, sampledAt = new Date().toISOString()): QuotaSnapshot {
  return {
    providerId, status: "unknown", confidence: "unknown",
    remaining: null, limit: null, unit: null, resetAt: null, source: null, sampledAt
  };
}

/** Construye un error estructurado normalizado con clasificación de reintento. */
export function createStructuredError(params: {
  code: string;
  category: ErrorCategory;
  message: string;
  retryable?: boolean;
  providerId?: ProviderId | null;
  runId?: string | null;
  details?: Record<string, unknown>;
}): StructuredError {
  const retryable = params.retryable ?? DEFAULT_RETRY_POLICY.retryOnCategories.includes(params.category);
  return {
    code: params.code, category: params.category, message: params.message, retryable,
    providerId: params.providerId ?? null, runId: params.runId ?? null,
    occurredAt: new Date().toISOString(),
    ...(params.details ? { details: params.details } : {})
  };
}

/** Verifica permisos del agente y exige aprobación humana para cualquier alcance de escritura o ejecución. */
export function canExecuteWithPermissions(
  agent: Pick<Agent, "permissions">,
  requested: PermissionScope[],
  approvalStatus: ApprovalStatus
): { allowed: boolean; reason: string | null } {
  for (const scope of requested) {
    if (!agent.permissions.includes(scope)) return { allowed: false, reason: `El agente no posee el permiso requerido: ${scope}` };
    if (scope !== "read-only" && approvalStatus !== "approved") return { allowed: false, reason: `El alcance '${scope}' requiere aprobación humana explícita` };
  }
  return { allowed: true, reason: null };
}

/** Determina si una tarea fallida o interrumpida puede reintentarse de forma segura. */
export function canRetryTask(task: Pick<Task, "status" | "attempt" | "retryPolicy" | "structuredError">): boolean {
  if (task.status !== "failed" && task.status !== "interrupted") return false;
  if (task.attempt >= task.retryPolicy.maxAttempts) return false;
  if (!task.structuredError) return true;
  return task.structuredError.retryable && task.retryPolicy.retryOnCategories.includes(task.structuredError.category);
}

/** Adapta un agente de v0.1 (`domain.ts`) al contrato de arquitectura sin alterar el estado existente. */
export function toContractAgent(legacy: LegacyAgent): Agent {
  return {
    id: legacy.id, name: legacy.name, role: legacy.role, providerId: legacy.engine,
    preferredModel: legacy.preferredModel, permissions: ["read-only"],
    approvalRequiredFor: ["workspace-write", "git-merge", "external-command", "mcp-tool-call", "memory-promotion"],
    enabled: legacy.enabled, visual: legacy.visual
  };
}

/** Adapta una tarea de v0.1 (`domain.ts`) al contrato extendido sin simular el modelo efectivo. */
export function toContractTask(legacy: LegacyTask): Task {
  return {
    id: legacy.id, missionId: legacy.missionId, title: legacy.title, instructions: legacy.instructions,
    agentId: legacy.agentId, providerId: legacy.engine, requestedModel: null, effectiveModel: null, modelVerified: false,
    dependsOn: [...legacy.dependsOn], permissions: ["read-only"], approvalStatus: "not-required",
    status: legacy.status, attempt: legacy.status === "pending" ? 0 : 1, retryPolicy: { ...DEFAULT_RETRY_POLICY },
    timeoutMs: 300_000, worktreePath: null, output: legacy.output,
    structuredError: legacy.error ? createStructuredError({ code: "LEGACY_TASK_ERROR", category: "process", message: legacy.error, providerId: legacy.engine }) : null,
    checkpointId: null, verificationId: null, createdAt: legacy.createdAt, startedAt: null, finishedAt: legacy.finishedAt
  };
}

/** Genera un ContextCheckpoint portable a partir del estado actual separando memoria aprobada de salidas IA. */
export function buildCheckpointFromState(
  state: GrossieState,
  missionId: string,
  options?: { baseGitSha?: string | null; headGitSha?: string | null; modifiedFiles?: string[] }
): ContextCheckpoint {
  const mission = state.missions.find(m => m.id === missionId);
  if (!mission) throw new Error(`Misión inexistente: ${missionId}`);
  const project = state.projects.find(p => p.id === mission.projectId);
  if (!project) throw new Error(`Proyecto inexistente: ${mission.projectId}`);
  const now = new Date().toISOString();
  const missionTasks = state.tasks.filter(t => t.missionId === missionId);
  const provenance: Provenance = { sourceType: "system", producerId: "grossie-checkpoint-builder", providerId: null, effectiveModel: null, trust: "user-approved", recordedAt: now };
  return {
    id: randomUUID(), schemaVersion: 1, projectId: project.id, missionId: mission.id, missionObjective: mission.objective,
    createdAt: now, baseGitSha: options?.baseGitSha ?? null, headGitSha: options?.headGitSha ?? null,
    worktreePath: null, modifiedFiles: options?.modifiedFiles ?? [],
    approvedDecisions: project.memory ? [project.memory] : [],
    taskSummaries: missionTasks.map(t => ({
      taskId: t.id, title: t.title, agentId: t.agentId, status: t.status, summary: t.output.slice(0, 2400),
      provenance: { sourceType: "agent", producerId: t.agentId, providerId: t.engine, effectiveModel: null, trust: "untrusted-ai-output", recordedAt: t.finishedAt ?? t.createdAt },
      error: t.error ? createStructuredError({ code: "TASK_ERROR", category: "process", message: t.error, providerId: t.engine }) : null
    })),
    pendingTaskIds: missionTasks.filter(t => t.status !== "completed").map(t => t.id),
    verificationPassed: null,
    nextRecommendedAction: missionTasks.find(t => t.status === "pending")?.title ?? "Revisar resultados de la misión",
    provenance
  };
}
