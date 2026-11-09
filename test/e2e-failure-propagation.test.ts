import { test } from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Store } from "../src/store.ts";
import { runGitCommand } from "../src/worktree/index.ts";
import {
  cleanupResources,
  launchNodeWorker,
  orchestrate,
  type OrchestrationResult,
  type WorkerExit
} from "../scripts/e2e-handoff-core.ts";

// Pruebas OFFLINE de GROS-16: propagación de fallos del E2E multiproceso.
// Se comprueban códigos de salida REALES de procesos Node.js y estado persistido en disco;
// ningún caso invoca modelos reales (los adaptadores son sintéticos y viven en el harness).

const HARNESS = "test/fixtures/e2e-worker-harness.ts";
const PASSING_TEST = `import { test } from "node:test";\ntest("ok", () => {});\n`;
const FAILING_TEST = `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("falla", () => { assert.equal(1, 2); });\n`;

function isProcessAlive(pid: number): boolean {
  if (pid <= 0 || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function exists(p: string): Promise<boolean> {
  try { await access(p); return true; } catch { return false; }
}

interface Scenario {
  repoDir: string;
  home: string;
  sha: string;
  missionId: string;
  task1: string;
  task2: string;
}

async function seed(fixtureTest: string = PASSING_TEST): Promise<Scenario> {
  const repoDir = await mkdtemp(join(tmpdir(), "grossie-e2e-neg-repo-"));
  const home = await mkdtemp(join(tmpdir(), "grossie-e2e-neg-home-"));
  await runGitCommand(["init", "-b", "main"], repoDir);
  await runGitCommand(["config", "user.name", "Grossie Pipeline"], repoDir);
  await runGitCommand(["config", "user.email", "pipeline@grossie.local"], repoDir);
  await mkdir(join(repoDir, "test"), { recursive: true });
  await writeFile(join(repoDir, "README.md"), "# fixture\n", "utf8");
  await writeFile(join(repoDir, "test", "calculator.test.ts"), fixtureTest, "utf8");
  await runGitCommand(["add", "."], repoDir);
  await runGitCommand(["commit", "-m", "inicial"], repoDir);
  const sha = (await runGitCommand(["rev-parse", "HEAD"], repoDir)).stdout.trim();

  const missionId = "mis-neg-e2e";
  const task1 = "task-neg-codex";
  const task2 = "task-neg-opencode";
  const store = new Store(home, home);
  await store.init();
  const now = () => new Date().toISOString();
  await store.change(s => {
    s.projects.push({ id: "p-neg", name: "Neg", workspace: repoDir, memory: "", createdAt: now() });
    s.missions.push({ id: missionId, projectId: "p-neg", objective: "Propagación de fallos", createdAt: now() });
    s.tasks.push({
      id: task1, missionId, title: "[Codex] análisis", instructions: "analizar", agentId: "codex", engine: "codex",
      dependsOn: [], status: "pending", output: "", error: null, createdAt: now(), finishedAt: null, permissions: ["read-only"]
    });
    s.tasks.push({
      id: task2, missionId, title: "[OpenCode] continuación", instructions: "continuar", agentId: "opencode", engine: "opencode",
      dependsOn: [task1], status: "pending", output: "", error: null, createdAt: now(), finishedAt: null, permissions: ["read-only"]
    });
  });
  return { repoDir, home, sha, missionId, task1, task2 };
}

function workerArgs(sc: Scenario, phase: "a" | "b", scenario: string): string[] {
  return [
    HARNESS,
    `--phase=${phase}`,
    `--scenario=${scenario}`,
    `--grossie-home=${sc.home}`,
    `--fixture-dir=${sc.repoDir}`,
    `--mission-id=${sc.missionId}`,
    `--task-id=${phase === "a" ? sc.task1 : sc.task2}`,
    `--base-sha=${sc.sha}`
  ];
}

interface Run {
  result: OrchestrationResult;
  exits: WorkerExit[];
}

async function run(sc: Scenario, scenA: string, scenB: string, timeoutMs = 60_000): Promise<Run> {
  const exits: WorkerExit[] = [];
  const result = await orchestrate({
    grossieHome: sc.home,
    missionId: sc.missionId,
    task1Id: sc.task1,
    task2Id: sc.task2,
    baseGitSha: sc.sha,
    isProcessAlive,
    launch: async phase => {
      const exit = await launchNodeWorker(workerArgs(sc, phase, phase === "a" ? scenA : scenB), timeoutMs, false);
      exits.push(exit);
      return exit;
    }
  });
  return { result, exits };
}

async function taskState(sc: Scenario, taskId: string): Promise<{ status: string; error: string | null }> {
  const store = new Store(sc.home, sc.home);
  await store.init();
  const t = store.snapshot().tasks.find(x => x.id === taskId);
  assert.ok(t, "la tarea debe existir en el Store persistido");
  return { status: t.status, error: t.error ?? null };
}

const latestCpFile = (sc: Scenario) => join(sc.home, "checkpoints", `latest-${sc.missionId}.json`);

async function cleanup(sc: Scenario): Promise<void> {
  await cleanupResources([sc.repoDir, sc.home], false);
}

test("GROS-16-NEG.1: Codex falla -> A sale con error y B no inicia", async () => {
  const sc = await seed();
  try {
    const { result, exits } = await run(sc, "fail", "ok");
    assert.equal(exits.length, 1, "solo debe haberse lanzado el proceso A");
    assert.equal(exits[0].code, 1);
    assert.equal(result.ok, false);
    assert.equal(result.stage, "A");
    assert.equal(result.workerBStarted, false);
    assert.equal(result.pidB, null);
    assert.equal((await taskState(sc, sc.task1)).status, "failed");
    assert.equal((await taskState(sc, sc.task2)).status, "pending", "la tarea 2 no debe haberse tocado");
    assert.equal(await exists(latestCpFile(sc)), false, "no debe existir checkpoint tras un fallo de A");
  } finally { await cleanup(sc); }
});

test("GROS-16-NEG.2: Codex se cancela -> A sale con error", async () => {
  const sc = await seed();
  try {
    const { result, exits } = await run(sc, "cancel", "ok");
    assert.equal(exits[0].code, 1);
    assert.equal(result.ok, false);
    assert.equal(result.workerBStarted, false);
    assert.equal((await taskState(sc, sc.task1)).status, "interrupted");
  } finally { await cleanup(sc); }
});

test("GROS-16-NEG.3: Timeout de Codex y de worker colgado nunca se declaran éxito", async () => {
  const sc = await seed();
  try {
    // 3a: el adaptador reporta timeout
    const a = await run(sc, "timeout", "ok");
    assert.equal(a.exits[0].code, 1);
    assert.equal(a.result.ok, false);
    assert.equal(a.result.workerBStarted, false);
    const st = await taskState(sc, sc.task1);
    assert.equal(st.status, "failed");
    assert.match(st.error ?? "", /Tiempo límite/);
  } finally { await cleanup(sc); }

  // 3b: el worker se cuelga: el orquestador aplica timeout, mata el proceso y no lanza B
  const sc2 = await seed();
  try {
    const b = await run(sc2, "hang", "ok", 4_000);
    assert.equal(b.exits.length, 1);
    assert.equal(b.exits[0].timedOut, true);
    assert.equal(b.result.ok, false);
    assert.equal(b.result.workerBStarted, false);
    assert.match(b.result.failure ?? "", /tiempo límite/);
    assert.equal(isProcessAlive(b.exits[0].pid), false, "el worker colgado debe haber sido terminado");
  } finally { await cleanup(sc2); }
});

test("GROS-16-NEG.4: OpenCode falla -> B sale con error y el E2E falla", async () => {
  const sc = await seed();
  try {
    const { result, exits } = await run(sc, "ok", "fail");
    assert.equal(exits.length, 2);
    assert.equal(exits[0].code, 0);
    assert.equal(exits[1].code, 1);
    assert.equal(result.ok, false);
    assert.equal(result.stage, "B");
    assert.equal((await taskState(sc, sc.task2)).status, "failed");
  } finally { await cleanup(sc); }
});

test("GROS-16-NEG.5: OpenCode se cancela -> B sale con error", async () => {
  const sc = await seed();
  try {
    const { result, exits } = await run(sc, "ok", "cancel");
    assert.equal(exits[1].code, 1);
    assert.equal(result.ok, false);
    assert.equal((await taskState(sc, sc.task2)).status, "interrupted");
  } finally { await cleanup(sc); }
});

test("GROS-16-NEG.6: Las pruebas del fixture fallan -> E2E falla y queda evidencia honesta", async () => {
  const sc = await seed(FAILING_TEST);
  try {
    const { result, exits } = await run(sc, "ok", "ok");
    assert.equal(exits[1].code, 1, "B debe salir con error si el verificador falla");
    assert.equal(result.ok, false);
    assert.equal(result.stage, "B");

    const store = new Store(sc.home, sc.home);
    await store.init();
    const v = (store.snapshot().verificationResults ?? []).filter(x => x.taskId === sc.task2);
    assert.equal(v.length, 1);
    assert.equal(v[0].passed, false, "la verificación fallida se registra como fallida");
    const cp = JSON.parse(await readFile(latestCpFile(sc), "utf8")) as { verificationPassed: boolean | null };
    assert.notEqual(cp.verificationPassed, true, "el checkpoint no puede constar como verificado");
  } finally { await cleanup(sc); }
});

test("GROS-16-NEG.7: Falta el checkpoint -> E2E falla (orquestador y worker B)", async () => {
  // 7a: A defectuoso sale con 0 sin checkpoint; el orquestador lo detecta y no lanza B
  const sc = await seed();
  try {
    const { result, exits } = await run(sc, "lie-no-checkpoint", "ok");
    assert.equal(exits[0].code, 0, "el worker mentiroso sale con 0");
    assert.equal(result.ok, false, "pero el orquestador no lo acepta");
    assert.equal(result.stage, "A-evidence");
    assert.equal(result.workerBStarted, false);
    assert.match(result.failure ?? "", /ausente/);
  } finally { await cleanup(sc); }

  // 7b: B arrancado directamente sin checkpoint falla antes de llamar a OpenCode
  const sc2 = await seed();
  try {
    const exit = await launchNodeWorker(workerArgs(sc2, "b", "ok"), 60_000, false);
    assert.equal(exit.code, 1);
    assert.equal((await taskState(sc2, sc2.task2)).status, "pending", "OpenCode no debe haberse ejecutado");
  } finally { await cleanup(sc2); }
});

test("GROS-16-NEG.8: Checkpoint corrupto -> E2E falla (orquestador y worker B)", async () => {
  const sc = await seed();
  try {
    const { result, exits } = await run(sc, "lie-corrupt-checkpoint", "ok");
    assert.equal(exits[0].code, 0);
    assert.equal(result.ok, false);
    assert.equal(result.stage, "A-evidence");
    assert.match(result.failure ?? "", /corrupto/);
    assert.equal(result.workerBStarted, false);
  } finally { await cleanup(sc); }

  // B recibe un checkpoint corrupto en disco (A válido y luego manipulado)
  const sc2 = await seed();
  try {
    const exitA = await launchNodeWorker(workerArgs(sc2, "a", "ok"), 60_000, false);
    assert.equal(exitA.code, 0);
    await writeFile(latestCpFile(sc2), JSON.stringify({ schemaVersion: 1, id: "../x" }), "utf8");
    const exitB = await launchNodeWorker(workerArgs(sc2, "b", "ok"), 60_000, false);
    assert.equal(exitB.code, 1);
    assert.equal((await taskState(sc2, sc2.task2)).status, "pending");
  } finally { await cleanup(sc2); }
});

test("GROS-16-NEG.8b: B que sale con 0 sin verificar es rechazado por el orquestador", async () => {
  const sc = await seed();
  try {
    const { result, exits } = await run(sc, "ok", "lie-no-verification");
    assert.equal(exits[1].code, 0);
    assert.equal(result.ok, false);
    assert.equal(result.stage, "B-evidence");
  } finally { await cleanup(sc); }
});

test("GROS-16-NEG.9: Flujo completo correcto -> E2E exitoso con evidencia persistida", async () => {
  const sc = await seed();
  try {
    const { result, exits } = await run(sc, "ok", "ok");
    assert.equal(result.ok, true, `fallo inesperado: ${result.failure}`);
    assert.equal(result.stage, "done");
    assert.equal(exits[0].code, 0);
    assert.equal(exits[1].code, 0);
    assert.notEqual(exits[0].pid, exits[1].pid);
    assert.equal(isProcessAlive(exits[0].pid), false);
    assert.equal(isProcessAlive(exits[1].pid), false);

    assert.equal((await taskState(sc, sc.task1)).status, "completed");
    assert.equal((await taskState(sc, sc.task2)).status, "completed");
    const cp = JSON.parse(await readFile(latestCpFile(sc), "utf8")) as {
      verificationPassed: boolean | null; baseGitSha: string; missionId: string;
    };
    assert.equal(cp.verificationPassed, true);
    assert.equal(cp.baseGitSha, sc.sha);
    assert.equal(cp.missionId, sc.missionId);
  } finally { await cleanup(sc); }
});

test("GROS-16-NEG.10: Procesos terminados y recursos temporales liberados según política de retención", async () => {
  // Sin --keep-logs: se eliminan siempre, incluso tras un fallo, sin ocultar la causa
  const sc = await seed();
  const failed = await run(sc, "fail", "ok");
  assert.equal(failed.result.ok, false);
  assert.equal(isProcessAlive(failed.exits[0].pid), false);
  assert.ok(failed.result.failure, "la causa del fallo se conserva en el resultado");
  const problems = await cleanupResources([sc.repoDir, sc.home], false);
  assert.deepEqual(problems, []);
  assert.equal(await exists(sc.repoDir), false);
  assert.equal(await exists(sc.home), false);

  // Con --keep-logs: se preservan para inspección
  const kept = await seed();
  try {
    const logged: string[] = [];
    await cleanupResources([kept.repoDir, kept.home], true, l => logged.push(l));
    assert.equal(await exists(kept.repoDir), true);
    assert.equal(await exists(kept.home), true);
    assert.equal(logged.length, 2);
  } finally { await cleanup(kept); }
});

test("GROS-16-NEG.11: El script real sin argumentos de worker sale con código distinto de cero", async () => {
  const code = await new Promise<number | null>(resolve => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", "scripts/prepare-handoff-e2e.ts", "--phase-a"],
      { shell: false, windowsHide: true, stdio: "ignore" }
    );
    child.on("close", c => resolve(c));
  });
  assert.notEqual(code, 0, "un worker mal invocado no puede terminar con éxito");
});
