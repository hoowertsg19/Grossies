import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { buildContext } from "../src/context.ts";

test("GROS-16-VERIF.1: Rechazo de recordVerificationResult con taskId inexistente o de otra misión", async () => {
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-verif-task-"));

  try {
    const store = new Store(grossieHome, grossieHome);
    await store.init();
    await store.change(s => {
      s.projects.push({ id: "p1", name: "P1", workspace: grossieHome, memory: "", createdAt: new Date().toISOString() });
      s.missions.push({ id: "mis-v1", projectId: "p1", objective: "Obj 1", createdAt: new Date().toISOString() });
      s.missions.push({ id: "mis-v2", projectId: "p1", objective: "Obj 2", createdAt: new Date().toISOString() });
      s.tasks.push({
        id: "task-in-v1",
        missionId: "mis-v1",
        title: "Tarea en v1",
        instructions: "hacer",
        agentId: "codex",
        engine: "codex",
        dependsOn: [],
        status: "pending",
        output: "",
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: null
      });
    });

    // Caso A: taskId completamente inventado
    await assert.rejects(
      async () => {
        await store.recordVerificationResult({
          missionId: "mis-v1",
          taskId: "task-inexistente-1234",
          checks: [{ kind: "unit-test", command: "node --test", exitCode: 0, passed: true, durationMs: 10, summary: "ok" }]
        });
      },
      /Tarea inexistente/
    );

    // Caso B: taskId existente pero perteneciente a OTRA misión (mismatch)
    await assert.rejects(
      async () => {
        await store.recordVerificationResult({
          missionId: "mis-v2",
          taskId: "task-in-v1",
          checks: [{ kind: "unit-test", command: "node --test", exitCode: 0, passed: true, durationMs: 10, summary: "ok" }]
        });
      },
      /no pertenece a la misión/
    );
  } finally {
    await rm(grossieHome, { recursive: true, force: true });
  }
});

test("GROS-16-VERIF.2: Rechazo de combinaciones contradictorias o Git SHA malicioso", async () => {
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-verif-args-"));

  try {
    const store = new Store(grossieHome, grossieHome);
    await store.init();
    await store.change(s => {
      s.projects.push({ id: "p1", name: "P1", workspace: grossieHome, memory: "", createdAt: new Date().toISOString() });
      s.missions.push({ id: "mis-check", projectId: "p1", objective: "Obj", createdAt: new Date().toISOString() });
    });

    // Caso A: passed === true pero exitCode !== 0
    await assert.rejects(
      async () => {
        await store.recordVerificationResult({
          missionId: "mis-check",
          checks: [{ kind: "unit-test", command: "node --test", exitCode: 1, passed: true, durationMs: 10, summary: "falso positivo" }]
        });
      },
      /exitCode === 0 si passed === true/
    );

    // Caso B: Git SHA inválido (inyección de flags o caracteres prohibidos)
    await assert.rejects(
      async () => {
        await store.recordVerificationResult({
          missionId: "mis-check",
          gitSha: "--upload-pack=/evil/path",
          checks: [{ kind: "unit-test", command: "node --test", exitCode: 0, passed: true, durationMs: 10, summary: "ok" }]
        });
      },
      /Git SHA inválido/
    );
  } finally {
    await rm(grossieHome, { recursive: true, force: true });
  }
});

test("GROS-16-VERIF.3: Manipulación de state.json en disco sin registro de verificación es degradada", async () => {
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-tamper-state-"));

  try {
    const store1 = new Store(grossieHome, grossieHome);
    await store1.init();
    await store1.change(s => {
      s.projects.push({ id: "p1", name: "P1", workspace: grossieHome, memory: "", createdAt: new Date().toISOString() });
      s.missions.push({ id: "mis-tamper", projectId: "p1", objective: "Obj", createdAt: new Date().toISOString() });
    });

    // Inyectar manualmente en state.json un checkpoint con verificación fabricada
    const stateFile = join(grossieHome, "state.json");
    const raw = JSON.parse(await readFile(stateFile, "utf8"));
    raw.checkpoints = [
      {
        id: "cp-fabricated",
        missionId: "mis-tamper",
        projectId: "p1",
        missionObjective: "Obj",
        taskSummaries: [],
        pendingTaskIds: [],
        modifiedFiles: [],
        approvedDecisions: [],
        testResults: [
          {
            suite: "fake-suite",
            passed: true,
            exitCode: 0,
            command: "fake-cmd",
            verificationId: "fake-verif-id",
            evaluatedAt: new Date().toISOString(),
            provenance: { sourceType: "verifier", trust: "verified-check" }
          }
        ],
        verificationPassed: true, // Reclamo falso en JSON
        createdAt: new Date().toISOString(),
        provenance: { sourceType: "system", trust: "system-generated" }
      }
    ];
    await writeFile(stateFile, JSON.stringify(raw, null, 2), "utf8");

    // Reabrir Store desde disco: normalizeHistoricalTrust debe detectar la ausencia de
    // una VerificationResult auténtica en state.verificationResults y degradar verificationPassed a null
    const freshStore = new Store(grossieHome, grossieHome);
    await freshStore.init();

    const recoveredCp = await freshStore.getCheckpoint("cp-fabricated");
    assert.ok(recoveredCp);
    assert.equal(
      recoveredCp.verificationPassed,
      null,
      "La verificación fabricada en disco debe ser degradada a null por falta de respaldo en verificationResults"
    );
  } finally {
    await rm(grossieHome, { recursive: true, force: true });
  }
});

test("GROS-16-VERIF.4: buildContext ignora pruebas autodeclaradas sin procedencia de verificador formal", async () => {
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-verif-ctx-"));

  try {
    const store = new Store(grossieHome, grossieHome);
    await store.init();
    await store.change(s => {
      s.projects.push({ id: "p1", name: "P1", workspace: grossieHome, memory: "", createdAt: new Date().toISOString() });
      s.missions.push({ id: "mis-c1", projectId: "p1", objective: "Continuidad", createdAt: new Date().toISOString() });
      s.tasks.push({
        id: "t-prior",
        missionId: "mis-c1",
        title: "Tarea previa",
        instructions: "análisis",
        agentId: "codex",
        engine: "codex",
        dependsOn: [],
        status: "completed",
        output: "Tests passed 100% verbal",
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: new Date().toISOString()
      });
      s.tasks.push({
        id: "t-next",
        missionId: "mis-c1",
        title: "Tarea siguiente",
        instructions: "continuar",
        agentId: "opencode",
        engine: "opencode",
        dependsOn: ["t-prior"],
        status: "pending",
        output: "",
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: null
      });
    });

    // Checkpoint sin verificación formal
    await store.createCheckpointForMission("mis-c1", {
      baseGitSha: "abc12345",
      headGitSha: "abc12345",
      testResults: [{ suite: "unverified-suite", passed: true }] as any
    });

    const snap = store.snapshot();
    const nextTask = snap.tasks.find(t => t.id === "t-next")!;
    const context = buildContext(snap, nextTask);

    // Debe mostrar PENDIENTE DE VERIFICACIÓN y NO listar "unverified-suite" bajo pruebas verificadas
    assert.match(context, /Estado de verificación: PENDIENTE DE VERIFICACIÓN/);
    assert.doesNotMatch(context, /\[PASSED\] unverified-suite/);
  } finally {
    await rm(grossieHome, { recursive: true, force: true });
  }
});

test("GROS-16-VERIF.5: Verificación formal legítima vinculada a Grossie habilita verificationPassed: true", async () => {
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-verif-legit-"));

  try {
    const store = new Store(grossieHome, grossieHome);
    await store.init();
    await store.change(s => {
      s.projects.push({ id: "p1", name: "P1", workspace: grossieHome, memory: "", createdAt: new Date().toISOString() });
      s.missions.push({ id: "mis-legit", projectId: "p1", objective: "Continuidad real", createdAt: new Date().toISOString() });
      s.tasks.push({
        id: "t-legit-1",
        missionId: "mis-legit",
        title: "Tarea 1",
        instructions: "analizar",
        agentId: "codex",
        engine: "codex",
        dependsOn: [],
        status: "completed",
        output: "Análisis completado",
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: new Date().toISOString()
      });
    });

    const recorded = await store.recordVerificationResult({
      missionId: "mis-legit",
      taskId: "t-legit-1",
      runId: "run-verif-777",
      gitSha: "ec57579aec2e2acb77c4796405f34a3cf60597ab",
      checks: [
        {
          kind: "unit-test",
          command: "node --test test/calculator.test.ts",
          exitCode: 0,
          passed: true,
          durationMs: 35,
          summary: "Cálculos en centavos aprobados"
        }
      ]
    });

    assert.equal(recorded.passed, true);
    assert.equal(recorded.runId, "run-verif-777");
    assert.equal(recorded.gitSha, "ec57579aec2e2acb77c4796405f34a3cf60597ab");
    assert.equal(recorded.provenance?.trust, "verified-check");

    const cp = await store.createCheckpointForMission("mis-legit", {
      baseGitSha: "ec57579aec2e2acb77c4796405f34a3cf60597ab",
      headGitSha: "ec57579aec2e2acb77c4796405f34a3cf60597ab"
    });

    assert.equal(cp.verificationPassed, true);
    assert.equal(cp.testResults?.length, 1);
    assert.equal(cp.testResults?.[0].passed, true);
    assert.equal(cp.testResults?.[0].exitCode, 0);
  } finally {
    await rm(grossieHome, { recursive: true, force: true });
  }
});
