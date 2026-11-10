import type { ApprovalRequest } from "./contracts/common.ts";
import type { ContextCheckpoint, MemoryEntry } from "./contracts/memory.ts";
import type { VerificationResult } from "./contracts/orchestration.ts";
import type { RoutingDecision, RiskTier } from "./router/senior-router.ts";

export type TaskStatus =
  | "pending"
  | "awaiting-approval"
  | "running"
  | "completed"
  | "failed"
  | "interrupted"
  | "cancelled";
export type Engine = "codex" | "opencode" | "manual";
export type AgentRole = "director" | "scout" | "architect" | "implementer" | "reviewer";

export interface Agent {
  id: string;
  name: string;
  role: AgentRole;
  engine: Engine;
  preferredModel: string | null;
  enabled: boolean;
  visual: string;
}
export interface Project {
  id: string;
  name: string;
  workspace: string;
  memory: string;
  createdAt: string;
}
export interface Mission {
  id: string;
  projectId: string;
  objective: string;
  createdAt: string;
}
export interface Task {
  id: string;
  missionId: string;
  title: string;
  instructions: string;
  agentId: string;
  engine: Engine;
  dependsOn: string[];
  status: TaskStatus;
  output: string;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  permissions?: readonly import("./contracts/common.ts").PermissionScope[];
  requireNoShell?: boolean;
  requestedModel?: string | null;
  effectiveModel?: string | null;
  sessionId?: string | null;
  routingDecision?: RoutingDecision;
  selectionReason?: string;
  riskTier?: RiskTier;
  attempt?: number;
  maxAttempts?: number;
}
export interface EventLog {
  id: string;
  at: string;
  kind: string;
  message: string;
  taskId?: string;
}
export interface GrossieState {
  version: 1;
  agents: Agent[];
  projects: Project[];
  missions: Mission[];
  tasks: Task[];
  events: EventLog[];
  approvals?: ApprovalRequest[];
  memoryEntries?: MemoryEntry[];
  checkpoints?: ContextCheckpoint[];
  verificationResults?: VerificationResult[];
}
export const AGENTS: Agent[] = [
  { id: "astra", name: "Astra", role: "director", engine: "codex", preferredModel: null, enabled: false, visual: "violet" },
  { id: "luna", name: "Luna", role: "scout", engine: "codex", preferredModel: null, enabled: true, visual: "blue" },
  { id: "sol", name: "Sol", role: "architect", engine: "codex", preferredModel: null, enabled: true, visual: "orange" },
  { id: "copilot", name: "Copilot", role: "implementer", engine: "opencode", preferredModel: null, enabled: false, visual: "green" },
  { id: "qa", name: "Verifier", role: "reviewer", engine: "codex", preferredModel: null, enabled: true, visual: "rose" },
  { id: "argon", name: "Argon", role: "reviewer", engine: "manual", preferredModel: null, enabled: false, visual: "aqua" }
];
