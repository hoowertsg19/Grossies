import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { GrossieState, Task as LegacyTask } from "../src/domain.ts";
import { canStart, taskRoute } from "../src/planner.ts";
import { buildContext } from "../src/context.ts";
import { Store } from "../src/store.ts";
import {
  buildCheckpointFromState,
  canExecuteWithPermissions,
  canRetryTask,
  createStructuredError,
  toContractTask,
  type ExecutionEvent
} from "../src/contracts/index.ts";
import { parseCodexJsonlLine } from "../src/adapters/codex-jsonl.ts";

const fixturesDir = fileURLToPath(new URL("./fixtures", import.meta.url));

async function loadMissionFixtures(): Promise<{
  healthyMissionState: GrossieState;
  interruptedMissionState: GrossieState;
}> {
  const raw = await readFile(join(fixturesDir, "mission-states.json"), "utf8");
  return JSON.parse(raw) as {
    healthyMissionState: GrossieState;
    interruptedMissionState: GrossieState;
  };
}

test("fixture healthyMissionState valida dependencias, rutas y contexto acotado", async () => {
  const { healthyMissionState } = await loadMissionFixtures();
  const tasks = healthyMissionState.tasks;

  // T1 ya está completada; T2 tiene su única dependencia completada; T3 y T4 siguen bloqueadas
  assert.equal(canStart(tasks[0], tasks), false);
  assert.equal(canStart(tasks[1], tasks), true);
  assert.equal(canStart(tasks[2], tasks), false);
  assert.equal(canStart(tasks[3], tasks), false);

  assert.equal(taskRoute(tasks[0]), "Codex CLI (solo lectura)");
  assert.equal(taskRoute(tasks[2]), "Traspaso manual");

  const context = buildContext(healthyMissionState, tasks[1]);
  assert.match(context, /Finanzas Local Demo/);
  assert.match(context, /decimales exactos en centavos/);
  assert.match(context, /Se identificaron 6 módulos en src\//);
  assert.match(context, /DATOS NO CONFIABLES/);
});

test("fixture interruptedMissionState preserva fallos e interrupciones sin promoverlos como pendientes", async () => {
  const { interruptedMissionState } = await loadMissionFixtures();
  const checkpoint = buildCheckpointFromState(interruptedMissionState, "mission-rec-01", {
    baseGitSha: "52a7f19",
    modifiedFiles: []
  });

  // Solo task-rec-4 está realmente en pending
  assert.deepEqual(checkpoint.pendingTaskIds, ["task-rec-4"]);
  assert.equal(checkpoint.taskSummaries.length, 4);

  const interruptedSummary = checkpoint.taskSummaries.find(t => t.taskId === "task-rec-2");
  assert.ok(interruptedSummary);
  assert.equal(interruptedSummary.status, "interrupted");
  assert.equal(interruptedSummary.hasOutput, false);
  assert.equal(interruptedSummary.provenance, null);
  assert.match(interruptedSummary.error?.message ?? "", /Proceso interrumpido/);

  const failedSummary = checkpoint.taskSummaries.find(t => t.taskId === "task-rec-3");
  assert.ok(failedSummary);
  assert.equal(failedSummary.status, "failed");
  assert.equal(failedSummary.hasOutput, true);
  assert.equal(failedSummary.provenance?.trust, "untrusted-ai-output");

  // Ambas tareas (interrupted y failed) permiten primer reintento según política por defecto
  const contractInterrupted = toContractTask(interruptedMissionState.tasks[1]);
  const contractFailed = toContractTask(interruptedMissionState.tasks[2]);
  assert.equal(canRetryTask(contractInterrupted), true);
  assert.equal(canRetryTask(contractFailed), true);
});

test("fixture execution-events.jsonl tolera líneas malformadas y extrae modelo efectivo y salida final", async () => {
  const raw = await readFile(join(fixturesDir, "execution-events.jsonl"), "utf8");
  const lines = raw.split(/\r?\n/).filter(Boolean);

  const validEvents: ExecutionEvent[] = [];
  let ignoredOrMalformed = 0;

  for (const line of lines) {
    const parsed = parseCodexJsonlLine(line, {
      runId: "run-fixture-100",
      taskId: "task-fin-1",
      missionId: "mission-fin-01",
      requestedModel: null
    });
    if (parsed.status === "event" && parsed.event) {
      validEvents.push(parsed.event);
    } else {
      ignoredOrMalformed++;
    }
  }

  assert.equal(validEvents.length, 3);
  assert.equal(ignoredOrMalformed, 2);
  assert.equal(validEvents[0].kind, "run.started");
  assert.equal(validEvents[0].effectiveModel, null);
  assert.equal(validEvents[0].modelVerified, false);

  const completed = validEvents[2];
  assert.equal(completed.kind, "run.completed");
  assert.equal(completed.effectiveModel, "gpt-5-codex");
  assert.equal(completed.modelVerified, true);
  assert.equal(completed.tokensUsed?.total, 600);
  assert.match(completed.finalOutput ?? "", /6 módulos en src\//);
});

test("manejo defensivo ante datos malformados, referencias inexistentes y errores no recuperables", async () => {
  const { healthyMissionState } = await loadMissionFixtures();

  // Misión inexistente en buildCheckpointFromState debe lanzar error controlado
  assert.throws(
    () => buildCheckpointFromState(healthyMissionState, "mission-inexistente"),
    /Misión inexistente/
  );

  // Tarea que apunta a misión inexistente en buildContext debe lanzar error controlado
  const orphanTask: LegacyTask = {
    ...healthyMissionState.tasks[0],
    missionId: "orphan-mission"
  };
  assert.throws(
    () => buildContext(healthyMissionState, orphanTask),
    /Proyecto o misión inexistente/
  );

  // Dependencia inexistente en dependsOn impide iniciar la tarea
  const taskWithBrokenDep: LegacyTask = {
    ...healthyMissionState.tasks[1],
    dependsOn: ["task-que-no-existe"]
  };
  assert.equal(canStart(taskWithBrokenDep, healthyMissionState.tasks), false);

  // Categorías validation y permission nunca deben reintentarse automáticamente
  const nonRetryableTask = toContractTask(healthyMissionState.tasks[0]);
  nonRetryableTask.status = "failed";
  nonRetryableTask.attempt = 1;
  nonRetryableTask.structuredError = createStructuredError({
    code: "EINVAL",
    category: "validation",
    message: "Payload inválido"
  });
  assert.equal(canRetryTask(nonRetryableTask), false);

  // Solicitud con múltiples alcances donde uno no está autorizado debe fallar
  const check = canExecuteWithPermissions(
    { permissions: ["read-only", "git-worktree"] },
    ["read-only", "command-exec"],
    "approved"
  );
  assert.equal(check.allowed, false);
  assert.match(check.reason ?? "", /command-exec/);
});

test("Store recorta el historial de eventos a máximo 150 entradas sin perder misiones ni tareas", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-events-cap-"));
  try {
    const store = new Store(dir, dir);
    await store.init();
    await store.change(s => {
      for (let i = 1; i <= 180; i++) {
        store.event(s, "test.event", `Evento número ${i}`);
      }
    });
    const snap = store.snapshot();
    assert.equal(snap.events.length, 150);
    assert.equal(snap.events[0].message, "Evento número 31");
    assert.equal(snap.events[149].message, "Evento número 180");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
