import type {
  ApprovalStatus,
  ErrorCategory,
  PermissionScope,
  ProviderId,
  RetryPolicy,
  StructuredError
} from "./common.ts";
import type { Agent, Task } from "./orchestration.ts";
import type { QuotaSnapshot } from "./provider.ts";

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 2,
  backoffMs: 2_000,
  retryOnCategories: ["timeout", "process", "provider-unavailable"],
  allowProviderFallback: true
};

/** Crea un QuotaSnapshot honesto cuando el proveedor no expone cuota verificable. */
export function createUnknownQuota(providerId: ProviderId, sampledAt = new Date().toISOString()): QuotaSnapshot {
  return {
    providerId,
    status: "unknown",
    confidence: "unknown",
    remaining: null,
    limit: null,
    unit: null,
    resetAt: null,
    source: null,
    sampledAt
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
    code: params.code,
    category: params.category,
    message: params.message,
    retryable,
    providerId: params.providerId ?? null,
    runId: params.runId ?? null,
    occurredAt: new Date().toISOString(),
    ...(params.details ? { details: params.details } : {})
  };
}

/**
 * Verifica permisos del agente y exige aprobación humana para cualquier alcance de escritura o ejecución.
 * Rechaza listas de permisos vacías (`requested: []`) para impedir ejecuciones autorizadas por omisión.
 */
export function canExecuteWithPermissions(
  agent: Pick<Agent, "permissions">,
  requested: PermissionScope[],
  approvalStatus: ApprovalStatus
): { allowed: boolean; reason: string | null } {
  if (requested.length === 0) {
    return { allowed: false, reason: "Se requiere declarar al menos un permiso explícito para ejecutar" };
  }
  for (const scope of requested) {
    if (!agent.permissions.includes(scope)) {
      return { allowed: false, reason: `El agente no posee el permiso requerido: ${scope}` };
    }
    if (scope !== "read-only" && approvalStatus !== "approved") {
      return { allowed: false, reason: `El alcance '${scope}' requiere aprobación humana explícita` };
    }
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
