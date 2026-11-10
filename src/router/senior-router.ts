import type { ProviderId, PermissionScope } from "../contracts/common.ts";
import type { ContextCheckpoint } from "../contracts/memory.ts";
import type { UnifiedProviderStatus } from "../providers/provider-registry.ts";

export type RiskTier = "low" | "medium" | "high" | "critical";

export interface OperatorPreferences {
  preferredProvider?: "auto" | "codex" | "opencode" | "manual";
  preferredModel?: string | null;
  routingStrategy?: "auto" | "prefer-codex" | "prefer-opencode" | "prefer-free" | "prefer-speed";
  riskTier?: RiskTier;
  enableOpenCodeExecution?: boolean;
}

export interface CandidateEvaluation {
  providerId: ProviderId;
  eligible: boolean;
  score: number;
  disqualificationReason: string | null;
  notes: string;
}

export interface RoutingDecision {
  providerId: ProviderId;
  engine: "codex" | "opencode" | "manual";
  requestedModel: string | null;
  selectionReason: string;
  candidateEvaluation: CandidateEvaluation[];
  riskTier: RiskTier;
  requiresApproval: boolean;
  fallbackProviderId: ProviderId | null;
  fallbackReason: string | null;
  decidedAt: string;
}

export interface TaskRouteSpec {
  title: string;
  instructions: string;
  agentId: string;
  role: "director" | "scout" | "architect" | "implementer" | "reviewer";
  permissions: PermissionScope[];
  requireNoShell?: boolean;
  attempt?: number;
  maxAttempts?: number;
}

export interface RouterContext {
  preferences?: OperatorPreferences;
  providerStatuses?: Record<string, UnifiedProviderStatus>;
  previousCheckpoint?: ContextCheckpoint | null;
  projectWorkspace?: string;
}

/**
 * Evalúa el riesgo intrínseco de una tarea a partir de sus permisos e instrucciones.
 */
export function assessTaskRisk(spec: TaskRouteSpec, contextRisk?: RiskTier): RiskTier {
  if (contextRisk) return contextRisk;

  const permissions = spec.permissions || ["read-only"];
  const isReadOnly = permissions.every(p => p === "read-only");
  const hasWrite = permissions.includes("workspace-write");
  const hasCommandExec = permissions.includes("command-exec");

  const text = `${spec.title} ${spec.instructions}`.toLowerCase();
  const dangerousKeywords = [
    "drop table", "truncate", "rm -rf", "delete from",
    "production", "deploy", "push origin", "formatear disco"
  ];
  const isDangerous = dangerousKeywords.some(kw => text.includes(kw));

  if (isDangerous) return "critical";
  if (hasCommandExec) return "high";
  if (hasWrite) return "medium";
  if (isReadOnly) return "low";

  return "medium";
}

/**
 * Router Senior v1: Selección determinista, auditable y segura entre proveedores de modelos.
 * Cumple con GROS-17:
 * - Selección determinista y explicable.
 * - Conciencia de cuotas (sin inventar métricas).
 * - Restricciones de seguridad y reglas de fallback seguro.
 * - Continuidad de checkpoints entre proveedores.
 */
export class SeniorRouter {
  /**
   * Decide deterministamente el proveedor y modelo para una tarea.
   */
  static routeTask(spec: TaskRouteSpec, context: RouterContext = {}): RoutingDecision {
    const decidedAt = new Date().toISOString();
    const riskTier = assessTaskRisk(spec, context.preferences?.riskTier);
    const preferences = context.preferences || {};
    const statuses = context.providerStatuses || {};

    const candidateIds: Array<"codex" | "opencode" | "manual"> = ["codex", "opencode", "manual"];
    const evaluations: CandidateEvaluation[] = [];

    for (const providerId of candidateIds) {
      const status = statuses[providerId];
      let eligible = true;
      let disqualificationReason: string | null = null;
      let score = 0;
      const notes: string[] = [];

      // 1. Verificación de presencia y disponibilidad básica
      if (providerId === "manual") {
        score += 10;
        notes.push("Canal de interacción manual siempre disponible");
      } else if (status) {
        if (!status.installed) {
          eligible = false;
          disqualificationReason = `CLI de ${providerId} no está instalado o detectado`;
        } else if (status.cliState === "missing" || status.cliState === "blocked" || status.cliState === "unsupported") {
          eligible = false;
          disqualificationReason = `CLI de ${providerId} en estado inoperable (${status.cliState}): ${status.message}`;
        } else if (status.authenticated === false) {
          eligible = false;
          disqualificationReason = `CLI de ${providerId} no tiene sesión autenticada activa`;
        } else if (status.quota?.status === "exhausted") {
          eligible = false;
          disqualificationReason = `Cuota verificada agotada para ${providerId}`;
        }
      }

      // 2. Restricciones de capacidades técnicas
      if (eligible && spec.requireNoShell) {
        if (providerId === "opencode") {
          score += 25;
          notes.push("Cumple compatibilidad estricta con requireNoShell");
        } else if (providerId === "codex") {
          // Codex en modo sandbox permite lectura pero expone herramientas de shell
          notes.push("Codex opera con herramientas de shell; compatibilidad requireNoShell degradada");
        }
      }

      if (eligible && spec.permissions.includes("command-exec") && providerId === "opencode" && spec.requireNoShell) {
        eligible = false;
        disqualificationReason = "OpenCode con requireNoShell no permite command-exec";
      }

      // 3. Afinidad de rol de agente
      if (eligible) {
        switch (spec.role) {
          case "scout":
            if (providerId === "codex") { score += 30; notes.push("Afinidad alta para exploración y scouting"); }
            if (providerId === "opencode") { score += 20; notes.push("Afinidad media para scouting"); }
            break;
          case "architect":
            if (providerId === "codex") { score += 30; notes.push("Afinidad alta para diseño y arquitectura"); }
            if (providerId === "opencode") { score += 20; notes.push("Afinidad media para arquitectura"); }
            break;
          case "implementer":
            if (providerId === "opencode") { score += 35; notes.push("Afinidad alta para implementación estructurada"); }
            if (providerId === "codex") { score += 25; notes.push("Afinidad media para implementación"); }
            if (providerId === "manual") { score += 15; notes.push("Opción de traspaso manual para implementación"); }
            break;
          case "reviewer":
            if (providerId === "codex") { score += 30; notes.push("Afinidad alta para revisión de código y riesgos"); }
            if (providerId === "opencode") { score += 20; notes.push("Afinidad media para revisión"); }
            break;
          default:
            score += 10;
        }
      }

      // 4. Preferencias del operador
      if (eligible) {
        if (preferences.preferredProvider && preferences.preferredProvider !== "auto") {
          if (providerId === preferences.preferredProvider) {
            score += 50;
            notes.push(`Priorizado por preferencia explícita del operador (${preferences.preferredProvider})`);
          } else {
            score -= 10;
          }
        }

        if (preferences.routingStrategy === "prefer-free") {
          if (providerId === "opencode") {
            score += 40;
            notes.push("Priorizado por estrategia de costo cero/gratuito");
          }
        } else if (preferences.routingStrategy === "prefer-codex") {
          if (providerId === "codex") {
            score += 40;
            notes.push("Priorizado por estrategia prefer-codex");
          }
        } else if (preferences.routingStrategy === "prefer-opencode") {
          if (providerId === "opencode") {
            score += 40;
            notes.push("Priorizado por estrategia prefer-opencode");
          }
        }
      }

      // 5. Estado de salud y cuota
      if (eligible && status) {
        if (status.availability === "available") {
          score += 15;
          notes.push("Proveedor disponible y autenticado");
        } else if (status.availability === "unknown") {
          notes.push("Disponibilidad desconocida (evaluación neutral sin bonificación)");
        }

        if (status.quota?.status === "available") {
          score += 10;
          notes.push("Cuota operativa disponible");
        } else if (status.quota?.status === "low") {
          score -= 15;
          notes.push("Cuota en nivel bajo; penalizado preventivamente");
        }
      }

      // 6. Continuidad y checkpoints
      if (eligible && context.previousCheckpoint) {
        const cp = context.previousCheckpoint;
        if (cp.verificationPassed && spec.role === "implementer" && providerId === "opencode") {
          score += 15;
          notes.push("Continuidad: checkpoint previo verificado listo para handoff a OpenCode");
        }
      }

      evaluations.push({
        providerId,
        eligible,
        score: eligible ? score : -999,
        disqualificationReason,
        notes: notes.join("; ")
      });
    }

    // Ordenar candidatos elegibles por score descendente determinista
    const sorted = evaluations
      .filter(e => e.eligible)
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        // Desempate determinista por ID de proveedor
        return a.providerId.localeCompare(b.providerId);
      });

    const chosen = sorted[0] || evaluations.find(e => e.providerId === "manual")!;
    const fallback = sorted[1] || null;

    let selectedProvider = chosen.providerId as "codex" | "opencode" | "manual";
    let requestedModel: string | null = preferences.preferredModel || null;

    if (!requestedModel) {
      if (selectedProvider === "opencode") {
        requestedModel = preferences.routingStrategy === "prefer-free" ? "glm-5.3-flash-free" : null;
      }
    }

    // Comprobación de regla de Fallback Seguro:
    // Si la preferencia del operador era un proveedor que resultó no elegible
    let fallbackReason: string | null = null;
    let requiresApproval = false;

    if (
      preferences.preferredProvider &&
      preferences.preferredProvider !== "auto" &&
      preferences.preferredProvider !== selectedProvider
    ) {
      const prefEval = evaluations.find(e => e.providerId === preferences.preferredProvider);
      const disq = prefEval?.disqualificationReason || "No disponible o no elegible";
      fallbackReason = `Preferencia solicitada (${preferences.preferredProvider.toUpperCase()}) no elegible: ${disq}. Fallback seguro a ${selectedProvider.toUpperCase()}.`;

      // Regla de seguridad: Si la tarea es crítica, se prohíbe el fallback silencioso y se exige aprobación humana.
      if (riskTier === "critical" || riskTier === "high") {
        requiresApproval = true;
        fallbackReason += " [ALERTA: Tarea de riesgo alto/crítico exige confirmación humana antes de proceder con el fallback].";
      }
    }

    if (riskTier === "critical") {
      requiresApproval = true;
    }

    // Justificación auditable de la selección
    const justificationParts = [
      `Seleccionado ${selectedProvider.toUpperCase()} (score=${chosen.score}) para tarea '${spec.title}'.`,
      `Rol: ${spec.role}. Nivel de riesgo: ${riskTier.toUpperCase()}.`,
      chosen.notes ? `Factores clave: ${chosen.notes}.` : ""
    ];

    if (fallbackReason) {
      justificationParts.push(`Fallback: ${fallbackReason}`);
    }

    if (context.previousCheckpoint) {
      justificationParts.push(`Continuidad: Checkpoint activo '${context.previousCheckpoint.id}' integrado en contexto.`);
    }

    const selectionReason = justificationParts.filter(Boolean).join(" ");

    return {
      providerId: selectedProvider,
      engine: selectedProvider,
      requestedModel,
      selectionReason,
      candidateEvaluation: evaluations,
      riskTier,
      requiresApproval,
      fallbackProviderId: fallback ? (fallback.providerId as ProviderId) : null,
      fallbackReason,
      decidedAt
    };
  }
}
