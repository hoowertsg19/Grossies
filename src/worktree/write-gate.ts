/**
 * GROS-15: Puerta de aprobación y control de escritura (Write Approval Gate).
 *
 * Implementa el ciclo de vida estricto:
 * PROPOSE → APPROVAL_REQUIRED → APPROVED → APPLY_TO_WORKTREE → VERIFY_DIFF
 *
 * Principios:
 * - Crear un worktree no autoriza escribir.
 * - Toda modificación exige aprobación humana verificable a través de AuthBoundary y Store.
 * - La aprobación está vinculada matemáticamente al SHA-256 del diff propuesto.
 * - Si los archivos en el worktree varían tras la aprobación, el gate se invalida (DENY).
 * - Push, deploy, publish y merge permanecen bloqueados incondicionalmente.
 */

import { promises as fs } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { Store } from "../store.ts";
import type { SecurityAuditLogger } from "../security/audit-logger.ts";
import { isDisallowedHumanIdentity } from "../handoff.ts";
import { DiffInspector } from "./diff-inspector.ts";
import type {
  ProposedFileChange,
  WriteGateEvaluation,
  WriteProposal,
  WriteProposalStatus
} from "./types.ts";

export interface WriteGateOptions {
  readonly diffInspector?: DiffInspector;
  readonly auditLogger?: SecurityAuditLogger;
}

export class WriteApprovalGate {
  private readonly diffInspector: DiffInspector;
  private readonly auditLogger?: SecurityAuditLogger;
  private readonly proposals = new Map<string, WriteProposal>();

  constructor(options: WriteGateOptions = {}) {
    this.diffInspector = options.diffInspector ?? new DiffInspector({ auditLogger: options.auditLogger });
    this.auditLogger = options.auditLogger;
  }

  /**
   * FASE 1 & 2: PROPOSE → APPROVAL_REQUIRED
   * Aplica cambios propuestos en el worktree aislado, inspecciona el diff,
   * calcula su firma SHA-256 y registra la solicitud de aprobación humana.
   */
  async proposeChanges(params: {
    worktreePath: string;
    worktreeId: string;
    missionId: string;
    taskId: string;
    runId: string;
    agentId: string;
    summary: string;
    changes: readonly ProposedFileChange[];
    store: Store;
  }): Promise<WriteProposal> {
    const normWorktree = resolve(params.worktreePath);

    // 1. Aplicar cambios sintéticos directamente en el worktree aislado
    for (const change of params.changes) {
      const target = resolve(join(normWorktree, change.path));
      if (!target.startsWith(normWorktree)) {
        throw new Error(`Rechazado por seguridad: ruta escapa del worktree (${change.path})`);
      }
      if (change.delete === true) {
        try {
          await fs.unlink(target);
        } catch { /* ignore */ }
      } else if (change.content !== undefined) {
        await fs.mkdir(dirname(target), { recursive: true });
        await fs.writeFile(target, change.content, "utf8");
      }
    }

    // 2. Inspeccionar el diff resultante y computar diffHash
    const diffReport = await this.diffInspector.inspectWorktree(normWorktree, params.worktreeId);
    if (diffReport.hasDangerousFiles) {
      throw new Error(`Propuesta rechazada: cambios contienen archivos peligrosos (${diffReport.reasons.join(", ")})`);
    }

    // 3. Registrar ApprovalRequest formal en Store
    const targetPaths = diffReport.files.map(f => f.path);
    const approvalReq = await params.store.requestApproval({
      taskId: params.taskId,
      missionId: params.missionId,
      agentId: params.agentId,
      action: "workspace-write",
      summary: `${params.summary} [diff:${diffReport.diffHash.slice(0, 8)}]`,
      targetPaths
    });

    const proposalId = `prop-${randomUUID()}`;
    const proposal: WriteProposal = {
      proposalId,
      worktreeId: params.worktreeId,
      missionId: params.missionId,
      taskId: params.taskId,
      runId: params.runId,
      summary: params.summary,
      targetPaths,
      diffHash: diffReport.diffHash,
      proposedAt: new Date().toISOString(),
      approvalId: approvalReq.id,
      status: "APPROVAL_REQUIRED"
    };

    this.proposals.set(proposalId, proposal);

    if (this.auditLogger) {
      void this.auditLogger.logEvent({
        missionId: params.missionId,
        taskId: params.taskId,
        runId: params.runId,
        providerId: "system",
        action: "workspace.write",
        policyApplied: "WRITE_GATE_PROPOSE",
        decision: "REQUIRES_APPROVAL",
        reason: `Propuesta de escritura registrada (${targetPaths.length} archivos, diff: ${diffReport.diffHash.slice(0, 10)})`,
        details: {
          proposalId,
          approvalId: approvalReq.id,
          diffHash: diffReport.diffHash,
          targetPaths
        }
      });
    }

    return proposal;
  }

  /**
   * FASE 3, 4 & 5: APPROVED → APPLY_TO_WORKTREE → VERIFY_DIFF
   * Verifica la aprobación humana, comprueba que el diff actual coincida exactamente
   * con el diff que fue aprobado (anti-tampering) y autoriza la aplicación.
   */
  async evaluateAndApply(params: {
    proposalId: string;
    worktreePath: string;
    store: Store;
    approvalId?: string;
  }): Promise<WriteGateEvaluation> {
    const proposal = this.proposals.get(params.proposalId);
    if (!proposal) {
      return {
        decision: "DENY",
        reason: `Propuesta de escritura no encontrada: ${params.proposalId}`
      };
    }

    const targetApprovalId = params.approvalId || proposal.approvalId;
    if (!targetApprovalId) {
      return {
        decision: "REQUIRES_APPROVAL",
        reason: "La propuesta no cuenta con una solicitud de aprobación asociada",
        proposalId: proposal.proposalId
      };
    }

    // 1. Obtener y verificar la ApprovalRequest en Store
    const snap = params.store.snapshot();
    const approval = (snap.approvals ?? []).find(a => a.id === targetApprovalId);
    if (!approval) {
      return {
        decision: "DENY",
        reason: `Solicitud de aprobación inexistente en Store: ${targetApprovalId}`,
        proposalId: proposal.proposalId
      };
    }

    // Comprobar estado de la aprobación
    if (approval.status === "pending") {
      return {
        decision: "REQUIRES_APPROVAL",
        reason: `La solicitud de aprobación ${targetApprovalId} aún se encuentra pendiente de resolución humana`,
        proposalId: proposal.proposalId,
        approvalId: approval.id
      };
    }

    if (approval.status !== "approved") {
      return {
        decision: "DENY",
        reason: `La solicitud de aprobación ${targetApprovalId} fue rechazada o cancelada (estado: ${approval.status})`,
        proposalId: proposal.proposalId,
        approvalId: approval.id
      };
    }

    // Comprobar que no fue aprobada por un agente o el sistema
    if (isDisallowedHumanIdentity(approval.resolvedBy)) {
      return {
        decision: "DENY",
        reason: `Aprobación inválida: fue resuelta por una identidad no humana (${approval.resolvedBy})`,
        proposalId: proposal.proposalId,
        approvalId: approval.id
      };
    }

    // Comprobar que coincide con la tarea y acción solicitada
    if (approval.taskId !== proposal.taskId || approval.action !== "workspace-write") {
      return {
        decision: "DENY",
        reason: "La aprobación resuelta no corresponde a la tarea o acción de la propuesta",
        proposalId: proposal.proposalId,
        approvalId: approval.id
      };
    }

    // 2. FASE VERIFY_DIFF: Re-inspeccionar el worktree para comprobar integridad del diff
    const normWorktree = resolve(params.worktreePath);
    const currentDiff = await this.diffInspector.inspectWorktree(normWorktree, proposal.worktreeId);

    // BARRERA ANTI-MANIPULACIÓN: El hash del diff actual DEBE coincidir con el aprobado
    if (currentDiff.diffHash !== proposal.diffHash) {
      if (this.auditLogger) {
        void this.auditLogger.logEvent({
          missionId: proposal.missionId,
          taskId: proposal.taskId,
          runId: proposal.runId,
          providerId: "system",
          action: "workspace.write",
          policyApplied: "WRITE_GATE_INTEGRITY_CHECK",
          decision: "DENY",
          reason: `Diff alterado tras aprobación: esperado ${proposal.diffHash.slice(0, 10)}, actual ${currentDiff.diffHash.slice(0, 10)}`,
          details: {
            proposalId: proposal.proposalId,
            expectedDiffHash: proposal.diffHash,
            actualDiffHash: currentDiff.diffHash
          }
        });
      }

      return {
        decision: "DENY",
        reason: `Violación de integridad: los cambios en el worktree fueron alterados tras la aprobación. Aprobado: ${proposal.diffHash.slice(0, 10)}, Actual: ${currentDiff.diffHash.slice(0, 10)}. Aprobación invalidada.`,
        proposalId: proposal.proposalId,
        approvalId: approval.id,
        diffHash: currentDiff.diffHash
      };
    }

    if (currentDiff.hasDangerousFiles) {
      return {
        decision: "DENY",
        reason: `El diff verificado contiene archivos peligrosos: ${currentDiff.reasons.join(", ")}`,
        proposalId: proposal.proposalId,
        approvalId: approval.id
      };
    }

    // 3. Todo verificado con éxito: autorizar cambios en el worktree
    (proposal as { status: WriteProposalStatus }).status = "APPLIED";

    if (this.auditLogger) {
      void this.auditLogger.logEvent({
        missionId: proposal.missionId,
        taskId: proposal.taskId,
        runId: proposal.runId,
        providerId: "system",
        action: "workspace.write",
        policyApplied: "WRITE_GATE_AUTHORIZED",
        decision: "ALLOW",
        reason: `Escritura en worktree autorizada con aprobación humana (${approval.id} por ${approval.resolvedBy}) y diff verificado`,
        details: {
          proposalId: proposal.proposalId,
          approvalId: approval.id,
          resolvedBy: approval.resolvedBy,
          diffHash: currentDiff.diffHash,
          filesCount: currentDiff.files.length
        }
      });
    }

    return {
      decision: "ALLOW",
      reason: `Escritura autorizada y verificada en worktree ${proposal.worktreeId}`,
      proposalId: proposal.proposalId,
      diffHash: currentDiff.diffHash,
      approvalId: approval.id
    };
  }

  getProposal(proposalId: string): WriteProposal | undefined {
    return this.proposals.get(proposalId);
  }
}
