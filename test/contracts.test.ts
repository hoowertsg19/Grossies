import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENTS } from "../src/domain.ts";
import { planMission } from "../src/planner.ts";
import { Store } from "../src/store.ts";
import {
  canExecuteWithPermissions,
  canRetryTask,
  createStructuredError,
  createUnknownQuota
} from "../src/contracts/validators.ts";
import {
  buildCheckpointFromState,
  summarizeCheckpointTask,
  toContractAgent,
  toContractTask
} from "../src/contracts/legacy-bridge.ts";
import type {
  CheckpointTaskSummary,
  ExecutionEvent,
  ExecutionInput,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderHealth,
  QuotaSnapshot,
  TaskStatus
} from "../src/contracts/index.ts";

test("adapta agentes y tareas v0.1 a contratos sin falsificar el modelo efectivo", () => {
  const contractAgent = toContractAgent(AGENTS[1]); // Luna
  assert.equal(contractAgent.id, "luna");
  assert.equal(contractAgent.providerId, "codex");
  assert.deepEqual(contractAgent.permissions, ["read-only"]);
  assert.equal(contractAgent.preferredModel, null);

  const legacyTasks = planMission("mission-1", "Auditar contratos del core");
  const contractTask = toContractTask(legacyTasks[0]);
  assert.equal(contractTask.providerId, "codex");
  assert.equal(contractTask.requestedModel, null);
  assert.equal(contractTask.effectiveModel, null);
  assert.equal(contractTask.modelVerified, false);
  assert.deepEqual(contractTask.permissions, ["read-only"]);
});

test("TaskStatus unificado soporta awaiting-approval tanto en Task como en CheckpointTaskSummary", () => {
  const legacyTask = planMission("mission-approval", "Validar estado awaiting-approval")[0];
  const contractTask = toContractTask(legacyTask);
  const status: TaskStatus = "awaiting-approval";
  contractTask.status = status;
  contractTask.approvalStatus = "pending";

  const summary: CheckpointTaskSummary = summarizeCheckpointTask({
    ...legacyTask,
    status: "awaiting-approval",
    output: ""
  });

  assert.equal(contractTask.status, "awaiting-approval");
  assert.equal(summary.status, "awaiting-approval");
  assert.equal(summary.hasOutput, false);
  assert.equal(summary.provenance, null);
});

test("createUnknownQuota reporta estado y confianza desconocidos sin inventar porcentajes", () => {
  const quota = createUnknownQuota("codex", "2026-11-06T12:00:00.000Z");
  assert.equal(quota.providerId, "codex");
  assert.equal(quota.status, "unknown");
  assert.equal(quota.confidence, "unknown");
  assert.equal(quota.remaining, null);
  assert.equal(quota.limit, null);
  assert.equal(quota.source, null);
});

test("canExecuteWithPermissions rechaza permisos vacíos y exige aprobación humana para escritura", () => {
  const readOnlyAgent = toContractAgent(AGENTS[1]);

  // Permisos vacíos deben denegarse siempre
  const deniedEmpty = canExecuteWithPermissions(readOnlyAgent, [], "approved");
  assert.equal(deniedEmpty.allowed, false);
  assert.match(deniedEmpty.reason ?? "", /permiso explícito/);

  // Permiso read-only permitido sin requerir aprobación especial
  assert.deepEqual(
    canExecuteWithPermissions(readOnlyAgent, ["read-only"], "not-required"),
    { allowed: true, reason: null }
  );

  // Permiso no asignado al agente es denegado
  const deniedByScope = canExecuteWithPermissions(readOnlyAgent, ["workspace-write"], "approved");
  assert.equal(deniedByScope.allowed, false);
  assert.match(deniedByScope.reason ?? "", /workspace-write/);

  // Permiso de escritura asignado pero sin aprobación humana es denegado
  const writePermissions: ("read-only" | "workspace-write")[] = ["read-only", "workspace-write"];
  const deniedWithoutApproval = canExecuteWithPermissions(
    { permissions: writePermissions },
    ["workspace-write"],
    "pending"
  );
  assert.equal(deniedWithoutApproval.allowed, false);
  assert.match(deniedWithoutApproval.reason ?? "", /aprobación humana/);

  // Permiso de escritura asignado + aprobación humana aprobada es permitido
  const approvedWrite = canExecuteWithPermissions(
    { permissions: writePermissions },
    ["workspace-write"],
    "approved"
  );
  assert.equal(approvedWrite.allowed, true);
});

test("canRetryTask respeta límite de intentos y categorías de error recuperables", () => {
  const baseTask = toContractTask(planMission("m", "Probar reintentos seguros")[0]);
  baseTask.status = "failed";
  baseTask.attempt = 1;
  baseTask.structuredError = createStructuredError({
    code: "ETIMEDOUT",
    category: "timeout",
    message: "Tiempo agotado esperando al proveedor"
  });
  assert.equal(canRetryTask(baseTask), true);

  baseTask.attempt = 2;
  assert.equal(canRetryTask(baseTask), false);

  baseTask.attempt = 1;
  baseTask.structuredError = createStructuredError({
    code: "EAUTH",
    category: "auth",
    message: "Sesión expirada en CLI"
  });
  assert.equal(canRetryTask(baseTask), false);
});

test("ProviderAdapter soporta streaming de eventos, modelo efectivo y cancelación", async () => {
  const cancelledRuns = new Set<string>();

  const stubAdapter: ProviderAdapter = {
    id: "codex",
    async health(): Promise<ProviderHealth> {
      return {
        providerId: "codex",
        installed: true,
        authenticated: true,
        version: "0.1.0-stub",
        message: "CLI instalada y sesión activa",
        checkedAt: "2026-11-06T12:00:00.000Z"
      };
    },
    async capabilities(): Promise<ProviderCapabilities> {
      return {
        providerId: "codex",
        models: ["codex-default"],
        readOnlyByDefault: true,
        supportsSandbox: true,
        supportsStreaming: true,
        supportsCancellation: true,
        supportsWorktreeIsolation: true
      };
    },
    async quota(): Promise<QuotaSnapshot> {
      return createUnknownQuota("codex");
    },
    async *execute(input: ExecutionInput, signal?: AbortSignal): AsyncIterable<ExecutionEvent> {
      yield {
        id: "ev-1",
        runId: input.runId,
        taskId: input.taskId,
        missionId: input.missionId,
        providerId: "codex",
        requestedModel: input.requestedModel,
        effectiveModel: null,
        modelVerified: false,
        kind: "run.started",
        timestamp: "2026-11-06T12:00:01.000Z",
        message: "Iniciando ejecución"
      };
      if (signal?.aborted || cancelledRuns.has(input.runId)) {
        yield {
          id: "ev-2",
          runId: input.runId,
          taskId: input.taskId,
          missionId: input.missionId,
          providerId: "codex",
          requestedModel: input.requestedModel,
          effectiveModel: null,
          modelVerified: false,
          kind: "run.cancelled",
          timestamp: "2026-11-06T12:00:02.000Z",
          message: "Ejecución cancelada por el usuario"
        };
        return;
      }
      yield {
        id: "ev-3",
        runId: input.runId,
        taskId: input.taskId,
        missionId: input.missionId,
        providerId: "codex",
        requestedModel: input.requestedModel,
        effectiveModel: "gpt-5-codex",
        modelVerified: true,
        kind: "run.completed",
        timestamp: "2026-11-06T12:00:03.000Z",
        message: "Completado",
        finalOutput: "Diagnóstico completado",
        tokensUsed: { input: 120, output: 80, total: 200 }
      };
    },
    async cancel(runId: string): Promise<void> {
      cancelledRuns.add(runId);
    }
  };

  const health = await stubAdapter.health();
  assert.equal(health.installed, true);
  assert.equal(health.authenticated, true);

  const controller = new AbortController();
  await stubAdapter.cancel("run-cancel-1");
  controller.abort();

  const events: ExecutionEvent[] = [];
  for await (const ev of stubAdapter.execute(
    {
      runId: "run-cancel-1",
      taskId: "t-1",
      missionId: "m-1",
      projectId: "grossie",
      workspace: "D:\\Grossie",
      goal: "Auditar",
      instructions: "Solo lectura",
      contextPacket: "Contexto",
      requestedModel: null,
      permissions: ["read-only"],
      timeoutMs: 30_000
    },
    controller.signal
  )) {
    events.push(ev);
  }
  assert.equal(events.length, 2);
  assert.equal(events[1].kind, "run.cancelled");
});

test("buildCheckpointFromState distingue estados reales y no asigna untrusted-ai-output a salidas vacías", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-checkpoint-"));
  try {
    const store = new Store(dir, dir);
    await store.init();
    let taskIds: string[] = [];
    await store.change(s => {
      s.projects[0].memory = "Arquitectura hexagonal sin dependencias externas";
      s.missions.push({
        id: "m-checkpoint",
        projectId: "grossie",
        objective: "Implementar contratos core",
        createdAt: "2026-11-06T12:00:00.000Z"
      });
      const tasks = planMission("m-checkpoint", "Implementar contratos core");
      // T0: completed con salida de IA
      tasks[0].status = "completed";
      tasks[0].output = "Hallazgo del explorador: 6 módulos en src/";
      tasks[0].finishedAt = "2026-11-06T12:05:00.000Z";
      // T1: interrupted sin salida
      tasks[1].status = "interrupted";
      tasks[1].output = "   ";
      tasks[1].error = "Proceso interrumpido";
      // T2: failed con salida parcial
      tasks[2].status = "failed";
      tasks[2].output = "Fallo al aplicar cambios";
      tasks[2].error = "Exit code 1";
      // T3: pending sin salida
      tasks[3].status = "pending";
      tasks[3].output = "";

      taskIds = tasks.map(t => t.id);
      s.tasks.push(...tasks);
    });

    const checkpoint = buildCheckpointFromState(store.snapshot(), "m-checkpoint", {
      baseGitSha: "963473b",
      modifiedFiles: ["src/contracts/index.ts"]
    });

    assert.equal(checkpoint.baseGitSha, "963473b");
    assert.deepEqual(checkpoint.modifiedFiles, ["src/contracts/index.ts"]);
    assert.equal(checkpoint.provenance.trust, "user-approved");
    assert.deepEqual(checkpoint.approvedDecisions, ["Arquitectura hexagonal sin dependencias externas"]);

    // Conserva los 4 resúmenes con sus estados exactos para recuperación supervisada
    assert.equal(checkpoint.taskSummaries.length, 4);
    assert.equal(checkpoint.taskSummaries[0].status, "completed");
    assert.equal(checkpoint.taskSummaries[0].hasOutput, true);
    assert.equal(checkpoint.taskSummaries[0].provenance?.trust, "untrusted-ai-output");

    assert.equal(checkpoint.taskSummaries[1].status, "interrupted");
    assert.equal(checkpoint.taskSummaries[1].hasOutput, false);
    assert.equal(checkpoint.taskSummaries[1].provenance, null);
    assert.equal(checkpoint.taskSummaries[1].error?.message, "Proceso interrumpido");

    assert.equal(checkpoint.taskSummaries[2].status, "failed");
    assert.equal(checkpoint.taskSummaries[2].hasOutput, true);
    assert.equal(checkpoint.taskSummaries[2].provenance?.trust, "untrusted-ai-output");
    assert.equal(checkpoint.taskSummaries[2].error?.message, "Exit code 1");

    assert.equal(checkpoint.taskSummaries[3].status, "pending");
    assert.equal(checkpoint.taskSummaries[3].hasOutput, false);
    assert.equal(checkpoint.taskSummaries[3].provenance, null);

    // pendingTaskIds solo contiene la tarea realmente en estado pending (T3)
    assert.deepEqual(checkpoint.pendingTaskIds, [taskIds[3]]);
    assert.match(checkpoint.nextRecommendedAction, /Supervisar tarea interrupted/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
