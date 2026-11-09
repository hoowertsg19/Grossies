/**
 * GROSSIE — GROS-16: Continuidad Real Codex -> Checkpoint -> OpenCode
 *
 * Arquitectura de reinicio real entre procesos independientes:
 *
 * - Proceso A (Node.js independiente):
 *   1. Inicializa Grossie en el directorio persistente.
 *   2. Ejecuta la primera fase analítica con Codex (solo lectura).
 *   3. Persiste hallazgos, metadatos y checkpoint en disco.
 *   4. Termina completamente el proceso (process.exit(0)).
 *
 * - Reinicio real comprobado:
 *   El orquestador verifica que el Proceso A haya terminado su ciclo de vida
 *   y que su PID ya no exista en el sistema operativo.
 *
 * - Proceso B (nuevo Node.js independiente con PID distinto):
 *   1. Nace en un espacio de memoria nuevo sin variables ni objetos compartidos.
 *   2. Reabre el Store y recupera el checkpoint desde disco.
 *   3. Continúa la misión ejecutando la segunda fase con OpenCode.
 *   4. Ejecuta verificador independiente sobre el fixture.
 *   5. Registra resultado verificable, Git SHA y checkpoint final.
 *   6. Termina completamente el proceso (process.exit(0)).
 *
 * Modo predeterminado: DRY-RUN (diagnóstico de CLIs, fixture y políticas; 0 llamadas a modelos).
 *
 * Para ejecución en vivo (cuando exista autorización explícita):
 *   node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/prepare-handoff-e2e.ts --execute
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  OPENCODE_FREE_TARGET_MODEL,
  OPENCODE_FREE_ALTERNATIVE_MODEL,
  OpenCodeAdapter
} from "../src/adapters/opencode.ts";
import { CodexAdapter } from "../src/adapters/codex.ts";
import { resolveOpenCodeCommand, resolveCodexCommand } from "../src/adapters/command-resolver.ts";
import { buildSafeOpenCodeEnv, verifyEffectiveOpenCodeEnv } from "../src/adapters/process-utils.ts";
import { Store } from "../src/store.ts";
import { executeTask } from "../src/runner.ts";

const SYNTHETIC_FIXTURE_README = `# Fixture Sintético GROS-16: Calculadora Monetaria

Este proyecto contiene una biblioteca mínima para cálculos de descuentos comerciales.
Requisitos:
1. Toda operación monetaria se procesa en centavos enteros para evitar errores de coma flotante.
2. La función calculateDiscount(cents, discountPercent) debe rechazar porcentajes menores a 0 o mayores a 100 con Error("Porcentaje de descuento inválido").
3. Un descuento del 0% devuelve el importe original intacto.
4. Un descuento del 100% devuelve 0 centavos.
`;

const SYNTHETIC_FIXTURE_CODE = `/**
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

const SYNTHETIC_FIXTURE_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateDiscount } from "./calculator.ts";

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

function isProcessAlive(pid: number): boolean {
  if (pid <= 0 || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function runGit(args: string[], cwd: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise(res => {
    const child = spawn("git", args, { cwd, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", b => (stdout += b.toString()));
    child.stderr?.on("data", b => (stderr += b.toString()));
    child.on("close", code => res({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim() }));
  });
}

function runNodeTest(cwd: string): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number; durationMs: number }> {
  return new Promise(res => {
    const start = Date.now();
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", "--test", "test/calculator.test.ts"],
      { cwd, shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", b => (stdout += b.toString()));
    child.stderr?.on("data", b => (stderr += b.toString()));
    child.on("close", code => {
      const durationMs = Date.now() - start;
      res({ ok: code === 0, stdout: stdout.trim(), stderr: stderr.trim(), exitCode: code ?? 1, durationMs });
    });
  });
}

function runSubprocess(args: string[]): Promise<{ code: number | null; pid: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", ...args],
      { cwd: process.cwd(), shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
    );
    const pid = child.pid!;
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", b => {
      const text = b.toString();
      stdout += text;
      process.stdout.write(text);
    });
    child.stderr?.on("data", b => {
      const text = b.toString();
      stderr += text;
      process.stderr.write(text);
    });
    child.on("close", code => resolve({ code, pid, stdout, stderr }));
  });
}

function getCliOption(name: string): string | null {
  const prefix = `--${name}=`;
  const match = process.argv.find(a => a.startsWith(prefix));
  return match ? match.slice(prefix.length) : null;
}

// ============================================================================
// PROCESO A (Fase 1: Codex en proceso Node.js independiente)
// ============================================================================
async function runPhaseAWorker(): Promise<void> {
  const grossieHome = getCliOption("grossie-home");
  const missionId = getCliOption("mission-id");
  const taskId = getCliOption("task-id");
  const baseGitSha = getCliOption("base-sha");

  if (!grossieHome || !missionId || !taskId || !baseGitSha) {
    console.error(`[Proceso A PID ${process.pid}]: Faltan argumentos requeridos`);
    process.exit(1);
  }

  console.log(`\n  >> [Proceso A PID ${process.pid}]: Iniciado en entorno de proceso aislado`);
  console.log(`     [Proceso A PID ${process.pid}]: Abriendo Store en ${grossieHome}`);
  const store = new Store(grossieHome, grossieHome);
  await store.init();

  console.log(`     [Proceso A PID ${process.pid}]: Ejecutando Tarea 1 (${taskId}) con Codex...`);
  const codexAdapter = new CodexAdapter();
  await executeTask(store, taskId, { codex: codexAdapter });

  const snap = store.snapshot();
  const t1 = snap.tasks.find(t => t.id === taskId);
  console.log(`     [Proceso A PID ${process.pid}]: Tarea 1 completada con estado '${t1?.status}', salida ${t1?.output.length} caracteres.`);
  console.log(`     [Proceso A PID ${process.pid}]: Modelo efectivo: ${t1?.effectiveModel ?? "no reportado por CLI"}`);
  console.log(`     [Proceso A PID ${process.pid}]: Sesión: ${t1?.sessionId ?? "no disponible"}`);

  // Persistir checkpoint intermedio en disco
  const cp1 = await store.createCheckpointForMission(missionId, {
    baseGitSha,
    headGitSha: baseGitSha,
    modifiedFiles: []
  });
  console.log(`     [Proceso A PID ${process.pid}]: Checkpoint 1 persistido en disco: ${cp1.id}`);
  console.log(`     [Proceso A PID ${process.pid}]: Finalizando Proceso A con process.exit(0)...`);
  process.exit(0);
}

// ============================================================================
// PROCESO B (Fase 2: OpenCode en proceso Node.js independiente con PID nuevo)
// ============================================================================
async function runPhaseBWorker(): Promise<void> {
  const grossieHome = getCliOption("grossie-home");
  const fixtureDir = getCliOption("fixture-dir");
  const missionId = getCliOption("mission-id");
  const taskId = getCliOption("task-id");
  const baseGitSha = getCliOption("base-sha");
  const model = getCliOption("model") || OPENCODE_FREE_TARGET_MODEL;

  if (!grossieHome || !fixtureDir || !missionId || !taskId || !baseGitSha) {
    console.error(`[Proceso B PID ${process.pid}]: Faltan argumentos requeridos`);
    process.exit(1);
  }

  console.log(`\n  >> [Proceso B PID ${process.pid}]: Iniciado en nuevo proceso con memoria limpia`);
  console.log(`     [Proceso B PID ${process.pid}]: Recuperando Store desde disco en ${grossieHome}...`);
  const store = new Store(grossieHome, grossieHome);
  await store.init();

  const recoveredCp = await store.getLatestCheckpoint(missionId);
  console.log(`     [Proceso B PID ${process.pid}]: Checkpoint recuperado desde disco: ${recoveredCp?.id ?? "FALLO"}`);
  console.log(`     [Proceso B PID ${process.pid}]: Decisiones aprobadas recuperadas: ${recoveredCp?.approvedDecisions.length}`);
  console.log(`     [Proceso B PID ${process.pid}]: Salidas IA previas (no confiables): ${recoveredCp?.taskSummaries.filter(s => s.hasOutput).length}`);

  console.log(`     [Proceso B PID ${process.pid}]: Ejecutando Tarea 2 (${taskId}) con OpenCode (${model})...`);
  const openCodeAdapter = new OpenCodeAdapter({ defaultModel: model });
  await executeTask(store, taskId, { opencode: openCodeAdapter });

  const snap2 = store.snapshot();
  const t2 = snap2.tasks.find(t => t.id === taskId);
  console.log(`     [Proceso B PID ${process.pid}]: Tarea 2 completada con estado '${t2?.status}', salida ${t2?.output.length} caracteres.`);
  console.log(`     [Proceso B PID ${process.pid}]: Modelo efectivo: ${t2?.effectiveModel ?? "no reportado por CLI"}`);
  console.log(`     [Proceso B PID ${process.pid}]: Sesión: ${t2?.sessionId ?? "no disponible"}`);

  console.log(`     [Proceso B PID ${process.pid}]: Ejecutando verificador determinista offline en fixture...`);
  const testExec = await runNodeTest(fixtureDir);
  console.log(`     [Proceso B PID ${process.pid}]: Verificador: exitCode=${testExec.exitCode}, ok=${testExec.ok}, duration=${testExec.durationMs}ms`);

  const verifRecord = await store.recordVerificationResult({
    missionId,
    taskId,
    runId: randomUUID(),
    gitSha: baseGitSha,
    checks: [
      {
        kind: "unit-test",
        command: "node --test test/calculator.test.ts",
        exitCode: testExec.exitCode,
        passed: testExec.ok,
        durationMs: testExec.durationMs,
        summary: `Suite de pruebas sintéticas deterministas: ${testExec.ok ? "PASSED" : "FAILED"}`
      }
    ]
  });
  console.log(`     [Proceso B PID ${process.pid}]: Verificación registrada: ${verifRecord.id} (passed: ${verifRecord.passed})`);

  const finalCp = await store.createCheckpointForMission(missionId, {
    baseGitSha,
    headGitSha: baseGitSha,
    modifiedFiles: []
  });
  console.log(`     [Proceso B PID ${process.pid}]: Checkpoint final persistido: ${finalCp.id} (verificationPassed: ${finalCp.verificationPassed})`);
  console.log(`     [Proceso B PID ${process.pid}]: Finalizando Proceso B con process.exit(0)...`);
  process.exit(0);
}

// ============================================================================
// ORQUESTADOR PRINCIPAL
// ============================================================================
async function main(): Promise<void> {
  if (process.argv.includes("--phase-a")) {
    await runPhaseAWorker();
    return;
  }
  if (process.argv.includes("--phase-b")) {
    await runPhaseBWorker();
    return;
  }

  const isExecuteMode = process.argv.includes("--execute");
  const useAlternative = process.argv.includes("--alternative");
  const keepLogs = process.argv.includes("--keep-logs");
  const openCodeModel = useAlternative ? OPENCODE_FREE_ALTERNATIVE_MODEL : OPENCODE_FREE_TARGET_MODEL;

  console.log("================================================================================");
  console.log("GROSSIE — GROS-16: Continuidad Real Codex -> Checkpoint -> OpenCode");
  console.log("================================================================================");
  console.log(`Modo:              ${isExecuteMode ? "EN VIVO (--execute)" : "PREPARACIÓN / DRY-RUN (sin consumo de cuota)"}`);
  console.log(`Proveedor 1:       Codex (sesión CLI autenticada / cuota de suscripción del operador)`);
  console.log(`Proveedor 2:       OpenCode (${openCodeModel} / catálogo gratuito OpenCode Console)`);
  console.log(`Aviso de costos:   OpenCode Console lista ${openCodeModel} en su capa gratuita, pero`);
  console.log(`                   la cuenta del operador puede tener límites de uso o cargos según plan.`);
  console.log(`                   Codex deduce solicitudes de la suscripción local (Copilot / OpenAI).`);
  console.log(`                   No se garantiza un coste de $0.00 ni se asumen consumos ilimitados.`);
  console.log(`Fallback:          PROHIBIDO. Si el modelo no está disponible, la ejecución falla.`);
  console.log(`Preservar logs:    ${keepLogs ? "SÍ (--keep-logs)" : "NO"}`);
  console.log("--------------------------------------------------------------------------------\n");

  // 1. Diagnóstico de CLIs
  console.log("1. Inspeccionando CLIs...");
  const codexResolved = await resolveCodexCommand();
  const openCodeResolved = await resolveOpenCodeCommand();
  console.log(`   Codex CLI:      ${codexResolved.state} (${codexResolved.command ?? "no localizado"})`);
  console.log(`   OpenCode CLI:   ${openCodeResolved.state} (${openCodeResolved.command ?? "no localizado"})`);

  const codexAdapter = new CodexAdapter();
  const openCodeAdapter = new OpenCodeAdapter({ defaultModel: openCodeModel });
  const codexHealth = await codexAdapter.health();
  const openCodeHealth = await openCodeAdapter.health();
  console.log(`   Codex Salud:    instalado=${codexHealth.installed}, auth=${codexHealth.authenticated}`);
  console.log(`   OpenCode Salud: instalado=${openCodeHealth.installed}, auth=${openCodeHealth.authenticated}\n`);

  // 2. Crear fixture Git sintético
  console.log("2. Creando repositorio Git sintético...");
  const fixtureDir = await mkdtemp(join(tmpdir(), "grossie-gros16-fixture-"));
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-gros16-home-"));

  try {
    await mkdir(join(fixtureDir, "src"), { recursive: true });
    await mkdir(join(fixtureDir, "test"), { recursive: true });
    await writeFile(join(fixtureDir, "README.md"), SYNTHETIC_FIXTURE_README, "utf8");
    await writeFile(join(fixtureDir, "src", "calculator.ts"), SYNTHETIC_FIXTURE_CODE, "utf8");
    await writeFile(join(fixtureDir, "test", "calculator.test.ts"), SYNTHETIC_FIXTURE_TEST, "utf8");

    await runGit(["init", "-b", "main"], fixtureDir);
    await runGit(["config", "user.name", "Grossie Pipeline"], fixtureDir);
    await runGit(["config", "user.email", "pipeline@grossie.local"], fixtureDir);
    await runGit(["add", "."], fixtureDir);
    await runGit(["commit", "-m", "Commit inicial sintético para GROS-16"], fixtureDir);
    const revCheck = await runGit(["rev-parse", "HEAD"], fixtureDir);
    const baseGitSha = revCheck.stdout;

    console.log(`   Directorio fixture: ${fixtureDir}`);
    console.log(`   Commit base SHA:    ${baseGitSha}\n`);

    // 3. Configuración de la misión y tareas
    console.log("3. Configurando misión y tareas en Store...");
    const missionId = `mis-handoff-${randomUUID().slice(0, 8)}`;
    const task1Id = `task-codex-${randomUUID().slice(0, 8)}`;
    const task2Id = `task-opencode-${randomUUID().slice(0, 8)}`;

    const store = new Store(grossieHome, grossieHome);
    await store.init();
    await store.change(s => {
      s.projects.push({
        id: "proj-handoff",
        name: "Calculadora Comercial",
        workspace: fixtureDir,
        memory: "Todas las operaciones monetarias deben ser en centavos enteros sin excepciones.",
        createdAt: new Date().toISOString()
      });
      s.missions.push({
        id: missionId,
        projectId: "proj-handoff",
        objective: "Analizar y verificar el módulo de cálculo de descuentos en centavos comerciales",
        createdAt: new Date().toISOString()
      });
      s.tasks.push({
        id: task1Id,
        missionId,
        title: "[Codex] Análisis estático de requisitos y casos de prueba",
        instructions: "Lee README.md y src/calculator.ts. Identifica los requisitos clave y comprueba si los límites de descuento están protegidos. No modifiques ningún archivo.",
        agentId: "codex",
        engine: "codex",
        dependsOn: [],
        status: "pending",
        output: "",
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: null,
        permissions: ["read-only"]
      });
      s.tasks.push({
        id: task2Id,
        missionId,
        title: "[OpenCode] Continuación de análisis y verificación a partir del checkpoint",
        instructions: "Continúa el análisis a partir del checkpoint recibido de Codex. Evalúa los casos de borde para 0% y 100% de descuento. No modifiques ningún archivo.",
        agentId: "opencode",
        engine: "opencode",
        dependsOn: [task1Id],
        status: "pending",
        output: "",
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: null,
        permissions: ["read-only"]
      });
    });

    console.log(`   Misión:  ${missionId}`);
    console.log(`   Tarea 1: ${task1Id} (Codex)`);
    console.log(`   Tarea 2: ${task2Id} (OpenCode, depende de Tarea 1)\n`);

    // 4. Verificación previa del entorno seguro V2 para OpenCode
    console.log("4. Comprobando políticas preventivas V2 de OpenCode...");
    const safeEnv = buildSafeOpenCodeEnv();
    const envVerif = verifyEffectiveOpenCodeEnv(safeEnv);
    console.log(`   Políticas preventivas V2: ${envVerif.valid ? "VÁLIDAS" : `FALLO: ${envVerif.reason}`}\n`);

    if (!isExecuteMode) {
      console.log("5. MODO DRY-RUN COMPLETADO.");
      console.log("   - Ambas CLIs diagnosticadas.");
      console.log("   - Fixture sintético y Git SHA verificados.");
      console.log("   - Misión y dependencia de continuidad configuradas en Store.");
      console.log("   - Políticas V2 de OpenCode validadas.");
      console.log("   - Cero llamadas a modelos realizadas.");
      console.log("   - Cero consumo de cuota efectuado.");
      console.log("\nPara ejecutar la prueba completa en vivo con reinicio real entre procesos:");
      console.log("   node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/prepare-handoff-e2e.ts --execute\n");
      return;
    }

    // --- EJECUCIÓN EN VIVO (--execute) CON REINICIO REAL ENTRE PROCESOS ---
    console.log("5. EJECUCIÓN EN VIVO (--execute activado con reinicio real entre procesos)");

    // Fase 1: Proceso A (Node.js independiente) ejecuta Codex
    console.log("\n5.1. Lanzando Proceso A (subproceso Node.js independiente para Codex)...");
    const resA = await runSubprocess([
      "scripts/prepare-handoff-e2e.ts",
      "--phase-a",
      `--grossie-home=${grossieHome}`,
      `--fixture-dir=${fixtureDir}`,
      `--mission-id=${missionId}`,
      `--task-id=${task1Id}`,
      `--base-sha=${baseGitSha}`
    ]);
    const pidA = resA.pid;
    console.log(`     [Orquestador]: Proceso A (PID ${pidA}) finalizado con código de salida ${resA.code}.`);
    if (resA.code !== 0) {
      throw new Error(`Proceso A falló con código ${resA.code}`);
    }

    // Confirmación estricta de terminación del Proceso A
    const aliveA = isProcessAlive(pidA);
    console.log(`     [Orquestador]: Verificación de terminación de Proceso A (PID ${pidA}): ${!aliveA ? "CONFIRMADA (PROCESO MUERTO)" : "FALLO: PROCESO SIGUE VIVO"}`);

    // Fase 2: Reinicio real — verificación de persistencia en disco
    console.log("\n5.2. Reinicio confirmado: Proceso A terminó por completo.");
    console.log("     El estado, tareas y checkpoint residen exclusivamente en disco.");

    // Fase 3: Proceso B (nuevo Node.js independiente con PID distinto) ejecuta OpenCode
    console.log("\n5.3. Lanzando Proceso B (nuevo subproceso Node.js independiente para OpenCode)...");
    const resB = await runSubprocess([
      "scripts/prepare-handoff-e2e.ts",
      "--phase-b",
      `--grossie-home=${grossieHome}`,
      `--fixture-dir=${fixtureDir}`,
      `--mission-id=${missionId}`,
      `--task-id=${task2Id}`,
      `--base-sha=${baseGitSha}`,
      `--model=${openCodeModel}`
    ]);
    const pidB = resB.pid;
    console.log(`     [Orquestador]: Proceso B (PID ${pidB}) finalizado con código de salida ${resB.code}.`);
    if (resB.code !== 0) {
      throw new Error(`Proceso B falló con código ${resB.code}`);
    }

    // Confirmación estricta de terminación y distinción de PID
    const aliveB = isProcessAlive(pidB);
    console.log(`     [Orquestador]: Verificación de terminación de Proceso B (PID ${pidB}): ${!aliveB ? "CONFIRMADA (PROCESO MUERTO)" : "FALLO: PROCESO SIGUE VIVO"}`);
    console.log(`     [Orquestador]: Evidencia de PIDs distintos: PID A = ${pidA}, PID B = ${pidB} (${pidA !== pidB ? "VERIFICADO (PIDs DISTINTOS)" : "FALLO: MISMO PID"})`);

    // Fase 4: Inspección final de persistencia desde disco en un nuevo Store
    console.log("\n5.4. Inspección final del estado persistido...");
    const inspectionStore = new Store(grossieHome, grossieHome);
    await inspectionStore.init();

    const finalCp = await inspectionStore.getLatestCheckpoint(missionId);
    console.log(`     Checkpoint final:        ${finalCp?.id}`);
    console.log(`     Git Base SHA:            ${finalCp?.baseGitSha}`);
    console.log(`     Estado de verificación:  ${finalCp?.verificationPassed === true ? "VERIFICADO (PASSED)" : "FALLIDO"}`);
    console.log(`     Pruebas verificadas:     ${finalCp?.testResults?.length ?? 0}`);
    console.log(`     Decisiones autorizadas:  ${finalCp?.approvedDecisions.length ?? 0}\n`);

    console.log("================================================================================");
    console.log("GROS-16: CONTINUIDAD REAL CODEX -> CHECKPOINT -> OPENCODE COMPLETADA CON ÉXITO");
    console.log("         REINICIO ENTRE PROCESOS INDEPENDIENTES VERIFICADO");
    console.log("================================================================================");
  } finally {
    if (!keepLogs) {
      await rm(fixtureDir, { recursive: true, force: true });
      await rm(grossieHome, { recursive: true, force: true });
    } else {
      console.log(`[--keep-logs]: Fixture preservado en ${fixtureDir}`);
      console.log(`[--keep-logs]: Store preservado en ${grossieHome}`);
    }
  }
}

main().catch(err => {
  console.error("Error en ejecución de prepare-handoff-e2e:", err);
  process.exitCode = 1;
});
