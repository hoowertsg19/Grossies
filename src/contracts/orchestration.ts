import type {
  ApprovalActionType,
  ApprovalRequest,
  ApprovalStatus,
  PermissionScope,
  Provenance,
  ProviderId,
  RetryPolicy,
  StructuredError,
  TaskStatus
} from "./common.ts";
import type { ContextCheckpoint } from "./memory.ts";
import type { ExecutionEvent } from "./provider.ts";

export type { TaskStatus } from "./common.ts";
export type AgentRole = "director" | "scout" | "architect" | "implementer" | "reviewer";

/**
 * Identidad, rol, asignación de proveedor/modelo y permisos de un agente.
 * Los agentes definen responsabilidades operativas; el modelo subyacente puede variar.
 */
export interface Agent {
  id: string;
  name: string;
  role: AgentRole;
  providerId: ProviderId;
  preferredModel: string | null;
  permissions: PermissionScope[];
  approvalRequiredFor: ApprovalActionType[];
  enabled: boolean;
  visual: string;
}

/**
 * Unidad de trabajo atómica dentro del grafo (DAG) de una misión.
 */
export interface Task {
  id: string;
  missionId: string;
  title: string;
  instructions: string;
  agentId: string;
  providerId: ProviderId;
  requestedModel: string | null;
  effectiveModel: string | null;
  modelVerified: boolean;
  dependsOn: string[];
  permissions: PermissionScope[];
  approvalStatus: ApprovalStatus;
  status: TaskStatus;
  attempt: number;
  retryPolicy: RetryPolicy;
  timeoutMs: number;
  worktreePath: string | null;
  output: string;
  structuredError: StructuredError | null;
  checkpointId: string | null;
  verificationId: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export type VerificationKind = "unit-test" | "typecheck" | "lint" | "diff-review" | "acceptance-criteria";

export interface VerificationCheck {
  kind: VerificationKind;
  command: string | null;
  passed: boolean;
  exitCode: number | null;
  durationMs: number;
  summary: string;
}

/**
 * Resultado verificable de calidad y pruebas sobre una tarea o misión.
 */
export interface VerificationResult {
  id: string;
  missionId: string;
  taskId: string | null;
  runId?: string | null;
  gitSha?: string | null;
  passed: boolean;
  checks: VerificationCheck[];
  evaluatedAt: string;
  blockingIssues: string[];
  provenance?: Provenance;
}

/**
 * Coordinador central de misiones, ejecución supervisada, reintentos y checkpoints.
 */
export interface Orchestrator {
  planMission(projectId: string, missionId: string, objective: string): Promise<Task[]>;
  getReadyTasks(missionId: string): Promise<Task[]>;
  requestApproval(request: Omit<ApprovalRequest, "id" | "status" | "requestedAt" | "resolvedAt" | "resolvedBy" | "reason">): Promise<ApprovalRequest>;
  resolveApproval(approvalId: string, approved: boolean, resolvedBy: string, reason?: string): Promise<ApprovalRequest>;
  executeTask(taskId: string, signal?: AbortSignal): AsyncIterable<ExecutionEvent>;
  cancelTask(taskId: string, reason?: string): Promise<void>;
  retryTask(taskId: string): Promise<Task>;
  createCheckpoint(missionId: string): Promise<ContextCheckpoint>;
  verifyTask(taskId: string): Promise<VerificationResult>;
}
