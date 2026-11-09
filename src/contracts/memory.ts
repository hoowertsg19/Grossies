import type { ApprovalActionType, Provenance, StructuredError, TaskStatus } from "./common.ts";

/** Categoría semántica de un registro en la memoria del proyecto. */
export type MemoryCategory =
  | "architecture-decision"
  | "verified-fact"
  | "constraint"
  | "risk"
  | "handoff-note";

/** Evidencia verificable vinculada a una solicitud de aprobación humana resuelta. */
export interface ApprovalReceipt {
  approvalId: string;
  taskId: string;
  missionId: string;
  action: ApprovalActionType;
  status: "approved";
  requestedAt: string;
  resolvedAt: string;
  resolvedBy: string;
}

/**
 * Unidad estructurada de memoria con procedencia explícita.
 * Permite separar conocimiento aprobado por el usuario de hallazgos propuestos por IA.
 */
export interface MemoryEntry {
  id: string;
  projectId: string;
  missionId: string | null;
  taskId: string | null;
  category: MemoryCategory;
  title: string;
  content: string;
  provenance: Provenance;
  approvalId?: string | null;
  approvalReceipt?: ApprovalReceipt | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Resumen de una tarea dentro de un ContextCheckpoint.
 * Reutiliza el tipo canónico `TaskStatus` y distingue tareas sin salida (`hasOutput: false`,
 * `provenance: null`) de aquellas que ya produjeron contenido generado por IA.
 */
export interface CheckpointTaskSummary {
  taskId: string;
  title: string;
  agentId: string;
  status: TaskStatus;
  hasOutput: boolean;
  summary: string;
  provenance: Provenance | null;
  error: StructuredError | null;
  dependsOn?: string[];
  requestedModel?: string | null;
  effectiveModel?: string | null;
  modelVerified?: boolean;
  sessionId?: string | null;
}

/** Resultado verificable de una suite de pruebas ejecutada. */
export interface CheckpointTestResult {
  suite: string;
  passed: boolean;
  details?: string;
  verificationId?: string | null;
  runId?: string | null;
  command?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  evaluatedAt?: string | null;
  provenance?: Provenance | null;
}

/** Estado comprobable del árbol de trabajo de Git. */
export interface CheckpointWorkspaceStatus {
  clean: boolean | null;
  untrackedFiles: string[];
  modifiedFiles: string[];
}

/** Evidencia histórica preservada cuando un checkpoint se recupera tras una interrupción. */
export interface CheckpointHistoricalEvidence {
  fromCheckpointId: string;
  capturedAt: string;
  baseGitSha: string | null;
  headGitSha: string | null;
  modifiedFiles: string[];
  workspaceStatus?: CheckpointWorkspaceStatus | null;
  testResults?: CheckpointTestResult[];
  verificationPassed?: boolean | null;
  provenance: Provenance;
}

/**
 * Instantánea portable del estado de una misión para recuperación tras caídas
 * y traspaso limpio entre proveedores distintos (p. ej. Codex -> OpenCode) sin
 * necesidad de reexplicar el proyecto manualmente.
 */
export interface ContextCheckpoint {
  id: string;
  schemaVersion: 1;
  projectId: string;
  missionId: string;
  missionObjective: string;
  createdAt: string;
  previousCheckpointId?: string | null;
  recoveredFromCheckpointAt?: string | null;
  baseGitSha: string | null;
  headGitSha: string | null;
  worktreePath: string | null;
  modifiedFiles: string[];
  approvedDecisions: string[];
  unverifiedDecisions?: string[];
  taskSummaries: CheckpointTaskSummary[];
  pendingTaskIds: string[];
  verificationPassed: boolean | null;
  testResults?: CheckpointTestResult[];
  workspaceStatus?: CheckpointWorkspaceStatus | null;
  historicalEvidence?: CheckpointHistoricalEvidence | null;
  nextRecommendedAction: string;
  provenance: Provenance;
}

/**
 * Contrato de persistencia e intercambio de contexto entre misiones y proveedores.
 */
export interface MemoryStore {
  getApprovedMemory(projectId: string): Promise<MemoryEntry[]>;
  appendMemoryEntry(entry: MemoryEntry): Promise<void>;
  promoteTaskFinding(
    taskId: string,
    approvedBy: string,
    category: MemoryCategory,
    summary?: string,
    approvalId?: string
  ): Promise<MemoryEntry>;
  saveCheckpoint(checkpoint: ContextCheckpoint): Promise<void>;
  getLatestCheckpoint(missionId: string): Promise<ContextCheckpoint | null>;
  getCheckpoint?(checkpointId: string): Promise<ContextCheckpoint | null>;
  exportCheckpointMarkdown(checkpointId: string): Promise<string>;
  exportCheckpointJson?(checkpointId: string): Promise<string>;
}
