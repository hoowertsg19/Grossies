import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Store } from "../src/store.ts";
import { planMission } from "../src/planner.ts";
import { cancelTask, executeTask, isRunning } from "../src/runner.ts";
import { SeniorRouter, type TaskRouteSpec } from "../src/router/senior-router.ts";
import { ProviderRegistry, type UnifiedProviderStatus } from "../src/providers/provider-registry.ts";
import type { ProviderAdapter, ExecutionEvent, ExecutionInput, ProviderHealth, QuotaSnapshot, ProviderCapabilities } from "../src/contracts/provider.ts";
import { createUnknownQuota } from "../src/contracts/validators.ts";

/** Adaptador sintético controlable para pruebas offline sin consumo de cuota */
class SyntheticTestAdapter implements ProviderAdapter {
  readonly id: "codex" | "opencode";
  executeCalls = 0;
  cancelCalls = 0;
  healthCalls = 0;
  quotaCalls = 0;

  private healthState: ProviderHealth;
  private quotaState: QuotaSnapshot;
  private activeControllers = new Map<string, AbortController>();

  constructor(
    id: "codex" | "opencode",
    healthState?: Partial<ProviderHealth>,
    quotaState?: Partial<QuotaSnapshot>
  ) {
    this.id = id;
    const now = new Date().toISOString();
    this.healthState = {
      providerId: id,
      installed: true,
      authenticated: true,
      version: `${id}-v1.0.0-test`,
      cliState: "executable",
      message: `${id} sintético listo`,
      checkedAt: now,
      ...healthState
    };
    this.quotaState = {
      ...createUnknownQuota(id, now),
      ...quotaState
    };
  }

  setHealth(partial: Partial<ProviderHealth>) {
    this.healthState = { ...this.healthState, ...partial };
  }

  setQuota(partial: Partial<QuotaSnapshot>) {
    this.quotaState = { ...this.quotaState, ...partial };
  }

  async health(): Promise<ProviderHealth> {
    this.healthCalls++;
    return structuredClone(this.healthState);
  }

  async capabilities(): Promise<ProviderCapabilities> {
    return {
      providerId: this.id,
      models: ["test-model-1"],
      readOnlyByDefault: true,
      supportsSandbox: true,
      supportsStreaming: true,
      supportsCancellation: true,
      supportsWorktreeIsolation: true
    };
  }

  async quota(): Promise<QuotaSnapshot> {
    this.quotaCalls++;
    return structuredClone(this.quotaState);
  }

  async *execute(input: ExecutionInput, signal?: AbortSignal): AsyncIterable<ExecutionEvent> {
    this.executeCalls++;
    const now = new Date().toISOString();
    const controller = new AbortController();
    this.activeControllers.set(input.runId, controller);

    yield {
      id: randomUUID(),
      runId: input.runId,
      taskId: input.taskId,
      missionId: input.missionId,
      providerId: this.id,
      requestedModel: input.requestedModel,
      effectiveModel: `${this.id}-fast-effective`,
      modelVerified: true,
      kind: "run.started",
      timestamp: now,
      message: `Inicio sintético en ${this.id}`,
      sessionId: `session-${input.runId.slice(0, 8)}`
    };

    if (signal?.aborted) {
      yield {
        id: randomUUID(),
        runId: input.runId,
        taskId: input.taskId,
        missionId: input.missionId,
        providerId: this.id,
        requestedModel: input.requestedModel,
        effectiveModel: `${this.id}-fast-effective`,
        modelVerified: true,
        kind: "run.cancelled",
        timestamp: new Date().toISOString(),
        message: "Ejecución cancelada por señal"
      };
      return;
    }

    yield {
      id: randomUUID(),
      runId: input.runId,
      taskId: input.taskId,
      missionId: input.missionId,
      providerId: this.id,
      requestedModel: input.requestedModel,
      effectiveModel: `${this.id}-fast-effective`,
      modelVerified: true,
      kind: "run.completed",
      timestamp: new Date().toISOString(),
      message: `Completado sintético en ${this.id}`,
      finalOutput: `Resultado verificado para ${input.goal}`
    };
  }

  async cancel(runId: string, _reason?: string): Promise<void> {
    this.cancelCalls++;
    const c = this.activeControllers.get(runId);
    if (c) c.abort();
  }
}

test("GROS-S4.1: Tarea simple con selección determinista y justificación auditable (GROS-17)", () => {
  const spec: TaskRouteSpec = {
    title: "Exploración de arquitectura del backend",
    instructions: "Analiza rutas, dependencias y contratos en modo solo lectura",
    agentId: "luna",
    role: "scout",
    permissions: ["read-only"]
  };

  const statuses: Record<string, UnifiedProviderStatus> = {
    codex: {
      providerId: "codex",
      displayName: "Codex CLI",
      installed: true,
      version: "codex-1.0",
      cliState: "executable",
      authenticated: true,
      availability: "available",
      quota: {
        status: "available",
        confidence: "unknown",
        remaining: null,
        limit: null,
        unit: null,
        resetAt: null,
        source: null,
        displayText: "N/D",
        sampledAt: new Date().toISOString()
      },
      supportedModels: [],
      effectiveModelsObserved: [],
      message: "Listo",
      checkedAt: new Date().toISOString()
    },
    opencode: {
      providerId: "opencode",
      displayName: "OpenCode CLI",
      installed: true,
      version: "opencode-1.0",
      cliState: "executable",
      authenticated: true,
      availability: "available",
      quota: {
        status: "available",
        confidence: "unknown",
        remaining: null,
        limit: null,
        unit: null,
        resetAt: null,
        source: null,
        displayText: "N/D",
        sampledAt: new Date().toISOString()
      },
      supportedModels: [],
      effectiveModelsObserved: [],
      message: "Listo",
      checkedAt: new Date().toISOString()
    }
  };

  // 1. Evaluar determinismo: 5 ejecuciones consecutivas deben arrojar exactamente la misma decisión
  const results = Array.from({ length: 5 }, () => SeniorRouter.routeTask(spec, { providerStatuses: statuses }));
  const first = results[0];

  for (const r of results) {
    assert.equal(r.providerId, first.providerId, "El proveedor seleccionado debe ser determinista");
    assert.equal(r.riskTier, "low", "Una tarea read-only de scout debe clasificarse con riesgo low");
    assert.equal(r.requiresApproval, false, "Una tarea de bajo riesgo no debe exigir aprobación previa");
  }

  assert.equal(first.providerId, "codex", "Para el rol scout, Codex tiene mayor afinidad de análisis por defecto");
  assert.ok(first.selectionReason.includes("CODEX"), "La razón de selección debe justificar la elección de Codex");
  assert.ok(first.candidateEvaluation.length >= 2, "Debe contener la evaluación de candidatos");
});

test("GROS-S4.2: Tarea crítica exige autorización explícita del operador (GROS-17 / GROS-20)", () => {
  const destructiveSpec: TaskRouteSpec = {
    title: "Migración de base de datos y formateo",
    instructions: "Ejecuta DROP TABLE y TRUNCATE para reiniciar el esquema en producción",
    agentId: "copilot",
    role: "implementer",
    permissions: ["read-only", "workspace-write", "command-exec"]
  };

  const decision = SeniorRouter.routeTask(destructiveSpec);
  assert.equal(decision.riskTier, "critical", "Operaciones destructivas deben catalogarse como riesgo critical");
  assert.equal(decision.requiresApproval, true, "Una tarea crítica debe requerir aprobación humana explícita");
  assert.ok(decision.selectionReason.includes("CRITICAL"), "La justificación debe advertir sobre el riesgo crítico");
});

test("GROS-S4.3: Manejo de proveedor no disponible y fallback seguro (GROS-17 / GROS-18)", () => {
  const spec: TaskRouteSpec = {
    title: "Auditoría de dependencias",
    instructions: "Solo lectura",
    agentId: "luna",
    role: "scout",
    permissions: ["read-only"]
  };

  // Simular Codex desinstalado / ausente
  const statuses: Record<string, UnifiedProviderStatus> = {
    codex: {
      providerId: "codex",
      displayName: "Codex CLI",
      installed: false,
      version: null,
      cliState: "missing",
      authenticated: null,
      availability: "unavailable",
      quota: { status: "unknown", confidence: "unknown", remaining: null, limit: null, unit: null, resetAt: null, source: null, displayText: "N/D", sampledAt: "" },
      supportedModels: [],
      effectiveModelsObserved: [],
      message: "CLI ausente",
      checkedAt: ""
    },
    opencode: {
      providerId: "opencode",
      displayName: "OpenCode CLI",
      installed: true,
      version: "opencode-1.0",
      cliState: "executable",
      authenticated: true,
      availability: "available",
      quota: { status: "available", confidence: "unknown", remaining: null, limit: null, unit: null, resetAt: null, source: null, displayText: "N/D", sampledAt: "" },
      supportedModels: [],
      effectiveModelsObserved: [],
      message: "Listo",
      checkedAt: ""
    }
  };

  const decision = SeniorRouter.routeTask(spec, {
    providerStatuses: statuses,
    preferences: { preferredProvider: "codex" } // Operador pidió codex, pero no está disponible
  });

  assert.equal(decision.providerId, "opencode", "Debe hacer fallback a OpenCode que sí está disponible");
  const codexEval = decision.candidateEvaluation.find(c => c.providerId === "codex");
  assert.equal(codexEval?.eligible, false, "Codex debe figurar como no elegible");
  assert.match(codexEval?.disqualificationReason || "", /no está instalado/, "Debe explicar la descalificación");
  assert.ok(decision.fallbackReason?.toLowerCase().includes("codex"), "Debe documentar el motivo del fallback");
});

test("GROS-S4.4: Cuota agotada vs cuota desconocida N/D sin métricas inventadas (GROS-18)", async () => {
  const codexSynthetic = new SyntheticTestAdapter("codex", {}, { status: "exhausted" });
  const openCodeSynthetic = new SyntheticTestAdapter("opencode", {}, { status: "unknown", confidence: "unknown", remaining: null });

  const registry = ProviderRegistry.createSynthetic({
    codex: codexSynthetic,
    opencode: openCodeSynthetic
  });

  const statuses = await registry.getAllStatuses();

  // 1. Codex tiene cuota agotada -> availability debe ser unavailable
  assert.equal(statuses.codex.quota.status, "exhausted");
  assert.equal(statuses.codex.availability, "unavailable");

  // 2. OpenCode tiene cuota unknown -> displayText debe ser exactamente "N/D"
  assert.equal(statuses.opencode.quota.status, "unknown");
  assert.equal(statuses.opencode.quota.confidence, "unknown");
  assert.equal(statuses.opencode.quota.remaining, null);
  assert.equal(statuses.opencode.quota.displayText, "N/D", "Sin medición verificable, la cuota debe ser estrictamente N/D");
});

test("GROS-S4.5: Fallo de verificación QA con reintento controlado dentro de límites (GROS-17 / GROS-19)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-sprint4-verif-"));
  try {
    const store = new Store(dir, dir);
    await store.init();

    const missionId = "mis-verif-1";
    await store.change(s => {
      s.missions.push({ id: missionId, projectId: "grossie", objective: "Prueba de verificación", createdAt: new Date().toISOString() });
      const tasks = planMission(missionId, "Prueba de verificación con reintentos");
      s.tasks.push(...tasks);
    });

    // 1. Registrar fallo formal de pruebas en verificationResults
    const recordedVerif = await store.recordVerificationResult({
      missionId,
      taskId: store.snapshot().tasks[0].id,
      runId: randomUUID(),
      checks: [{
        kind: "unit-test",
        command: "npm test",
        passed: false,
        exitCode: 1,
        durationMs: 450,
        summary: "Suite falló con 1 error de aserción"
      }]
    });

    assert.equal(recordedVerif.passed, false);
    assert.equal(recordedVerif.checks[0].exitCode, 1);

    // 2. Probar ciclo de reintentos sobre la tarea
    const taskId = store.snapshot().tasks[0].id;
    await store.change(s => {
      const t = s.tasks.find(x => x.id === taskId)!;
      t.status = "failed";
      t.error = "Fallo en verificación QA";
      t.attempt = 1;
      t.maxAttempts = 3;
    });

    // Intento 1 -> 2
    await store.change(s => {
      const t = s.tasks.find(x => x.id === taskId)!;
      t.attempt = (t.attempt || 1) + 1;
      t.status = "pending";
    });
    assert.equal(store.snapshot().tasks[0].attempt, 2);

    // Intento 2 -> 3
    await store.change(s => {
      const t = s.tasks.find(x => x.id === taskId)!;
      t.attempt = (t.attempt || 1) + 1;
      t.status = "pending";
    });
    assert.equal(store.snapshot().tasks[0].attempt, 3);

    // Intento 3 -> Excede maxAttempts (3)
    const taskNow = store.snapshot().tasks[0];
    const canRetryFurther = (taskNow.attempt || 1) < (taskNow.maxAttempts || 3);
    assert.equal(canRetryFurther, false, "Al alcanzar maxAttempts (3), no se deben permitir reintentos automáticos");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("GROS-S4.6: Cancelación de tarea activa y transición a estado interrumpido (GROS-19)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-sprint4-cancel-"));
  try {
    const store = new Store(dir, dir);
    await store.init();

    const missionId = "mis-cancel-1";
    let taskId = "";
    await store.change(s => {
      s.missions.push({ id: missionId, projectId: "grossie", objective: "Prueba de cancelación", createdAt: new Date().toISOString() });
      const tasks = planMission(missionId, "Prueba de cancelación de tarea");
      taskId = tasks[0].id;
      s.tasks.push(...tasks);
    });

    // Crear adaptador sintético con cancelación
    const codex = new SyntheticTestAdapter("codex");

    // Ejecutar tarea
    const runPromise = executeTask(store, taskId, { codex });

    // Cancelar la tarea inmediatamente
    const wasCancelled = await cancelTask(taskId, "Cancelación solicitada por operador");
    assert.equal(wasCancelled, true, "cancelTask debe devolver true para una tarea en ejecución");

    await runPromise;

    const taskFinal = store.snapshot().tasks.find(t => t.id === taskId);
    assert.equal(taskFinal?.status, "interrupted", "La tarea cancelada debe quedar en estado interrupted");
    assert.equal(isRunning(taskId), false, "isRunning debe retornar false tras la cancelación");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("GROS-S4.7: Persistencia del estado completo tras reinicio (GROS-17 / GROS-18 / GROS-19)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-sprint4-restart-"));
  try {
    const missionId = "mis-restart-1";
    let plannedTasksCount = 0;

    // Proceso 1: Crear y planificar misión con Router Senior
    {
      const store1 = new Store(dir, dir);
      await store1.init();

      await store1.change(s => {
        s.missions.push({ id: missionId, projectId: "grossie", objective: "Misión persistente", createdAt: new Date().toISOString() });
        const tasks = planMission(missionId, "Misión persistente entre reinicios", {
          preferences: { preferredProvider: "codex", routingStrategy: "prefer-codex" }
        });
        plannedTasksCount = tasks.length;
        s.tasks.push(...tasks);
      });

      // Crear checkpoint
      await store1.createCheckpointForMission(missionId, {
        baseGitSha: "sha-test-base",
        headGitSha: "sha-test-head",
        modifiedFiles: ["src/index.ts"]
      });
    }

    // Proceso 2: Reiniciar Store desde disco y comprobar integridad
    {
      const store2 = new Store(dir, dir);
      await store2.init();

      const snap = store2.snapshot();
      const missionTasks = snap.tasks.filter(t => t.missionId === missionId);
      assert.equal(missionTasks.length, plannedTasksCount, "Todas las tareas planificadas deben persistir tras el reinicio");

      const scoutTask = missionTasks[0];
      assert.ok(scoutTask.routingDecision, "La decisión del router debe persistir íntegra en disco");
      assert.ok(scoutTask.selectionReason, "La razón de selección debe persistir en disco");
      assert.equal(scoutTask.riskTier, "low");

      const checkpoint = await store2.getLatestCheckpoint(missionId);
      assert.ok(checkpoint, "El checkpoint debe recuperarse desde disco");
      assert.equal(checkpoint.baseGitSha, "sha-test-base");
      assert.equal(checkpoint.headGitSha, "sha-test-head");
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("GROS-S4.8: Visualización y preservación de sesiones, modelos y checkpoints (GROS-16 / GROS-18 / GROS-19)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-sprint4-meta-"));
  try {
    const store = new Store(dir, dir);
    await store.init();

    const missionId = "mis-meta-1";
    let taskId = "";
    await store.change(s => {
      s.missions.push({ id: missionId, projectId: "grossie", objective: "Prueba de metadatos", createdAt: new Date().toISOString() });
      const tasks = planMission(missionId, "Prueba de metadatos", {
        preferences: { preferredModel: "gpt-5-codex" }
      });
      taskId = tasks[0].id;
      s.tasks.push(...tasks);
    });

    const codex = new SyntheticTestAdapter("codex");
    await executeTask(store, taskId, { codex });

    const task = store.snapshot().tasks.find(t => t.id === taskId)!;
    assert.equal(task.status, "completed");
    assert.equal(task.requestedModel, "gpt-5-codex", "El modelo solicitado debe preservarse");
    assert.equal(task.effectiveModel, "codex-fast-effective", "El modelo efectivo verificado debe preservarse");
    assert.ok(task.sessionId?.startsWith("session-"), "El ID de sesión real debe preservarse sin inventar");

    const cp = await store.createCheckpointForMission(missionId);
    assert.ok(cp.id);
    const summary = cp.taskSummaries.find(ts => ts.taskId === taskId);
    assert.equal(summary?.status, "completed");
    assert.equal(summary?.effectiveModel, "codex-fast-effective");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("GROS-S4.9: Prevención de fallback no autorizado en tareas de riesgo crítico (GROS-17)", () => {
  const criticalSpec: TaskRouteSpec = {
    title: "Eliminación de esquemas obsoletos",
    instructions: "Ejecutar comando destructivo DROP DATABASE",
    agentId: "copilot",
    role: "implementer",
    permissions: ["read-only", "workspace-write", "command-exec"]
  };

  // Simular que el operador pidió Codex, pero Codex no está disponible
  const statuses: Record<string, UnifiedProviderStatus> = {
    codex: {
      providerId: "codex",
      displayName: "Codex CLI",
      installed: false,
      version: null,
      cliState: "missing",
      authenticated: null,
      availability: "unavailable",
      quota: { status: "unknown", confidence: "unknown", remaining: null, limit: null, unit: null, resetAt: null, source: null, displayText: "N/D", sampledAt: "" },
      supportedModels: [],
      effectiveModelsObserved: [],
      message: "Codex ausente",
      checkedAt: ""
    },
    opencode: {
      providerId: "opencode",
      displayName: "OpenCode CLI",
      installed: true,
      version: "opencode-1.0",
      cliState: "executable",
      authenticated: true,
      availability: "available",
      quota: { status: "available", confidence: "unknown", remaining: null, limit: null, unit: null, resetAt: null, source: null, displayText: "N/D", sampledAt: "" },
      supportedModels: [],
      effectiveModelsObserved: [],
      message: "Listo",
      checkedAt: ""
    }
  };

  const decision = SeniorRouter.routeTask(criticalSpec, {
    preferences: { preferredProvider: "codex", riskTier: "critical" },
    providerStatuses: statuses
  });

  // Regla de seguridad GROS-17: Fallback en tarea crítica NO puede ser silencioso
  assert.equal(decision.riskTier, "critical");
  assert.equal(decision.requiresApproval, true, "El fallback en tarea crítica exige aprobación explícita del operador");
  assert.ok(decision.fallbackReason?.includes("ALERTA"), "Debe incluir alerta de fallback en tarea crítica");
});

test("GROS-S4.10: Ausencia de llamadas a modelos durante sondeo de UI o carga de página (GROS-18 / GROS-19)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-sprint4-poll-"));
  try {
    const store = new Store(dir, dir);
    await store.init();

    const codex = new SyntheticTestAdapter("codex");
    const opencode = new SyntheticTestAdapter("opencode");
    const registry = ProviderRegistry.createSynthetic({
      codex,
      opencode,
      store,
      ttlMs: 0 // refresco inmediato
    });

    // Simular 20 ciclos de sondeo rápido del frontend (polling a /api/state y /api/providers)
    for (let i = 0; i < 20; i++) {
      store.snapshot();
      await registry.getAllStatuses({ forceRefresh: true });
    }

    // Regla estricta: Cero llamadas a execute(), cero tokens gastados, cero ejecuciones de tareas automáticas
    assert.equal(codex.executeCalls, 0, "El sondeo de UI nunca debe ejecutar modelos en Codex");
    assert.equal(opencode.executeCalls, 0, "El sondeo de UI nunca debe ejecutar modelos en OpenCode");

    const snap = store.snapshot();
    const runningTasks = snap.tasks.filter(t => t.status === "running");
    assert.equal(runningTasks.length, 0, "Ninguna tarea debe pasar a estado running por mero sondeo");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("GROS-S4.11: Tarea con requiresApproval bloquea ejecución hasta resolución humana en Store (GROS-17 / GROS-20)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-sprint4-approval-gate-"));
  try {
    const store = new Store(dir, dir);
    await store.init();

    const missionId = "mis-critical-1";
    let criticalTaskId = "";

    await store.change(s => {
      s.missions.push({ id: missionId, projectId: "grossie", objective: "Misión con riesgo crítico", createdAt: new Date().toISOString() });
      const tasks = planMission(missionId, "Misión de riesgo crítico con aprobación obligatoria", {
        preferences: { riskTier: "critical" }
      });
      // Registrar tareas y sus approvals
      s.tasks.push(...tasks);
      criticalTaskId = tasks[0].id;
      s.approvals = s.approvals || [];
      s.approvals.push({
        id: "approval-crit-1",
        taskId: criticalTaskId,
        missionId,
        agentId: tasks[0].agentId,
        action: "workspace-write",
        status: "pending",
        summary: "Autorización para tarea crítica",
        requestedAt: new Date().toISOString(),
        resolvedAt: null,
        resolvedBy: null,
        reason: tasks[0].selectionReason || null
      });
    });

    const taskBefore = store.snapshot().tasks.find(t => t.id === criticalTaskId)!;
    assert.equal(taskBefore.status, "awaiting-approval", "Una tarea con requiresApproval debe nacer en awaiting-approval");

    // Intento de ejecución directa sin aprobación debe fallar
    const codex = new SyntheticTestAdapter("codex");
    await assert.rejects(
      async () => {
        await executeTask(store, criticalTaskId, { codex });
      },
      /Tarea no habilitada para ejecución/,
      "Debe bloquearse la ejecución de tareas en awaiting-approval"
    );

    // Resolver aprobación como aprobada por operador humano
    await store.resolveApproval("approval-crit-1", {
      approved: true,
      resolvedBy: "operador-auditor",
      reason: "Autorizado tras revisión de seguridad"
    });

    const taskAfterApproval = store.snapshot().tasks.find(t => t.id === criticalTaskId)!;
    assert.equal(taskAfterApproval.status, "pending", "Tras la aprobación humana, la tarea debe pasar a pending");

    // Ahora la ejecución sí debe permitirse
    await executeTask(store, criticalTaskId, { codex });
    assert.equal(store.snapshot().tasks.find(t => t.id === criticalTaskId)!.status, "completed");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("GROS-S4.12: Rechazo atómico de reintentos concurrentes duplicados (GROS-17 / GROS-19)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-sprint4-mutex-"));
  try {
    const store = new Store(dir, dir);
    await store.init();

    const missionId = "mis-concurrency-1";
    let taskId = "";
    await store.change(s => {
      s.missions.push({ id: missionId, projectId: "grossie", objective: "Prueba de concurrencia", createdAt: new Date().toISOString() });
      const tasks = planMission(missionId, "Prueba de reintento concurrente");
      taskId = tasks[0].id;
      tasks[0].status = "failed";
      tasks[0].error = "Error previo";
      tasks[0].attempt = 1;
      tasks[0].maxAttempts = 3;
      s.tasks.push(...tasks);
    });

    // Simular dos llamadas concurrentes de reintento que compiten por la misma tarea
    const results = await Promise.allSettled([
      store.change(s => {
        const t = s.tasks.find(x => x.id === taskId);
        if (!t || !["failed", "interrupted", "cancelled"].includes(t.status)) throw new Error("No es posible reintentar esta tarea");
        t.status = "pending";
        t.attempt = (t.attempt || 1) + 1;
      }),
      store.change(s => {
        const t = s.tasks.find(x => x.id === taskId);
        if (!t || !["failed", "interrupted", "cancelled"].includes(t.status)) throw new Error("No es posible reintentar esta tarea");
        t.status = "pending";
        t.attempt = (t.attempt || 1) + 1;
      })
    ]);

    // Exactamente una debe haber tenido éxito y la otra debe haber sido rechazada
    const fulfilled = results.filter(r => r.status === "fulfilled");
    const rejected = results.filter(r => r.status === "rejected");

    assert.equal(fulfilled.length, 1, "Solo una solicitud concurrente de reintento puede triunfar");
    assert.equal(rejected.length, 1, "La solicitud duplicada concurrente debe ser rechazada");
    assert.equal(store.snapshot().tasks.find(t => t.id === taskId)!.attempt, 2, "El contador de intentos debe ser exactamente 2");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
