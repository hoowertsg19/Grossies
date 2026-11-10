/**
 * GROS-19 / SPRINT 5 PREPARATION: Contratos reutilizables de UI y Estado de Presentación.
 *
 * Diseñado específicamente para desacoplar la lógica de negocio y persistencia
 * de la futura interfaz premium 3D en Figma (oficina LEGO con minifiguras, escritorios
 * modulares, estaciones de trabajo y animaciones interactivas).
 *
 * Cero dependencias de Three.js, React o motores gráficos. Contratos TypeScript puros.
 */

import type {
  ApprovalActionType,
  ApprovalStatus,
  ProviderId,
  TaskStatus
} from "./common.ts";
import type { ExecutionEventKind } from "./provider.ts";

/**
 * 1. DISTINCIÓN CANÓNICA ENTRE ENTIDADES DE EJECUCIÓN
 *
 * En Grossie cada dimensión es independiente:
 * - Agente: Identidad y rol operativo del asistente (ej. Sol, Luna, Copilot).
 * - Proveedor: Herramienta o CLI de integración (ej. Codex, OpenCode, Manual).
 * - Modelo: Identificador del LLM solicitado vs efectivamente verificado (ej. gpt-5-codex, deepseek-v4.1).
 * - Sesión: Identificador de hilo/conversación efímero retornado por el CLI (ej. thread_123, oc_ses_abc).
 */

export type AgentRoleType = "director" | "scout" | "architect" | "implementer" | "reviewer";

export interface AgentDescriptor {
  readonly id: string;
  readonly name: string;
  readonly role: AgentRoleType;
  readonly defaultProviderId: ProviderId;
  readonly preferredModel: string | null;
  readonly visualColor: string;
  readonly enabled: boolean;
  readonly description: string;
}

export interface ModelSessionBinding {
  readonly requestedModel: string | null;
  readonly effectiveModel: string | null;
  readonly modelVerified: boolean;
  readonly sessionId: string | null;
  readonly gitSha: string | null;
}

/**
 * 2. ESTADOS DE ANIMACIÓN PARA MINIFIGURAS LEGO (SPRINT 5)
 *
 * Máquina de estados visual que controla las posturas y micro-animaciones
 * de los personajes en la oficina 3D:
 */
export type LegoAnimationState =
  | "idle"              // De pie o reposando en escritorio (sin tarea activa)
  | "walking"           // Desplazándose entre escritorios o hacia la pizarra
  | "typing"            // Sentado en escritorio modular, tecleando ante monitor activo
  | "awaiting-approval" // De pie con bloque amarillo de advertencia, pidiendo revisión humana
  | "error"             // Alerta roja, pose de inspección/reparación o humo animado
  | "celebrating";      // Brazos en alto, bloque verde de verificación completada

export type LegoMonitorDisplayState =
  | "screen-off"
  | "terminal-streaming"
  | "warning-yellow"
  | "error-red"
  | "success-green";

export interface LegoStationState {
  readonly stationIndex: number;
  readonly agentId: string;
  readonly animationState: LegoAnimationState;
  readonly monitorState: LegoMonitorDisplayState;
  readonly currentTaskId: string | null;
  readonly activeActionLabel: string;
}

/**
 * Función pura que deduce el estado de animación de la minifigura
 * a partir del ciclo de vida y eventos de la tarea en Grossie.
 */
export function deriveLegoAnimationState(
  taskStatus: TaskStatus | null,
  eventKind?: ExecutionEventKind | null
): LegoAnimationState {
  if (!taskStatus) return "idle";

  switch (taskStatus) {
    case "awaiting-approval":
      return "awaiting-approval";

    case "running":
      if (eventKind === "run.approval.requested") return "awaiting-approval";
      return "typing";

    case "completed":
      return "celebrating";

    case "failed":
    case "interrupted":
      return "error";

    case "cancelled":
      return "idle";

    case "pending":
    default:
      return "idle";
  }
}

/**
 * 3. DTOs REUTILIZABLES PARA CONSUMO DE LA NUEVA INTERFAZ
 */

export interface UiTaskViewDto {
  readonly id: string;
  readonly missionId: string;
  readonly title: string;
  readonly instructions: string;
  readonly agent: {
    readonly id: string;
    readonly name: string;
    readonly role: AgentRoleType;
    readonly animationState: LegoAnimationState;
  };
  readonly provider: {
    readonly id: ProviderId;
    readonly label: string;
    readonly isAutomated: boolean;
  };
  readonly binding: ModelSessionBinding;
  readonly status: TaskStatus;
  readonly riskTier: "low" | "medium" | "high" | "critical";
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly selectionReason: string | null;
  readonly output: string;
  readonly error: string | null;
  readonly requiresApproval: boolean;
  readonly canRun: boolean;
  readonly canCancel: boolean;
  readonly canRetry: boolean;
}

export interface UiProviderCardDto {
  readonly providerId: ProviderId;
  readonly name: string;
  readonly installed: boolean;
  readonly version: string | null;
  readonly authenticated: boolean | null;
  readonly availability: "available" | "unavailable" | "unknown";
  readonly quotaDisplayText: string;
  readonly quotaIsReal: boolean;
  readonly observedModels: string[];
  readonly diagnosticMessage: string;
}

export interface UiCheckpointSummaryDto {
  readonly id: string;
  readonly missionId: string;
  readonly baseGitSha: string | null;
  readonly headGitSha: string | null;
  readonly modifiedFilesCount: number;
  readonly architectureDecisionsCount: number;
  readonly verificationPassed: boolean;
  readonly createdAt: string;
}

export interface UiVerificationSummaryDto {
  readonly id: string;
  readonly missionId: string;
  readonly passed: boolean;
  readonly evaluatedAt: string;
  readonly totalChecks: number;
  readonly passedChecks: number;
  readonly failedChecks: number;
  readonly checksSummary: Array<{
    readonly kind: string;
    readonly passed: boolean;
    readonly durationMs: number;
    readonly description: string;
  }>;
}

export interface UiApprovalBannerDto {
  readonly id: string;
  readonly taskId: string;
  readonly missionId: string;
  readonly action: ApprovalActionType;
  readonly summary: string;
  readonly status: ApprovalStatus;
  readonly requestedAt: string;
}
