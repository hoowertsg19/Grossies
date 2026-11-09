import type {
  PermissionScope,
  ProviderId,
  StructuredError
} from "./common.ts";

/** Estado operativo de la cuota de un proveedor. */
export type QuotaStatus = "available" | "low" | "exhausted" | "unknown";

/**
 * Nivel de certeza sobre el dato de cuota.
 * Nunca se debe simular `real` si proviene de una estimación o si el CLI no lo reporta.
 */
export type QuotaConfidence = "real" | "estimated" | "unknown";

/**
 * Instantánea de cuota con fuente, fecha de muestreo y nivel de confianza.
 */
export interface QuotaSnapshot {
  providerId: ProviderId;
  status: QuotaStatus;
  confidence: QuotaConfidence;
  remaining: number | null;
  limit: number | null;
  unit: "requests" | "tokens" | "credits" | "percentage" | null;
  resetAt: string | null;
  source: string | null;
  sampledAt: string;
}

export type ModelCapabilityTag =
  | "scout"
  | "architecture"
  | "implementation"
  | "review"
  | "fast-classification";

/**
 * Metadatos de un modelo registrado en el sistema.
 */
export interface ModelDescriptor {
  id: string;
  providerId: ProviderId;
  displayName: string;
  capabilities: ModelCapabilityTag[];
  supportsStreaming: boolean;
  costTier: "free-local" | "low" | "medium" | "high";
  available: boolean;
  verifiedAt: string | null;
}

/**
 * Registro central de modelos y capacidades para selección del Router Senior.
 */
export interface ModelRegistry {
  listModels(providerId?: ProviderId): Promise<ModelDescriptor[]>;
  getModel(providerId: ProviderId, modelId: string): Promise<ModelDescriptor | null>;
  findCandidates(capability: ModelCapabilityTag): Promise<ModelDescriptor[]>;
  recordModelAvailability(
    providerId: ProviderId,
    modelId: string,
    available: boolean,
    verifiedAt?: string
  ): Promise<void>;
}

/**
 * Estado de salud separado en localización, ejecutabilidad y autenticación efectiva.
 * `cliState` (opcional, aditivo) distingue: ausente, localizado pero bloqueado por permisos,
 * localizado sin vía de ejecución segura, o ejecutable.
 */
export interface ProviderHealth {
  providerId: ProviderId;
  installed: boolean;
  authenticated: boolean | null;
  version: string | null;
  message: string;
  checkedAt: string;
  cliState?: "missing" | "blocked" | "unsupported" | "executable";
}

export interface ProviderCapabilities {
  providerId: ProviderId;
  models: string[];
  readOnlyByDefault: boolean;
  supportsSandbox: boolean;
  supportsStreaming: boolean;
  supportsCancellation: boolean;
  supportsWorktreeIsolation: boolean;
}

/**
 * Parámetros de entrada para ejecutar una tarea en un proveedor.
 */
export interface ExecutionInput {
  runId: string;
  taskId: string;
  missionId: string;
  projectId: string;
  workspace: string;
  worktreePath?: string | null;
  goal: string;
  instructions: string;
  contextPacket: string;
  requestedModel: string | null;
  permissions: PermissionScope[];
  timeoutMs: number;
  idempotencyKey?: string;
}

export type ExecutionEventKind =
  | "run.started"
  | "run.progress"
  | "run.output.delta"
  | "run.tool.called"
  | "run.approval.requested"
  | "run.completed"
  | "run.failed"
  | "run.cancelled";

/**
 * Evento tipado emitido en streaming durante la ejecución de un agente.
 * Incluye tanto el modelo solicitado como el modelo efectivamente utilizado.
 */
export interface ExecutionEvent {
  id: string;
  runId: string;
  taskId: string;
  missionId: string;
  providerId: ProviderId;
  requestedModel: string | null;
  effectiveModel: string | null;
  modelVerified: boolean;
  kind: ExecutionEventKind;
  timestamp: string;
  message: string;
  sessionId?: string | null;
  outputDelta?: string;
  finalOutput?: string;
  tokensUsed?: { input?: number; output?: number; total?: number } | null;
  error?: StructuredError | null;
}

/**
 * Interfaz común que todo proveedor (Codex, OpenCode, Gemini, Manual) debe implementar.
 */
export interface ProviderAdapter {
  readonly id: ProviderId;
  health(): Promise<ProviderHealth>;
  capabilities(): Promise<ProviderCapabilities>;
  quota(): Promise<QuotaSnapshot>;
  execute(input: ExecutionInput, signal?: AbortSignal): AsyncIterable<ExecutionEvent>;
  cancel(runId: string, reason?: string): Promise<void>;
}
