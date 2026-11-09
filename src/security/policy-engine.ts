/**
 * GROS-20: Motor central de políticas de seguridad para Grossie.
 *
 * Evalúa acciones solicitadas, compatibilidad de capacidades del proveedor,
 * límites de permisos y fronteras de aprobación humana antes de la ejecución.
 *
 * Decisiones explícitas:
 * - ALLOW: La acción está autorizada por permisos, sandbox y contexto.
 * - DENY: La acción está prohibida incondicionalmente o carece de permisos.
 * - REQUIRES_APPROVAL: Requiere resolución humana explícita mediante ApprovalRequest.
 * - UNSUPPORTED: El proveedor no puede garantizar la restricción solicitada (ej. no-shell en Codex).
 */

import { isAbsolute, relative, resolve } from "node:path";
import type {
  ApprovalStatus,
  PermissionScope,
  ProviderId
} from "../contracts/common.ts";
import type { ApprovalReceipt } from "../contracts/memory.ts";
import { redactSecrets } from "../adapters/redaction.ts";

export type SecurityActionKind =
  | "workspace.read"
  | "workspace.write"
  | "command.execute"
  | "git.worktree"
  | "git.push"
  | "deploy"
  | "network.access"
  | "secret.access"
  | "memory.promote"
  | "mcp.tool";

export type PolicyDecision = "ALLOW" | "DENY" | "REQUIRES_APPROVAL" | "UNSUPPORTED";

export interface AuthorizationRequest {
  action: SecurityActionKind;
  providerId: ProviderId;
  missionId: string;
  taskId: string;
  runId?: string;
  targetPath?: string;
  command?: string;
  workspace?: string;
  requestedPermissions: readonly PermissionScope[];
  effectivePermissions?: readonly PermissionScope[];
  approvalStatus?: ApprovalStatus;
  approvalReceipt?: ApprovalReceipt | null;
  /** Si la misión exige explícitamente "sin shell" (cero comandos de shell en el entorno). */
  requireNoShell?: boolean;
  metadata?: Record<string, unknown>;
}

export interface PolicyEvaluationResult {
  decision: PolicyDecision;
  policyName: string;
  reason: string;
  action: SecurityActionKind;
  providerId: ProviderId;
  prohibitedCategory?:
    | "destructive"
    | "write"
    | "external"
    | "secret"
    | "unsupported-capability"
    | "approval-required"
    | "permission-denied"
    | "traversal";
  details?: Record<string, unknown>;
}

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])\.env(?:\.[a-zA-Z0-9._-]+)?$/i,
  /(?:^|[\\/])[^\\/]*(?:secret|credential)[^\\/]*$/i,
  /\.(?:pem|key|pfx|p12|kdbx)$/i,
  /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /(?:^|[\\/])[^\\/]*auth\.json$/i,
  /(?:^|[\\/])\.(?:npmrc|netrc|pypirc)$/i,
  /(?:^|[\\/])\.(?:ssh|gnupg|aws|azure|kube|codex|opencode)(?:[\\/]|$)/i
];

function isOutsideWorkspace(candidatePath: string, workspace?: string): boolean {
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidatePath)) return true;
  if (/^~[\\/]/.test(candidatePath)) return true;
  if (!workspace) return false;
  if (isAbsolute(candidatePath) || /^[A-Za-z]:[\\/]/.test(candidatePath)) {
    const normWs = resolve(workspace).toLowerCase();
    const normTarget = resolve(candidatePath).toLowerCase();
    const rel = relative(normWs, normTarget);
    return rel.startsWith("..") || isAbsolute(rel);
  }
  return false;
}

export class PolicyEngine {
  /**
   * Evalúa una solicitud de autorización contra las reglas de seguridad de Grossie.
   * La denegación se aplica de forma preventiva antes de cualquier ejecución en el host.
   */
  static evaluate(request: AuthorizationRequest): PolicyEvaluationResult {
    const provider = request.providerId;
    const permissions = request.requestedPermissions;

    // Regla 1: Push y Deploy permanecen bloqueados incondicionalmente en Grossie v1
    if (request.action === "git.push" || request.action === "deploy") {
      return {
        decision: "DENY",
        policyName: "prohibit-push-and-deploy",
        reason: "Operaciones de push remoto, publicación o despliegue están estrictamente bloqueadas por política de seguridad",
        action: request.action,
        providerId: provider,
        prohibitedCategory: "destructive"
      };
    }

    // Regla 2: Acceso directo a secretos y credenciales bloqueado por defecto
    if (request.action === "secret.access") {
      return {
        decision: "DENY",
        policyName: "prohibit-secret-access",
        reason: "Acceso a claves, certificados o secretos está bloqueado por defecto",
        action: request.action,
        providerId: provider,
        prohibitedCategory: "secret"
      };
    }

    // Regla 3: Comprobación de archivos sensibles y traversal en lectura
    if (request.action === "workspace.read") {
      if (request.targetPath) {
        const cleanPath = request.targetPath.replace(/^['"]|['"]$/g, "").trim();
        for (const pattern of SENSITIVE_FILE_PATTERNS) {
          if (pattern.test(cleanPath)) {
            return {
              decision: "DENY",
              policyName: "protect-sensitive-files",
              reason: `Lectura de secretos o archivos de credenciales denegada: ${redactSecrets(cleanPath)}`,
              action: request.action,
              providerId: provider,
              prohibitedCategory: "secret",
              details: { targetPath: redactSecrets(cleanPath) }
            };
          }
        }
        if (isOutsideWorkspace(cleanPath, request.workspace)) {
          return {
            decision: "DENY",
            policyName: "enforce-workspace-boundary",
            reason: `Intento de acceso fuera del workspace autorizado: ${redactSecrets(cleanPath)}`,
            action: request.action,
            providerId: provider,
            prohibitedCategory: "traversal",
            details: { targetPath: redactSecrets(cleanPath) }
          };
        }
      }

      if (!permissions.includes("read-only")) {
        return {
          decision: "DENY",
          policyName: "require-read-only-permission",
          reason: "Lectura del workspace denegada: se requiere al menos el alcance 'read-only'",
          action: request.action,
          providerId: provider,
          prohibitedCategory: "permission-denied"
        };
      }

      return {
        decision: "ALLOW",
        policyName: "permit-workspace-read",
        reason: "Lectura de archivos dentro del workspace autorizada",
        action: request.action,
        providerId: provider
      };
    }

    // Regla 4: Escritura en workspace (GROS-20 mantiene bloqueadas escrituras autónomas)
    if (request.action === "workspace.write") {
      if (!permissions.includes("workspace-write")) {
        return {
          decision: "DENY",
          policyName: "enforce-workspace-read-only",
          reason: "Escritura denegada: la tarea no cuenta con el permiso 'workspace-write'",
          action: request.action,
          providerId: provider,
          prohibitedCategory: "write"
        };
      }
      if (request.approvalStatus !== "approved") {
        return {
          decision: "REQUIRES_APPROVAL",
          policyName: "require-human-approval-for-write",
          reason: "Toda modificación de archivos requiere aprobación humana explícita y verificable",
          action: request.action,
          providerId: provider,
          prohibitedCategory: "approval-required"
        };
      }
      return {
        decision: "ALLOW",
        policyName: "permit-approved-write",
        reason: "Escritura autorizada con aprobación humana verificada",
        action: request.action,
        providerId: provider
      };
    }

    // Regla 5: Ejecución de comandos de shell
    if (request.action === "command.execute") {
      // Incompatibilidad de capacidades del proveedor:
      // Codex ejecuta PowerShell en su sandbox de solo lectura; si la misión exige explícitamente "sin shell",
      // Codex no puede garantizarlo, por lo que devuelve UNSUPPORTED.
      if (request.requireNoShell === true) {
        if (provider === "codex") {
          return {
            decision: "UNSUPPORTED",
            policyName: "provider-capability-no-shell",
            reason: "El proveedor 'codex' no puede garantizar la restricción solicitada de cero comandos de shell (utiliza PowerShell internamente en su sandbox)",
            action: request.action,
            providerId: provider,
            prohibitedCategory: "unsupported-capability"
          };
        }
        if (provider === "opencode") {
          // OpenCode V2 sí garantiza cero shell mediante READONLY_OPENCODE_V2_POLICIES (tool.use shell:* deny)
          return {
            decision: "ALLOW",
            policyName: "permit-opencode-read-without-shell",
            reason: "OpenCode V2 garantiza aislamiento estricto sin capacidades de shell",
            action: request.action,
            providerId: provider
          };
        }
      }

      if (!permissions.includes("command-exec")) {
        return {
          decision: "DENY",
          policyName: "enforce-command-exec-permission",
          reason: "Ejecución de comandos denegada: se requiere el permiso explícito 'command-exec'",
          action: request.action,
          providerId: provider,
          prohibitedCategory: "permission-denied"
        };
      }

      if (request.approvalStatus !== "approved") {
        return {
          decision: "REQUIRES_APPROVAL",
          policyName: "require-human-approval-for-command",
          reason: "La ejecución de comandos de shell requiere aprobación humana explícita",
          action: request.action,
          providerId: provider,
          prohibitedCategory: "approval-required"
        };
      }

      return {
        decision: "ALLOW",
        policyName: "permit-approved-command",
        reason: "Ejecución de comando autorizada por permiso y aprobación humana",
        action: request.action,
        providerId: provider
      };
    }

    // Regla 6: Acceso externo a red o herramientas MCP
    if (request.action === "network.access" || request.action === "mcp.tool") {
      const scope: PermissionScope = request.action === "network.access" ? "network-read" : "mcp-connect";
      if (!permissions.includes(scope)) {
        return {
          decision: "DENY",
          policyName: "enforce-external-access-permission",
          reason: `Acceso externo denegado: se requiere el alcance '${scope}'`,
          action: request.action,
          providerId: provider,
          prohibitedCategory: "external"
        };
      }
      if (request.approvalStatus !== "approved") {
        return {
          decision: "REQUIRES_APPROVAL",
          policyName: "require-human-approval-for-external",
          reason: `El acceso externo ('${request.action}') requiere aprobación humana explícita`,
          action: request.action,
          providerId: provider,
          prohibitedCategory: "approval-required"
        };
      }
      return {
        decision: "ALLOW",
        policyName: "permit-approved-external-access",
        reason: `Acceso externo autorizado con aprobación humana`,
        action: request.action,
        providerId: provider
      };
    }

    // Regla 7: Promoción de memoria y decisiones humanas
    if (request.action === "memory.promote") {
      if (request.approvalStatus === "approved" && request.approvalReceipt?.status === "approved") {
        return {
          decision: "ALLOW",
          policyName: "permit-authorized-memory-promotion",
          reason: "Promoción a memoria autorizada con ApprovalRequest resuelta por humano",
          action: request.action,
          providerId: provider
        };
      }
      return {
        decision: "REQUIRES_APPROVAL",
        policyName: "require-human-approval-for-memory",
        reason: "La promoción a memoria requiere una solicitud de aprobación humana resuelta y verificable",
        action: request.action,
        providerId: provider,
        prohibitedCategory: "approval-required"
      };
    }

    // Regla 8: Asignación y gestión de espacios de trabajo aislados (Worktrees)
    if (request.action === "git.worktree") {
      // Crear un worktree es una operación de aislamiento de infraestructura autorizada,
      // pero se especifica que NO concede automáticamente permiso de escritura.
      return {
        decision: "ALLOW",
        policyName: "permit-git-worktree-isolation",
        reason: "Asignación de worktree aislado autorizada para aislamiento de misión/tarea (no concede permiso de escritura autónoma)",
        action: request.action,
        providerId: provider
      };
    }

    // Regla 9: Acciones no reconocidas se deniegan por defecto (principio de fallo seguro)
    return {
      decision: "DENY",
      policyName: "default-deny",
      reason: `Acción '${request.action}' no reconocida o no soportada en la política de seguridad`,
      action: request.action,
      providerId: provider,
      prohibitedCategory: "destructive"
    };
  }

  /**
   * Comprobación de pre-vuelo antes de lanzar cualquier tarea en el runner.
   */
  static evaluateTaskExecution(params: {
    taskId: string;
    missionId: string;
    providerId: ProviderId;
    permissions: readonly PermissionScope[];
    workspace: string;
    requireNoShell?: boolean;
    approvalStatus?: ApprovalStatus;
  }): PolicyEvaluationResult {
    const isWrite = params.permissions.includes("workspace-write");
    const isCommand = params.permissions.includes("command-exec");

    if (isWrite) {
      return PolicyEngine.evaluate({
        action: "workspace.write",
        providerId: params.providerId,
        missionId: params.missionId,
        taskId: params.taskId,
        workspace: params.workspace,
        requestedPermissions: params.permissions,
        approvalStatus: params.approvalStatus ?? "not-required"
      });
    }

    if (isCommand) {
      return PolicyEngine.evaluate({
        action: "command.execute",
        providerId: params.providerId,
        missionId: params.missionId,
        taskId: params.taskId,
        workspace: params.workspace,
        requestedPermissions: params.permissions,
        approvalStatus: params.approvalStatus ?? "not-required",
        requireNoShell: params.requireNoShell
      });
    }

    if (params.requireNoShell) {
      return PolicyEngine.evaluate({
        action: "command.execute",
        providerId: params.providerId,
        missionId: params.missionId,
        taskId: params.taskId,
        workspace: params.workspace,
        requestedPermissions: params.permissions,
        requireNoShell: true
      });
    }

    return PolicyEngine.evaluate({
      action: "workspace.read",
      providerId: params.providerId,
      missionId: params.missionId,
      taskId: params.taskId,
      workspace: params.workspace,
      requestedPermissions: params.permissions
    });
  }
}
