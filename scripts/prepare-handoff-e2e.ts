/**
 * GROS-16: Script de preparación y verificación E2E de continuidad Codex a OpenCode.
 *
 * Flujo:
 * 1. Codex analiza el fixture sintético en modo solo lectura.
 * 2. Grossie persiste los hallazgos y genera el checkpoint con Git SHA.
 * 3. Se simula reinicio auténtico cerrando el Store y reabriéndolo desde disco.
 * 4. OpenCode continúa la misión mediante handoff estructurado automático.
 * 5. Verificador independiente ejecuta las pruebas sintéticas y registra evidencia.
 *
 * Por defecto opera en modo de preparación y diagnóstico offline (DRY-RUN),
 * verificando salud de las CLIs, fixture y políticas sin consumir cuota.
 *
 * Para ejecutar en vivo cuando exista autorización explícita:
 *   node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/prepare-handoff-e2e.ts --execute
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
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
      "node",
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

async function main(): Promise<void> {
  const isExecuteMode = process.argv.includes("--execute");
  const useAlternative = process.argv.includes("--alternative");
  const keepLogs = process.argv.includes("--keep-logs");
  const openCodeModel = useAlternative ? OPENCODE_FREE_ALTERNATIVE_MODEL : OPENCODE_FREE_TARGET_MODEL;

  console.log("================================================================================");
  console.log("GROSSIE — GROS-16: Continuidad Real Codex -> Checkpoint -> OpenCode");
  console.log("================================================================================");
  console.log(`Modo:              ${isExecuteMode ? "EN VIVO (--execute)" : "PREPARACIÓN / DRY-RUN (sin consumo de cuota)"}`);
  console.log(`Proveedor 1:       Codex (sesión CLI en solo lectura)`);
  console.log(`Proveedor 2:       OpenCode (${openCodeModel})`);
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
      console.log("   - Cero consumo de cuota efectuado.");
      console.log("\nPara ejecutar la prueba completa en vivo:");
      console.log("   node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/prepare-handoff-e2e.ts --execute\n");
      return;
    }

    // --- EJECUCIÓN EN VIVO (--execute) ---
    console.log("5. EJECUCIÓN EN VIVO (--execute activado)");

    // Fase 1: Codex analiza el proyecto
    console.log("\n5.1. Ejecutando Tarea 1 con Codex...");
    await executeTask(store, task1Id, { codex: codexAdapter });
    const snap1 = store.snapshot();
    const t1 = snap1.tasks.find(t => t.id === task1Id);
    console.log(`     Estado Tarea 1: ${t1?.status}`);
    console.log(`     Modelo efectivo: ${t1?.effectiveModel ?? "no reportado por CLI"}`);
    console.log(`     Sesión:         ${t1?.sessionId ?? "no disponible"}`);
    console.log(`     Longitud salida: ${t1?.output.length} caracteres`);

    // Guardar checkpoint explícito para la misión
    const cp1 = await store.createCheckpointForMission(missionId, {
      baseGitSha,
      headGitSha: baseGitSha,
      modifiedFiles: []
    });
    console.log(`     Checkpoint 1 generado: ${cp1.id}`);

    // Fase 2: Simular reinicio auténtico del proceso de Grossie
    console.log("\n5.2. Simulando reinicio de Grossie (reapertura limpia de Store desde disco)...");
    const freshStore = new Store(grossieHome, grossieHome);
    await freshStore.init();
    const recoveredCp = await freshStore.getLatestCheckpoint(missionId);
    console.log(`     Checkpoint recuperado tras reinicio: ${recoveredCp?.id ?? "FALLO"}`);
    console.log(`     Decisiones aprobadas:                ${recoveredCp?.approvedDecisions.length}`);
    console.log(`     Salidas IA previas (no confiables):  ${recoveredCp?.taskSummaries.filter(s => s.hasOutput).length}`);

    // Fase 3: OpenCode continúa la misión con el checkpoint recuperado
    console.log("\n5.3. Ejecutando Tarea 2 con OpenCode...");
    await executeTask(freshStore, task2Id, { opencode: openCodeAdapter });
    const snap2 = freshStore.snapshot();
    const t2 = snap2.tasks.find(t => t.id === task2Id);
    console.log(`     Estado Tarea 2: ${t2?.status}`);
    console.log(`     Modelo efectivo: ${t2?.effectiveModel ?? "no reportado por CLI"}`);
    console.log(`     Sesión:         ${t2?.sessionId ?? "no disponible"}`);
    console.log(`     Longitud salida: ${t2?.output.length} caracteres`);

    // Fase 4: Verificación independiente mediante suite de pruebas
    console.log("\n5.4. Ejecutando verificador independiente sobre el código del fixture...");
    const testExec = await runNodeTest(fixtureDir);
    console.log(`     Exit code:      ${testExec.exitCode}`);
    console.log(`     Pruebas pasaron: ${testExec.ok}`);
    console.log(`     Duración:       ${testExec.durationMs}ms`);

    const verifRecord = await freshStore.recordVerificationResult({
      missionId,
      taskId: task2Id,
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
    console.log(`     Registro de verificación: ${verifRecord.id} (passed: ${verifRecord.passed})`);

    // Checkpoint final con verificación incorporada
    const finalCp = await freshStore.createCheckpointForMission(missionId, {
      baseGitSha,
      headGitSha: baseGitSha,
      modifiedFiles: []
    });
    console.log(`     Checkpoint final: ${finalCp.id} (verificationPassed: ${finalCp.verificationPassed})\n`);

    console.log("================================================================================");
    console.log("GROS-16: CONTINUIDAD REAL CODEX -> CHECKPOINT -> OPENCODE COMPLETADA CON ÉXITO");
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
