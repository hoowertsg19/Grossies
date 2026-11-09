/**
 * GROSSIE — GROS-16: núcleo verificable del E2E Codex -> Checkpoint -> OpenCode.
 *
 * Por qué existe este módulo: los workers y el orquestador antes terminaban con
 * `process.exit(0)` incondicional, de modo que una tarea `failed`/`interrupted`,
 * una verificación fallida o un checkpoint ausente se reportaban como éxito.
 * Aquí cada fase DEVUELVE un resultado explícito y el código de salida se deriva
 * exclusivamente de ese resultado y de evidencia releída desde disco.
 *
 * Regla de confianza: ningún éxito se declara a partir de mensajes de consola
 * ni de lo que el worker "dice"; el orquestador reabre el Store y el checkpoint
 * en disco por su cuenta.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Store } from "../src/store.ts";
import { executeTask, type RunnerAdapters } from "../src/runner.ts";
import { validateCheckpoint, isSafeIdentifier } from "../src/handoff.ts";
import { redactSecrets } from "../src/adapters/redaction.ts";
import { terminateProcessTree } from "../src/adapters/process-utils.ts";
import type { ContextCheckpoint } from "../src/contracts/index.ts";

export const DEFAULT_WORKER_TIMEOUT_MS = 15 * 60 * 1000;

export interface PhaseOptions {
  grossieHome: string;
  missionId: string;
  taskId: string;
  baseGitSha: string;
  fixtureDir?: string;
}

export interface PhaseResult {
  ok: boolean;
  /** Motivo del fallo, ya redactado: nunca contiene credenciales. */
  reason: string | null;
}

export interface NodeTestResult {
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
}

type Logger = (line: string) => void;

const ok = (): PhaseResult => ({ ok: true, reason: null });
const fail = (reason: string): PhaseResult => ({ ok: false, reason: redactSecrets(reason).slice(0, 800) });
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const SYNTHETIC_FIXTURE_README = `# Fixture Sintético GROS-16: Calculadora Monetaria

Este proyecto contiene una biblioteca mínima para cálculos de descuentos comerciales.
Requisitos:
1. Toda operación monetaria se procesa en centavos enteros para evitar errores de coma flotante.
2. La función calculateDiscount(cents, discountPercent) debe rechazar porcentajes menores a 0 o mayores a 100 con Error("Porcentaje de descuento inválido").
3. Un descuento del 0% devuelve el importe original intacto.
4. Un descuento del 100% devuelve 0 centavos.
`;

export const SYNTHETIC_FIXTURE_CODE = `/**
 * Calcula el importe con descuento aplicado en centavos enteros.
 */
export function calculateDiscount(cents: number, discountPercent: number): number {
  if (!Number.isInteger(cents) || cents < 0) {
    throw new Error("Importe en centavos debe ser un entero positivo");
  }
  if (typeof discountPercent !== "number" || discountPercent < 0 || discountPercent > 100) {
    throw new Error("Porcentaje de descuento inválido");
  }
  const discount = Math.round((cents * discountPercent) / 100);
  return cents - discount;
}
`;

export const SYNTHETIC_FIXTURE_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateDiscount } from "../src/calculator.ts";

test("calculateDiscount: 0% de descuento conserva importe", () => {
  assert.equal(calculateDiscount(1000, 0), 1000);
});

test("calculateDiscount: 100% de descuento devuelve 0", () => {
  assert.equal(calculateDiscount(5000, 100), 0);
});

test("calculateDiscount: 20% de descuento sobre 1000 centavos devuelve 800", () => {
  assert.equal(calculateDiscount(1000, 20), 800);
});

test("calculateDiscount: rechaza porcentaje negativo", () => {
  assert.throws(() => calculateDiscount(1000, -5), /Porcentaje de descuento inválido/);
});

test("calculateDiscount: rechaza porcentaje superior a 100", () => {
  assert.throws(() => calculateDiscount(1000, 150), /Porcentaje de descuento inválido/);
});
`;

/**
 * Genera los archivos del fixture sintético en UTF-8 con estructura canónica:
 * - README.md
 * - src/calculator.ts
 * - test/calculator.test.ts (importando ../src/calculator.ts)
 */
export async function generateSyntheticFixtureFiles(fixtureDir: string): Promise<{
  readmePath: string;
  codePath: string;
  testPath: string;
}> {
  const srcDir = join(fixtureDir, "src");
  const testDir = join(fixtureDir, "test");
  await mkdir(srcDir, { recursive: true });
  await mkdir(testDir, { recursive: true });

  const readmePath = join(fixtureDir, "README.md");
  const codePath = join(srcDir, "calculator.ts");
  const testPath = join(testDir, "calculator.test.ts");

  await writeFile(readmePath, SYNTHETIC_FIXTURE_README, "utf8");
  await writeFile(codePath, SYNTHETIC_FIXTURE_CODE, "utf8");
  await writeFile(testPath, SYNTHETIC_FIXTURE_TEST, "utf8");

  return { readmePath, codePath, testPath };
}

/**
 * Entorno del verificador. Si el orquestador corre dentro de `node --test`, hereda
 * `NODE_TEST_CONTEXT`, y el `node --test` anidado deja de propagar fallos en su código de
 * salida (sale 0 con pruebas rojas). Se elimina para que `exitCode` refleje el resultado real.
 */
function verifierEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/** Ejecuta la suite determinista del fixture con el mismo Node que corre el script. */
export function runNodeTest(cwd: string): Promise<NodeTestResult> {
  return new Promise(res => {
    const start = Date.now();
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", "--test", "test/calculator.test.ts"],
      { cwd, env: verifierEnv(), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", b => (stdout += b.toString()));
    child.stderr?.on("data", b => (stderr += b.toString()));
    child.on("error", e => res({ ok: false, exitCode: 1, durationMs: Date.now() - start, stdout, stderr: `${stderr}${errMsg(e)}` }));
    child.on("close", code => {
      res({ ok: code === 0, exitCode: code ?? 1, durationMs: Date.now() - start, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

/**
 * Lee el checkpoint `latest-<mission>.json` DIRECTAMENTE del disco.
 * `Store.getLatestCheckpoint` cae a memoria cuando el archivo está corrupto, por lo que
 * no sirve como prueba de persistencia: aquí un archivo ausente o corrupto es un fallo.
 */
export async function readCheckpointFromDisk(
  grossieHome: string,
  missionId: string
): Promise<{ ok: true; checkpoint: ContextCheckpoint } | { ok: false; reason: string }> {
  if (!isSafeIdentifier(missionId)) return { ok: false, reason: "Identificador de misión inválido" };
  const file = join(grossieHome, "checkpoints", `latest-${missionId}.json`);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return { ok: false, reason: `Checkpoint ausente en disco (latest-${missionId}.json)` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "Checkpoint corrupto: JSON ilegible" };
  }
  const valid = validateCheckpoint(parsed);
  if (!valid.valid) return { ok: false, reason: `Checkpoint corrupto: ${valid.reason ?? "estructura inválida"}` };
  const cp = parsed as ContextCheckpoint;
  if (cp.missionId !== missionId) return { ok: false, reason: "Checkpoint de otra misión" };
  return { ok: true, checkpoint: cp };
}

interface EvidenceExpectation {
  missionId: string;
  taskId: string;
  baseGitSha: string;
  requireVerified: boolean;
  expectedCheckpointId?: string;
}

/** Correspondencia misión/tarea/Git SHA/verificación del checkpoint releído de disco. */
export function checkCheckpointEvidence(cp: ContextCheckpoint, exp: EvidenceExpectation): PhaseResult {
  if (cp.missionId !== exp.missionId) return fail("El checkpoint no corresponde a la misión esperada");
  if (exp.expectedCheckpointId && cp.id !== exp.expectedCheckpointId) {
    return fail("El checkpoint en disco no es el generado por esta fase");
  }
  const summary = (cp.taskSummaries ?? []).find(t => t.taskId === exp.taskId);
  if (!summary) return fail(`El checkpoint no contiene la tarea ${exp.taskId}`);
  if (summary.status !== "completed") return fail(`La tarea ${exp.taskId} consta como '${summary.status}' en el checkpoint`);
  if (cp.baseGitSha !== exp.baseGitSha) return fail("El Git SHA base del checkpoint no coincide con el del fixture");
  if (exp.requireVerified && cp.verificationPassed !== true) {
    return fail("El checkpoint no consta como verificado (verificationPassed !== true)");
  }
  return ok();
}

function failedTaskReason(task: { id: string; status: string; error?: string | null } | undefined, taskId: string): string {
  if (!task) return `La tarea ${taskId} no existe en el Store`;
  return `La tarea ${taskId} terminó en estado '${task.status}'${task.error ? `: ${task.error}` : ""}`;
}

// ============================================================================
// Fase A — Codex
// ============================================================================
export async function runPhaseA(opts: PhaseOptions, adapters: RunnerAdapters, log: Logger = () => {}): Promise<PhaseResult> {
  const store = new Store(opts.grossieHome, opts.grossieHome);
  await store.init();

  log(`Ejecutando tarea ${opts.taskId} (Codex)`);
  try {
    await executeTask(store, opts.taskId, adapters);
  } catch (e) {
    return fail(`La ejecución de la tarea lanzó una excepción: ${errMsg(e)}`);
  }

  const task = store.snapshot().tasks.find(t => t.id === opts.taskId);
  log(`Estado real en Store: ${task?.status ?? "inexistente"}`);
  if (!task || task.status !== "completed") return fail(failedTaskReason(task, opts.taskId));

  let cp: ContextCheckpoint;
  try {
    cp = await store.createCheckpointForMission(opts.missionId, {
      baseGitSha: opts.baseGitSha,
      headGitSha: opts.baseGitSha,
      modifiedFiles: []
    });
  } catch (e) {
    return fail(`No se pudo generar el checkpoint: ${errMsg(e)}`);
  }

  const disk = await readCheckpointFromDisk(opts.grossieHome, opts.missionId);
  if (!disk.ok) return fail(disk.reason);
  const evidence = checkCheckpointEvidence(disk.checkpoint, {
    missionId: opts.missionId,
    taskId: opts.taskId,
    baseGitSha: opts.baseGitSha,
    requireVerified: false,
    expectedCheckpointId: cp.id
  });
  if (!evidence.ok) return evidence;
  log(`Checkpoint ${cp.id} persistido y releído desde disco`);
  return ok();
}

// ============================================================================
// Fase B — OpenCode + verificador
// ============================================================================
export interface PhaseBDeps {
  adapters: RunnerAdapters;
  /** Verificador determinista; inyectable solo para pruebas offline. Por defecto `runNodeTest`. */
  verify?: (fixtureDir: string) => Promise<NodeTestResult>;
}

export async function runPhaseB(opts: PhaseOptions, deps: PhaseBDeps, log: Logger = () => {}): Promise<PhaseResult> {
  if (!opts.fixtureDir) return fail("Falta el directorio del fixture para la verificación");
  const store = new Store(opts.grossieHome, opts.grossieHome);
  await store.init();

  // El checkpoint de A debe existir y ser auténtico ANTES de gastar una sola llamada a OpenCode.
  const recovered = await readCheckpointFromDisk(opts.grossieHome, opts.missionId);
  if (!recovered.ok) return fail(`No se pudo recuperar el checkpoint de la fase A: ${recovered.reason}`);
  log(`Checkpoint recuperado desde disco: ${recovered.checkpoint.id}`);

  log(`Ejecutando tarea ${opts.taskId} (OpenCode)`);
  try {
    await executeTask(store, opts.taskId, deps.adapters);
  } catch (e) {
    return fail(`La ejecución de la tarea lanzó una excepción: ${errMsg(e)}`);
  }
  const task = store.snapshot().tasks.find(t => t.id === opts.taskId);
  log(`Estado real en Store: ${task?.status ?? "inexistente"}`);
  if (!task || task.status !== "completed") return fail(failedTaskReason(task, opts.taskId));

  const testExec = await (deps.verify ?? runNodeTest)(opts.fixtureDir);
  log(`Verificador: exitCode=${testExec.exitCode} ok=${testExec.ok}`);

  // Se registra siempre el resultado real (también el fallido) para dejar evidencia honesta.
  try {
    await store.recordVerificationResult({
      missionId: opts.missionId,
      taskId: opts.taskId,
      runId: randomUUID(),
      gitSha: opts.baseGitSha,
      checks: [{
        kind: "unit-test",
        command: "node --test test/calculator.test.ts",
        exitCode: testExec.exitCode,
        passed: testExec.ok,
        durationMs: testExec.durationMs,
        summary: `Suite de pruebas sintéticas deterministas: ${testExec.ok ? "PASSED" : "FAILED"}`
      }]
    });
  } catch (e) {
    return fail(`No se pudo registrar la verificación: ${errMsg(e)}`);
  }
  if (!testExec.ok) return fail(`Las pruebas del fixture fallaron (exitCode=${testExec.exitCode})`);

  let finalCp: ContextCheckpoint;
  try {
    finalCp = await store.createCheckpointForMission(opts.missionId, {
      baseGitSha: opts.baseGitSha,
      headGitSha: opts.baseGitSha,
      modifiedFiles: []
    });
  } catch (e) {
    return fail(`No se pudo generar el checkpoint final: ${errMsg(e)}`);
  }
  if (finalCp.verificationPassed !== true) return fail("El checkpoint final no quedó verificado (verificationPassed !== true)");

  const disk = await readCheckpointFromDisk(opts.grossieHome, opts.missionId);
  if (!disk.ok) return fail(disk.reason);
  const evidence = checkCheckpointEvidence(disk.checkpoint, {
    missionId: opts.missionId,
    taskId: opts.taskId,
    baseGitSha: opts.baseGitSha,
    requireVerified: true,
    expectedCheckpointId: finalCp.id
  });
  if (!evidence.ok) return evidence;
  log(`Checkpoint final ${finalCp.id} verificado y releído desde disco`);
  return ok();
}

// ============================================================================
// Lanzamiento de workers con timeout y limpieza del árbol de procesos
// ============================================================================
export interface WorkerExit {
  pid: number;
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError: string | null;
}

const activeWorkers = new Set<ChildProcess>();

/** Mata cualquier worker vivo (cancelación del orquestador por SIGINT/SIGTERM). */
export async function terminateActiveWorkers(): Promise<void> {
  await Promise.all([...activeWorkers].map(c => terminateProcessTree(c, process.platform, spawn)));
}

export function launchNodeWorker(args: string[], timeoutMs: number, echo = true): Promise<WorkerExit> {
  return new Promise(resolve => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", ...args],
      { cwd: process.cwd(), shell: false, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] }
    );
    activeWorkers.add(child);
    const pid = child.pid ?? -1;
    let timedOut = false;
    let spawnError: string | null = null;
    let settled = false;
    const relay = (stream: NodeJS.WriteStream) => (b: Buffer) => { if (echo) stream.write(redactSecrets(b.toString())); };
    child.stdout?.on("data", relay(process.stdout));
    child.stderr?.on("data", relay(process.stderr));
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateProcessTree(child, process.platform, spawn);
    }, timeoutMs);
    const finish = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeWorkers.delete(child);
      resolve({ pid, code, signal, timedOut, spawnError });
    };
    child.on("error", e => { spawnError = redactSecrets(e.message); if (child.pid === undefined) finish(null, null); });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

// ============================================================================
// Orquestación con verificación independiente de evidencia
// ============================================================================
export interface OrchestrationInput {
  grossieHome: string;
  missionId: string;
  task1Id: string;
  task2Id: string;
  baseGitSha: string;
  launch: (phase: "a" | "b") => Promise<WorkerExit>;
  isProcessAlive: (pid: number) => boolean;
  log?: Logger;
}

export interface OrchestrationResult {
  ok: boolean;
  failure: string | null;
  stage: "A" | "A-evidence" | "B" | "B-evidence" | "done";
  pidA: number | null;
  pidB: number | null;
  workerBStarted: boolean;
}

function describeExit(label: string, exit: WorkerExit): string | null {
  if (exit.spawnError) return `${label} no pudo iniciarse: ${exit.spawnError}`;
  if (exit.timedOut) return `${label} (PID ${exit.pid}) excedió el tiempo límite y fue terminado`;
  if (exit.signal) return `${label} (PID ${exit.pid}) fue terminado por la señal ${exit.signal}`;
  if (exit.code !== 0) return `${label} (PID ${exit.pid}) finalizó con código ${String(exit.code)}`;
  return null;
}

export async function orchestrate(input: OrchestrationInput): Promise<OrchestrationResult> {
  const log = input.log ?? (() => {});
  const result: OrchestrationResult = { ok: false, failure: null, stage: "A", pidA: null, pidB: null, workerBStarted: false };
  const stop = (stage: OrchestrationResult["stage"], failure: string): OrchestrationResult => {
    result.stage = stage;
    result.failure = redactSecrets(failure);
    return result;
  };

  // --- Proceso A ---
  const exitA = await input.launch("a");
  result.pidA = exitA.pid;
  log(`Proceso A (PID ${exitA.pid}) terminó: code=${String(exitA.code)} signal=${String(exitA.signal)} timedOut=${exitA.timedOut}`);
  const failA = describeExit("Proceso A", exitA);
  if (failA) return stop("A", failA);
  if (input.isProcessAlive(exitA.pid)) return stop("A", `Proceso A (PID ${exitA.pid}) sigue vivo tras su salida`);

  // Evidencia persistida de A, releída por el orquestador con un Store nuevo.
  result.stage = "A-evidence";
  const storeA = new Store(input.grossieHome, input.grossieHome);
  await storeA.init();
  const taskA = storeA.snapshot().tasks.find(t => t.id === input.task1Id);
  if (!taskA || taskA.status !== "completed") return stop("A-evidence", failedTaskReason(taskA, input.task1Id));
  const diskA = await readCheckpointFromDisk(input.grossieHome, input.missionId);
  if (!diskA.ok) return stop("A-evidence", diskA.reason);
  const evA = checkCheckpointEvidence(diskA.checkpoint, {
    missionId: input.missionId, taskId: input.task1Id, baseGitSha: input.baseGitSha, requireVerified: false
  });
  if (!evA.ok) return stop("A-evidence", evA.reason ?? "Evidencia de A inválida");

  // --- Proceso B (solo si A quedó probado) ---
  result.stage = "B";
  result.workerBStarted = true;
  const exitB = await input.launch("b");
  result.pidB = exitB.pid;
  log(`Proceso B (PID ${exitB.pid}) terminó: code=${String(exitB.code)} signal=${String(exitB.signal)} timedOut=${exitB.timedOut}`);
  const failB = describeExit("Proceso B", exitB);
  if (failB) return stop("B", failB);
  if (exitB.pid === exitA.pid) return stop("B", "Proceso A y B compartieron PID: no hubo reinicio real");
  if (input.isProcessAlive(exitB.pid)) return stop("B", `Proceso B (PID ${exitB.pid}) sigue vivo tras su salida`);

  result.stage = "B-evidence";
  const storeB = new Store(input.grossieHome, input.grossieHome);
  await storeB.init();
  const snapB = storeB.snapshot();
  const taskB = snapB.tasks.find(t => t.id === input.task2Id);
  if (!taskB || taskB.status !== "completed") return stop("B-evidence", failedTaskReason(taskB, input.task2Id));
  const verification = (snapB.verificationResults ?? []).filter(
    v => v.missionId === input.missionId && v.taskId === input.task2Id && v.gitSha === input.baseGitSha
  );
  const latestVerification = verification[verification.length - 1];
  if (!latestVerification || latestVerification.passed !== true) {
    return stop("B-evidence", "No existe un registro de verificación aprobado para la tarea 2 en el Store");
  }
  const diskB = await readCheckpointFromDisk(input.grossieHome, input.missionId);
  if (!diskB.ok) return stop("B-evidence", diskB.reason);
  const evB = checkCheckpointEvidence(diskB.checkpoint, {
    missionId: input.missionId, taskId: input.task2Id, baseGitSha: input.baseGitSha, requireVerified: true
  });
  if (!evB.ok) return stop("B-evidence", evB.reason ?? "Evidencia de B inválida");

  result.stage = "done";
  result.ok = true;
  return result;
}

// ============================================================================
// Política de retención de recursos temporales
// ============================================================================
/**
 * Con `keepLogs` se conservan los directorios para inspección; en caso contrario se eliminan
 * siempre (también tras un fallo). Los errores de borrado se reportan, nunca se ocultan.
 */
export async function cleanupResources(dirs: string[], keepLogs: boolean, log: Logger = () => {}): Promise<string[]> {
  const problems: string[] = [];
  if (keepLogs) {
    for (const d of dirs) log(`[--keep-logs]: preservado ${d}`);
    return problems;
  }
  for (const d of dirs) {
    try {
      await rm(d, { recursive: true, force: true });
    } catch (e) {
      problems.push(`No se pudo eliminar ${d}: ${redactSecrets(errMsg(e))}`);
    }
  }
  return problems;
}
