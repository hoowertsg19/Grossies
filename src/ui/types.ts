import type {
  AgentRoleType,
  DerivedAgentPresentation,
  HqZoneId,
  LegoAnimationState
} from "../../contracts/ui-contracts.ts";
import type { ApprovalRequest, TaskStatus } from "../../contracts/common.ts";
import type { ContextCheckpoint, VerificationResult } from "../../contracts/index.ts";

export type GraphicsPreset = "low" | "medium" | "high";
export type ViewMode = "3d" | "2d";

export interface UiAgentDto {
  readonly id: string;
  readonly name: string;
  readonly role: AgentRoleType;
  readonly engine: "codex" | "opencode" | "manual";
  readonly preferredModel: string | null;
  readonly enabled: boolean;
  readonly visual: string;
}

export interface UiProjectDto {
  readonly id: string;
  readonly name: string;
  readonly workspace: string;
  readonly memory: string;
  readonly createdAt: string;
}

export interface UiMissionDto {
  readonly id: string;
  readonly projectId: string;
  readonly objective: string;
  readonly createdAt: string;
}

export interface UiTaskDto {
  readonly id: string;
  readonly missionId: string;
  readonly title: string;
  readonly instructions: string;
  readonly agentId: string;
  readonly engine: "codex" | "opencode" | "manual";
  readonly dependsOn: string[];
  readonly status: TaskStatus;
  readonly output: string;
  readonly error: string | null;
  readonly createdAt: string;
  readonly finishedAt: string | null;
  readonly requestedModel?: string | null;
  readonly effectiveModel?: string | null;
  readonly sessionId?: string | null;
  readonly selectionReason?: string;
  readonly riskTier?: "low" | "medium" | "high" | "critical";
  readonly attempt?: number;
  readonly maxAttempts?: number;
}

export interface UiEventLogDto {
  readonly id: string;
  readonly at: string;
  readonly kind: string;
  readonly message: string;
  readonly taskId?: string;
}

export interface GrossieStateDto {
  readonly version: 1;
  readonly agents: UiAgentDto[];
  readonly projects: UiProjectDto[];
  readonly missions: UiMissionDto[];
  readonly tasks: UiTaskDto[];
  readonly events: UiEventLogDto[];
  readonly approvals?: ApprovalRequest[];
  readonly verificationResults?: VerificationResult[];
}

export interface ProviderSummaryDto {
  readonly providerId?: string;
  readonly installed?: string | boolean;
  readonly installedBool?: boolean;
  readonly version?: string | null;
  readonly authenticated?: boolean | null;
  readonly availability?: "available" | "unavailable" | "unknown";
  readonly quotaDisplayText?: string;
  readonly quota?: { readonly displayText?: string } | number | null;
  readonly message?: string;
  readonly effectiveModelsObserved?: string[];
}

export interface ProvidersResponseDto {
  readonly codex?: ProviderSummaryDto;
  readonly opencode?: ProviderSummaryDto;
  readonly google?: ProviderSummaryDto;
  readonly manual?: ProviderSummaryDto;
  readonly unified?: Record<string, ProviderSummaryDto>;
}

export interface VerificationResponseDto {
  readonly latest?: VerificationResult;
  readonly all?: VerificationResult[];
}

export interface ToastMessage {
  readonly text: string;
  readonly isError: boolean;
  readonly id: number;
}

export interface GrossieUiSnapshot {
  readonly state: GrossieStateDto | null;
  readonly providers: ProvidersResponseDto | null;
  readonly selectedProjectId: string;
  readonly selectedMissionId: string | null;
  readonly selectedAgentId: string;
  readonly focusedZoneId: HqZoneId | "overview";
  readonly graphicsPreset: GraphicsPreset;
  readonly reducedMotion: boolean;
  readonly viewMode: ViewMode;
  readonly webglFallbackReason: string | null;
  readonly animationPreview: LegoAnimationState | null;
  readonly currentCheckpoint: ContextCheckpoint | null;
  readonly currentVerification: VerificationResponseDto | null;
  readonly busy: boolean;
  readonly toast: ToastMessage | null;
  readonly derivedAgents: readonly DerivedAgentPresentation[];
}

export interface AgentScreenTelemetry {
  readonly agentId: string;
  readonly canonicalId: string;
  readonly displayName: string;
  readonly zoneId: HqZoneId;
  readonly animationState: LegoAnimationState;
  readonly clipName: string;
  readonly monitorState: string;
  readonly screenPosition: { readonly x: number; readonly y: number; readonly visible: boolean };
}

export interface Grossie3dGlobalTelemetry {
  readonly ready: boolean;
  readonly loadedModels: readonly string[];
  readonly selectedAgentId: string;
  readonly focusedZoneId: string;
  readonly graphicsPreset: GraphicsPreset;
  readonly reducedMotion: boolean;
  readonly viewMode: ViewMode;
  readonly fallbackReason: string | null;
  readonly zones: readonly string[];
  readonly agents: Record<string, AgentScreenTelemetry>;
  readonly simulateContextLoss?: () => void;
}
