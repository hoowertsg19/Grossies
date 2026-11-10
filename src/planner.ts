import { randomUUID } from "node:crypto";
import type { Task } from "./domain.ts";
import { SeniorRouter, type OperatorPreferences, type RouterContext, type TaskRouteSpec } from "./router/senior-router.ts";
import type { UnifiedProviderStatus } from "./providers/provider-registry.ts";
import type { ContextCheckpoint } from "./contracts/memory.ts";
import type { PermissionScope } from "./contracts/common.ts";

export interface PlanMissionOptions {
  preferences?: OperatorPreferences;
  providerStatuses?: Record<string, UnifiedProviderStatus>;
  checkpoint?: ContextCheckpoint | null;
  enableOpenCodeExecution?: boolean;
}

/**
 * Planificador de misiones con Router Senior v1 integrado.
 * Selecciona deterministamente los proveedores adecuados respetando:
 * - Afinidad de rol de los agentes.
 * - Disponibilidad real y cuotas verificables de los proveedores.
 * - Restricciones de seguridad y preferencias explícitas del operador.
 * - Compatibilidad hacia atrás con las suites de prueba v0.1.
 */
export function planMission(
  missionId: string,
  objective: string,
  options: PlanMissionOptions = {}
): Task[] {
  const now = new Date().toISOString();
  const preferences = options.preferences || {};
  const statuses = options.providerStatuses || {};
  const checkpoint = options.checkpoint || null;

  const make = (
    title: string,
    instructions: string,
    agentId: string,
    role: TaskRouteSpec["role"],
    defaultEngine: Task["engine"],
    permissions: PermissionScope[] = ["read-only"],
    dependsOn: string[] = [],
    requireNoShell = false
  ): Task => {
    const spec: TaskRouteSpec = {
      title,
      instructions,
      agentId,
      role,
      permissions,
      requireNoShell,
      attempt: 1,
      maxAttempts: 3
    };

    const context: RouterContext = {
      preferences,
      providerStatuses: statuses,
      previousCheckpoint: checkpoint
    };

    const routingDecision = SeniorRouter.routeTask(spec, context);

    // Compatibilidad v0.1: Si no se solicitó explícitamente ejecución automatizada en OpenCode
    // ni preferencia opencode, el implementador mantiene traspaso manual.
    let engine = routingDecision.engine;
    if (role === "implementer" && !options.enableOpenCodeExecution && !preferences.enableOpenCodeExecution && preferences.preferredProvider !== "opencode" && preferences.routingStrategy !== "prefer-opencode") {
      engine = defaultEngine;
    }

    const status = routingDecision.requiresApproval ? "awaiting-approval" : "pending";

    return {
      id: randomUUID(),
      missionId,
      title,
      instructions,
      agentId,
      engine,
      dependsOn,
      status,
      output: "",
      error: null,
      createdAt: now,
      finishedAt: null,
      permissions,
      requireNoShell,
      requestedModel: routingDecision.requestedModel,
      routingDecision,
      selectionReason: routingDecision.selectionReason,
      riskTier: routingDecision.riskTier,
      attempt: 1,
      maxAttempts: 3
    };
  };

  const scout = make(
    "Explorar el proyecto",
    `Identifica módulos, rutas, dependencias, arquitectura existente y posibles riesgos relacionados con: ${objective}. Solo analiza; no modifiques archivos.`,
    "luna",
    "scout",
    "codex",
    ["read-only"]
  );

  const architect = make(
    "Diseñar la solución",
    `Propón un diseño mínimo, contratos, fases y criterios verificables para: ${objective}. No edites archivos.`,
    "sol",
    "architect",
    "codex",
    ["read-only"],
    [scout.id]
  );

  const implementer = make(
    "Preparar implementación con OpenCode",
    `A partir del análisis y arquitectura, prepara la propuesta de implementación para: ${objective}. En la versión 0.1 este paso es traspaso MANUAL; no se ejecuta ninguna IA por detrás salvo autorización explícita.`,
    "copilot",
    "implementer",
    "manual",
    ["read-only", "workspace-write"],
    [architect.id],
    true // requireNoShell para aislamiento
  );

  const qa = make(
    "Verificar el plan y los riesgos",
    `Revisa la propuesta de implementación de: ${objective}. Busca vacíos, riesgos, casos de prueba y contradicciones. Solo lectura, sin cambios de código.`,
    "qa",
    "reviewer",
    "codex",
    ["read-only"],
    [implementer.id]
  );

  return [scout, architect, implementer, qa];
}

export function canStart(task: Task, tasks: Task[]): boolean {
  return (
    task.status === "pending" &&
    task.dependsOn.every(id => tasks.find(t => t.id === id)?.status === "completed")
  );
}

export function taskRoute(task: Task): string {
  if (task.engine === "codex") return "Codex CLI (solo lectura)";
  if (task.engine === "opencode") return "OpenCode CLI (ejecución aislada)";
  return "Traspaso manual";
}
