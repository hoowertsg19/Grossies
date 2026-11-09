/**
 * GROS-15: Tipos y contratos para espacios de trabajo Git aislados (Worktrees),
 * control de concurrencia, aprobación de escritura y verificación de diffs.
 */

import type { ApprovalReceipt } from "../contracts/memory.ts";

export type WorktreeStatus = "active" | "locked" | "released" | "rolled-back" | "cleaned";

export interface WorktreeMetadata {
  readonly worktreeId: string;
  readonly projectId: string;
  readonly missionId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly repoRoot: string;
  readonly worktreePath: string;
  readonly branchName: string;
  readonly baseSha: string;
  readonly createdAt: string;
  readonly lockedByPid: number;
}

export interface WorktreeLockInfo {
  readonly worktreeId: string;
  readonly missionId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly pid: number;
  readonly acquiredAt: string;
  readonly expiresAt?: string;
  readonly processStartTime?: number;
  readonly ownerToken?: string;
}

export type DiffChangeType = "added" | "modified" | "deleted" | "untracked";

export interface DiffEntry {
  readonly path: string;
  readonly type: DiffChangeType;
  readonly bytes: number;
  readonly isSymlink: boolean;
}

export interface VerifiedDiffReport {
  readonly worktreeId: string;
  readonly baseSha: string;
  readonly headSha: string | null;
  readonly files: readonly DiffEntry[];
  readonly totalFiles: number;
  readonly totalBytes: number;
  readonly diffText: string;
  readonly diffHash: string;
  readonly clean: boolean;
  readonly hasDangerousFiles: boolean;
  readonly reasons: readonly string[];
}

export type WriteProposalStatus =
  | "PROPOSED"
  | "APPROVAL_REQUIRED"
  | "APPROVED"
  | "APPLIED"
  | "REJECTED"
  | "INVALIDATED";

export interface ProposedFileChange {
  readonly path: string;
  readonly content?: string;
  readonly delete?: boolean;
}

export interface WriteProposal {
  readonly proposalId: string;
  readonly worktreeId: string;
  readonly missionId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly summary: string;
  readonly targetPaths: readonly string[];
  readonly diffHash: string;
  readonly proposedAt: string;
  readonly approvalId?: string;
  readonly status: WriteProposalStatus;
}

export interface WriteGateEvaluation {
  readonly decision: "ALLOW" | "DENY" | "REQUIRES_APPROVAL" | "UNSUPPORTED";
  readonly reason: string;
  readonly proposalId?: string;
  readonly diffHash?: string;
  readonly approvalId?: string;
  readonly approvalReceipt?: ApprovalReceipt | null;
}
