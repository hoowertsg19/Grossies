/**
 * Contratos transversales de estados, seguridad, permisos, aprobación humana,
 * procedencia (provenance), errores estructurados y políticas de reintento.
 *
 * Se evita el uso de `enum` para mantener compatibilidad directa con
 * `node --experimental-strip-types`.
 */

/** Proveedores conocidos más extensión abierta para futuros adaptadores. */
export type ProviderId = "codex" | "opencode" | "google-gemini" | "manual" | (string & {});

/**
 * Definición canónica única del ciclo de vida de una tarea en Grossie.
 * Compartida entre orquestación, memoria y checkpoints para evitar desalineaciones.
 */
export type TaskStatus =
  | "pending"
  | "awaiting-approval"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled";

/**
 * Permisos granulares asignables a un agente o ejecución.
 * Por diseño de seguridad (principio de privilegio mínimo), toda tarea
 * comienza en `read-only` salvo autorización explícita.
 */
export type PermissionScope =
  | "read-only"
  | "workspace-write"
  | "git-worktree"
  | "command-exec"
  | "network-read"
  | "mcp-connect";

/** Acciones sensibles que requieren aprobación humana antes de proceder. */
export type ApprovalActionType =
  | "workspace-write"
  | "git-merge"
  | "external-command"
  | "mcp-tool-call"
  | "provider-escalation"
  | "memory-promotion";

export type ApprovalStatus = "not-required" | "pending" | "approved" | "rejected";

/**
 * Solicitud explícita de autorización humana (Human-in-the-loop) antes de
 * permitir escrituras en código, ejecución de comandos o promoción a memoria.
 */
export interface ApprovalRequest {
  id: string;
  taskId: string;
  missionId: string;
  agentId: string;
  action: ApprovalActionType;
  summary: string;
  targetPaths?: string[];
  status: ApprovalStatus;
  requestedAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  reason: string | null;
}

/**
 * Nivel de confianza del origen de un dato para prevenir contaminación de
 * memoria o prompt injection entre agentes.
 */
export type ProvenanceTrust =
  | "user-approved"
  | "verified-check"
  | "untrusted-ai-output";

/**
 * Trazabilidad de quién o qué produjo un artefacto, hallazgo o checkpoint.
 */
export interface Provenance {
  sourceType: "user" | "agent" | "verifier" | "system";
  producerId: string;
  providerId: ProviderId | null;
  effectiveModel: string | null;
  trust: ProvenanceTrust;
  recordedAt: string;
}

export type ErrorCategory =
  | "auth"
  | "quota"
  | "timeout"
  | "cancelled"
  | "process"
  | "validation"
  | "permission"
  | "provider-unavailable"
  | "internal";

/**
 * Error estructurado que permite al Orchestrator y al Router Senior decidir
 * si debe reintentar, cambiar de proveedor por cuota, o pedir intervención.
 */
export interface StructuredError {
  code: string;
  category: ErrorCategory;
  message: string;
  retryable: boolean;
  providerId: ProviderId | null;
  runId: string | null;
  occurredAt: string;
  details?: Record<string, unknown>;
}

/**
 * Política para reintentos seguros e idempotentes sin consumir cuota en bucle.
 */
export interface RetryPolicy {
  maxAttempts: number;
  backoffMs: number;
  retryOnCategories: ErrorCategory[];
  allowProviderFallback: boolean;
}
