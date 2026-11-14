/**
 * GROS-19 / SPRINT 5: Contratos reutilizables de UI, HQ 3D y Estado de Presentación.
 *
 * Diseñado específicamente para desacoplar la lógica de negocio y persistencia
 * de la interfaz 3D en Three.js / React Three Fiber (oficina modular con figuras
 * articuladas de construcción, estaciones de trabajo y animaciones basadas en estado).
 *
 * Cero dependencias de Three.js, React o motores gráficos. Contratos TypeScript puros.
 */

import type {
  ApprovalActionType,
  ApprovalRequest,
  ApprovalStatus,
  ProviderId,
  TaskStatus
} from "./common.ts";
import type { ExecutionEventKind } from "./provider.ts";

/**
 * 1. DISTINCIÓN CANÓNICA ENTRE ENTIDADES DE EJECUCIÓN
 *
 * En Grossie cada dimensión es independiente:
 * - Agente: Identidad y rol operativo del asistente (Astra, Sol, Luna, Terra, Argon, Verifier).
 * - Proveedor: Herramienta o CLI de integración (Codex, OpenCode, Manual).
 * - Modelo: Identificador del LLM solicitado vs efectivamente verificado.
 * - Sesión: Identificador de hilo/conversación efímero retornado por el CLI.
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
 * 2. ESTADOS DE ANIMACIÓN PARA FIGURAS ARTICULADAS EN GROSSIE HQ
 *
 * Incluye los 4 estados base (idle, walking, typing, awaiting-approval)
 * más los 7 estados ampliados (thinking, reviewing, handoff, sitting,
 * celebrating, error, cancelled).
 */
export type LegoAnimationState =
  | "idle"              // De pie o en reposo sin tarea activa
  | "walking"           // Desplazándose entre zonas o estaciones
  | "typing"            // Sentado en estación modular tecleando ante monitor activo
  | "awaiting-approval" // Alerta solicitando aprobación humana explícita
  | "thinking"          // Analizando contexto / planificación local
  | "reviewing"         // Inspeccionando código, diff o evidencias QA
  | "handoff"           // Transfiriendo checkpoint o contexto entre agentes
  | "sitting"           // Sentado en reposo o esperando dependencias
  | "celebrating"       // Verificación / tarea completada con éxito
  | "error"             // Error o ejecución interrumpida requiriendo inspección
  | "cancelled";        // Tarea cancelada por el operador

export const ALL_LEGO_ANIMATION_STATES: readonly LegoAnimationState[] = [
  "idle",
  "walking",
  "typing",
  "awaiting-approval",
  "thinking",
  "reviewing",
  "handoff",
  "sitting",
  "celebrating",
  "error",
  "cancelled"
] as const;

export const ANIMATION_CLIP_MAP: Readonly<Record<LegoAnimationState, string>> = {
  idle: "Idle",
  walking: "Walk",
  typing: "Typing",
  "awaiting-approval": "AwaitingApproval",
  thinking: "Thinking",
  reviewing: "Reviewing",
  handoff: "Handoff",
  sitting: "Sitting",
  celebrating: "Celebrating",
  error: "Error",
  cancelled: "Cancelled"
};

export interface LegoAnimationContext {
  readonly role?: AgentRoleType;
  readonly substate?: "thinking" | "reviewing" | "typing";
  readonly enableDetailedSubstates?: boolean;
  readonly isHandoffActive?: boolean;
  readonly isMoving?: boolean;
  readonly isSeated?: boolean;
}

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
 * 3. ZONAS MODULARES Y PERSONAJES DE GROSSIE HQ 3D
 */
export type HqZoneId =
  | "command-center"
  | "development-lab"
  | "architecture-studio"
  | "qa-security"
  | "memory-archive"
  | "provider-hub"
  | "meeting-table";

export interface HqZoneDescriptor {
  readonly id: HqZoneId;
  readonly label: string;
  readonly subtitle: string;
  readonly accentHex: string;
  readonly center: readonly [number, number, number];
  readonly cameraPosition: readonly [number, number, number];
  readonly cameraTarget: readonly [number, number, number];
}

export const HQ_ZONES: readonly HqZoneDescriptor[] = [
  {
    id: "command-center",
    label: "Command Center",
    subtitle: "Dirección de misiones y Router Senior",
    accentHex: "#8b7bff",
    center: [0, 0.16, -4.4],
    cameraPosition: [4.8, 5.4, 0.8],
    cameraTarget: [0, 1.0, -4.4]
  },
  {
    id: "development-lab",
    label: "Development Lab",
    subtitle: "Implementación aislada en worktrees",
    accentHex: "#48c999",
    center: [5.4, 0.0, 0.2],
    cameraPosition: [10.4, 5.2, 5.2],
    cameraTarget: [5.4, 1.0, 0.2]
  },
  {
    id: "architecture-studio",
    label: "Architecture Studio",
    subtitle: "Contratos, diseño y planos de módulos",
    accentHex: "#f3964f",
    center: [-5.4, 0.0, 0.2],
    cameraPosition: [-10.4, 5.2, 5.2],
    cameraTarget: [-5.4, 1.0, 0.2]
  },
  {
    id: "qa-security",
    label: "QA & Security",
    subtitle: "Verificación formal, permisos y auditoría",
    accentHex: "#ec6a8c",
    center: [5.2, 0.0, 4.8],
    cameraPosition: [9.8, 5.0, 9.8],
    cameraTarget: [5.2, 1.0, 4.8]
  },
  {
    id: "memory-archive",
    label: "Memory Archive",
    subtitle: "Exploración, contexto aprobado y checkpoints",
    accentHex: "#55a4f2",
    center: [-5.2, 0.0, 4.8],
    cameraPosition: [-9.8, 5.0, 9.8],
    cameraTarget: [-5.2, 1.0, 4.8]
  },
  {
    id: "provider-hub",
    label: "Provider Hub",
    subtitle: "Estado real de Codex, OpenCode y canal manual",
    accentHex: "#ffd068",
    center: [0, 0.0, 6.2],
    cameraPosition: [4.5, 5.2, 11.4],
    cameraTarget: [0, 1.0, 6.2]
  },
  {
    id: "meeting-table",
    label: "Meeting Table",
    subtitle: "Handoff entre proveedores y coordinación",
    accentHex: "#4dc5cc",
    center: [0, 0.0, 1.2],
    cameraPosition: [4.6, 4.8, 5.6],
    cameraTarget: [0, 0.9, 1.2]
  }
] as const;

export type CharacterAccessoryId =
  | "crown"
  | "visor-hat"
  | "goggles"
  | "tech-cap"
  | "headset"
  | "qa-helmet";

export type CharacterFaceExpression =
  | "neutral"
  | "focused"
  | "alert"
  | "celebrating"
  | "error";

export interface CharacterVisualConfig {
  readonly canonicalId: "astra" | "sol" | "luna" | "terra" | "argon" | "qa";
  readonly aliases: readonly string[];
  readonly displayName: string;
  readonly title: string;
  readonly role: AgentRoleType;
  readonly zoneId: HqZoneId;
  readonly torsoHex: string;
  readonly legsHex: string;
  readonly accentHex: string;
  readonly accessory: CharacterAccessoryId;
  readonly stationPosition: readonly [number, number, number];
  readonly stationRotationY: number;
}

export const CHARACTER_CONFIGS: readonly CharacterVisualConfig[] = [
  {
    canonicalId: "astra",
    aliases: ["astra"],
    displayName: "Astra",
    title: "Director",
    role: "director",
    zoneId: "command-center",
    torsoHex: "#6f63dc",
    legsHex: "#1d243b",
    accentHex: "#eab308",
    accessory: "crown",
    stationPosition: [0, 0.16, -4.4],
    stationRotationY: Math.PI
  },
  {
    canonicalId: "sol",
    aliases: ["sol"],
    displayName: "Sol",
    title: "Arquitecto",
    role: "architect",
    zoneId: "architecture-studio",
    torsoHex: "#e98039",
    legsHex: "#242c40",
    accentHex: "#f59e0b",
    accessory: "visor-hat",
    stationPosition: [-5.4, 0, 0.2],
    stationRotationY: Math.PI * 0.72
  },
  {
    canonicalId: "luna",
    aliases: ["luna"],
    displayName: "Luna",
    title: "Exploradora",
    role: "scout",
    zoneId: "memory-archive",
    torsoHex: "#3e8ce6",
    legsHex: "#1d2c44",
    accentHex: "#38bdf8",
    accessory: "goggles",
    stationPosition: [-5.2, 0, 4.8],
    stationRotationY: Math.PI * 0.78
  },
  {
    canonicalId: "terra",
    aliases: ["terra", "copilot", "implementer"],
    displayName: "Terra",
    title: "Implementador",
    role: "implementer",
    zoneId: "development-lab",
    torsoHex: "#34a57a",
    legsHex: "#1b2e35",
    accentHex: "#5ce4bd",
    accessory: "tech-cap",
    stationPosition: [5.4, 0, 0.2],
    stationRotationY: -Math.PI * 0.72
  },
  {
    canonicalId: "argon",
    aliases: ["argon"],
    displayName: "Argon",
    title: "Asistente",
    role: "reviewer",
    zoneId: "meeting-table",
    torsoHex: "#329ea8",
    legsHex: "#1b2a38",
    accentHex: "#4dc5cc",
    accessory: "headset",
    stationPosition: [-2.1, 0, 1.3],
    stationRotationY: Math.PI * 0.5
  },
  {
    canonicalId: "qa",
    aliases: ["qa", "verifier"],
    displayName: "Verifier",
    title: "Revisor QA",
    role: "reviewer",
    zoneId: "qa-security",
    torsoHex: "#c9496e",
    legsHex: "#2b1d2e",
    accentHex: "#f472b6",
    accessory: "qa-helmet",
    stationPosition: [5.2, 0, 4.8],
    stationRotationY: -Math.PI * 0.78
  }
] as const;

export function resolveCharacterConfig(agentId: string): CharacterVisualConfig {
  const normalized = agentId.trim().toLowerCase();
  const match = CHARACTER_CONFIGS.find(
    c => c.canonicalId === normalized || c.aliases.includes(normalized)
  );
  return match ?? CHARACTER_CONFIGS[0];
}

/**
 * Función pura que deduce el estado de animación de la figura
 * a partir del ciclo de vida y eventos reales de la tarea en Grossie.
 */
export function deriveLegoAnimationState(
  taskStatus: TaskStatus | null,
  eventKind?: ExecutionEventKind | null,
  context?: LegoAnimationContext
): LegoAnimationState {
  if (!taskStatus) {
    if (context?.isMoving) return "walking";
    if (context?.isSeated) return "sitting";
    return "idle";
  }

  switch (taskStatus) {
    case "awaiting-approval":
      return "awaiting-approval";

    case "running":
      if (eventKind === "run.approval.requested") return "awaiting-approval";
      if (context?.isHandoffActive) return "handoff";
      if (context?.substate === "thinking") return "thinking";
      if (context?.substate === "reviewing") return "reviewing";
      if (context?.enableDetailedSubstates) {
        if (eventKind === "run.started") return "thinking";
        if (context.role === "reviewer") return "reviewing";
      }
      return "typing";

    case "completed":
      if (context?.isHandoffActive) return "handoff";
      return "celebrating";

    case "failed":
    case "interrupted":
      return "error";

    case "cancelled":
      return "cancelled";

    case "pending":
    default:
      if (context?.isMoving) return "walking";
      if (context?.isSeated) return "sitting";
      return "idle";
  }
}

export function deriveMonitorDisplayState(
  animationState: LegoAnimationState,
  taskStatus?: TaskStatus | null
): LegoMonitorDisplayState {
  if (animationState === "awaiting-approval" || taskStatus === "awaiting-approval") {
    return "warning-yellow";
  }
  if (animationState === "error" || taskStatus === "failed" || taskStatus === "interrupted") {
    return "error-red";
  }
  if (animationState === "celebrating" || taskStatus === "completed") {
    return "success-green";
  }
  if (
    animationState === "typing" ||
    animationState === "thinking" ||
    animationState === "reviewing" ||
    animationState === "handoff" ||
    taskStatus === "running"
  ) {
    return "terminal-streaming";
  }
  return "screen-off";
}

export function deriveFaceExpression(animationState: LegoAnimationState): CharacterFaceExpression {
  switch (animationState) {
    case "celebrating":
    case "handoff":
      return "celebrating";
    case "error":
    case "cancelled":
      return "error";
    case "awaiting-approval":
      return "alert";
    case "typing":
    case "thinking":
    case "reviewing":
      return "focused";
    default:
      return "neutral";
  }
}

export interface AgentTaskSnapshotInput {
  readonly id: string;
  readonly missionId: string;
  readonly title: string;
  readonly agentId: string;
  readonly engine: string;
  readonly status: TaskStatus;
  readonly requestedModel?: string | null;
  readonly effectiveModel?: string | null;
  readonly sessionId?: string | null;
  readonly error?: string | null;
  readonly finishedAt?: string | null;
  readonly createdAt?: string;
}

export interface AgentDescriptorInput {
  readonly id: string;
  readonly name: string;
  readonly role: AgentRoleType;
  readonly engine: string;
  readonly preferredModel: string | null;
  readonly enabled: boolean;
}

export interface DerivedAgentPresentation {
  readonly agentId: string;
  readonly displayName: string;
  readonly title: string;
  readonly role: AgentRoleType;
  readonly zoneId: HqZoneId;
  readonly animationState: LegoAnimationState;
  readonly clipName: string;
  readonly monitorState: LegoMonitorDisplayState;
  readonly faceExpression: CharacterFaceExpression;
  readonly activeTask: AgentTaskSnapshotInput | null;
  readonly pendingApprovalsCount: number;
  readonly statusLabel: string;
}

/**
 * Selecciona la tarea más relevante para representar visualmente al agente en Grossie HQ.
 * Prioridad: running > awaiting-approval > failed/interrupted > completed reciente > pending.
 */
export function selectPrimaryTaskForAgent(
  agentId: string,
  tasks: readonly AgentTaskSnapshotInput[],
  missionId?: string | null
): AgentTaskSnapshotInput | null {
  const config = resolveCharacterConfig(agentId);
  const matching = tasks.filter(t => {
    const taskCfg = resolveCharacterConfig(t.agentId);
    const sameAgent = t.agentId === agentId || taskCfg.canonicalId === config.canonicalId;
    return sameAgent && (!missionId || t.missionId === missionId);
  });
  if (matching.length === 0) return null;

  const byPriority: readonly TaskStatus[] = [
    "running",
    "awaiting-approval",
    "failed",
    "interrupted",
    "cancelled",
    "completed",
    "pending"
  ];

  for (const status of byPriority) {
    const candidates = matching.filter(t => t.status === status);
    if (candidates.length > 0) {
      return candidates[candidates.length - 1];
    }
  }
  return matching[matching.length - 1];
}

export function deriveStationStatesFromSnapshot(
  agents: readonly AgentDescriptorInput[],
  tasks: readonly AgentTaskSnapshotInput[],
  approvals: readonly Pick<ApprovalRequest, "taskId" | "status">[] = [],
  activeMissionId?: string | null
): DerivedAgentPresentation[] {
  const missionTasks = activeMissionId
    ? tasks.filter(t => t.missionId === activeMissionId)
    : tasks;

  return agents.map(agent => {
    const config = resolveCharacterConfig(agent.id);
    const primary =
      selectPrimaryTaskForAgent(agent.id, missionTasks) ??
      selectPrimaryTaskForAgent(agent.id, tasks);

    const taskStatus: TaskStatus | null = primary ? primary.status : null;
    const animationState = deriveLegoAnimationState(taskStatus, null, {
      role: agent.role,
      enableDetailedSubstates: true,
      isSeated: taskStatus === "pending" && agent.enabled
    });
    const monitorState = deriveMonitorDisplayState(animationState, taskStatus);
    const faceExpression = deriveFaceExpression(animationState);

    const pendingApprovalsCount = approvals.filter(a => {
      if (a.status !== "pending") return false;
      const linked = tasks.find(t => t.id === a.taskId);
      return linked ? resolveCharacterConfig(linked.agentId).canonicalId === config.canonicalId : false;
    }).length;

    const statusLabel = primary
      ? `${primary.status.toUpperCase()}: ${primary.title}`
      : agent.enabled
        ? "Disponible en estación"
        : "En espera de asignación";

    return {
      agentId: agent.id,
      displayName: config.displayName,
      title: config.title,
      role: agent.role,
      zoneId: config.zoneId,
      animationState,
      clipName: ANIMATION_CLIP_MAP[animationState],
      monitorState,
      faceExpression,
      activeTask: primary,
      pendingApprovalsCount,
      statusLabel
    };
  });
}

/**
 * 4. DTOs REUTILIZABLES PARA CONSUMO DE LA NUEVA INTERFAZ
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
