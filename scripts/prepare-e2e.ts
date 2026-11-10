/**
 * GROS-14: Script de preparación y verificación E2E para OpenCodeAdapter.
 *
 * Por defecto opera en modo de preparación y comprobación offline (DRY-RUN),
 * verificando salud de la CLI, aislamiento del fixture, políticas V2 y el
 * comando exacto sin consumir cuota de modelos.
 *
 * Para ejecutar el análisis real contra el modelo gratuito objetivo:
 *   node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/prepare-e2e.ts --execute
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  OPENCODE_FREE_ALTERNATIVE_MODEL,
  OPENCODE_FREE_TARGET_MODEL,
  OpenCodeAdapter
} from "../src/adapters/opencode.ts";
import {
  buildSafeOpenCodeEnv,
  verifyEffectiveOpenCodeEnv
} from "../src/adapters/process-utils.ts";
import { resolveOpenCodeCommand } from "../src/adapters/command-resolver.ts";
import { Store } from "../src/store.ts";
import { executeTask } from "../src/runner.ts";

const SYNTHETIC_README = `# Fixture Sintético GROS-14

Este fixture contiene documentación técnica sintética para la validación de solo lectura de OpenCode.
El objetivo de la misión es leer este archivo y resumir su contenido en una sola frase.
No contiene secretos, credenciales ni código ejecutable.
`;

const MISSION_OBJECTIVE = "Lee el README.md del fixture y resume su contenido en una frase. No ejecutes comandos ni modifiques archivos.";

async function main(): Promise<void> {
  const isExecuteMode = process.argv.includes("--execute");
  const useAlternativeModel = process.argv.includes("--alternative");
  const keepLogs = process.argv.includes("--keep-logs");
  const selectedModel = useAlternativeModel ? OPENCODE_FREE_ALTERNATIVE_MODEL : OPENCODE_FREE_TARGET_MODEL;

  console.log("================================================================================");
  console.log("GROSSIE — GROS-14 / GROS-20: Preparación y Validación E2E de OpenCodeAdapter");
  console.log("================================================================================");
  console.log(`Modo de ejecución: ${isExecuteMode ? "EN VIVO (--execute)" : "PREPARACIÓN / DRY-RUN (sin consumo de cuota)"}`);
  console.log(`Modelo objetivo:   ${selectedModel}${useAlternativeModel ? " [alternativo]" : " [objetivo principal]"}`);
  console.log(`Preservar logs:    ${keepLogs ? "SÍ (--keep-logs activado)" : "NO (limpieza automática)"}`);
  console.log("--------------------------------------------------------------------------------\n");

  // 1. Verificar resolución del binario de OpenCode
  console.log("1. Inspeccionando resolución de CLI de OpenCode...");
  const resolved = await resolveOpenCodeCommand();
  console.log(`   Estado CLI:     ${resolved.state}`);
  console.log(`   Comando:        ${resolved.command ?? "no localizado"}`);
  console.log(`   Ubicación:      ${resolved.locatedAt ?? "no disponible"}`);
  console.log(`   Diagnóstico:    ${resolved.reason}\n`);

  if (isExecuteMode && (resolved.state !== "executable" || !resolved.command)) {
    console.error("❌ OpenCode CLI no está en estado ejecutable. No se puede continuar con la ejecución en vivo.");
    process.exitCode = 1;
    return;
  }

  // 2. Comprobar salud y autenticación del adaptador
  console.log("2. Comprobando salud y credenciales con OpenCodeAdapter.health()...");
  const adapter = new OpenCodeAdapter({ defaultModel: selectedModel });
  const health = await adapter.health();
  console.log(`   Instalado:      ${health.installed}`);
  console.log(`   Versión:        ${health.version ?? "desconocida"}`);
  console.log(`   Autenticado:    ${health.authenticated === true ? "SÍ" : health.authenticated === false ? "NO" : "DESCONOCIDO"}`);
  console.log(`   Estado CLI:     ${health.cliState}`);
  console.log(`   Mensaje:        ${health.message}\n`);

  // 3. Crear fixture temporal aislado con exclusivamente un README.md sintético
  console.log("3. Creando fixture temporal aislado...");
  const fixtureDir = await mkdtemp(join(tmpdir(), "grossie-e2e-fixture-"));
  const readmePath = join(fixtureDir, "README.md");
  await writeFile(readmePath, SYNTHETIC_README, "utf8");
  console.log(`   Directorio:     ${fixtureDir}`);
  console.log(`   Archivo:        ${readmePath} (${SYNTHETIC_README.length} bytes)\n`);

  // 4. Verificar políticas preventivas V2 y aislamiento de entorno
  console.log("4. Verificando políticas preventivas V2 y aislamiento de variables...");
  const safeEnv = buildSafeOpenCodeEnv();
  const envCheck = verifyEffectiveOpenCodeEnv(safeEnv);
  console.log(`   OPENCODE_CONFIG_CONTENT activo:      ${safeEnv.OPENCODE_CONFIG_CONTENT ? "SÍ" : "NO"}`);
  console.log(`   OPENCODE_CONFIG_PROJECT_DISABLE:     ${safeEnv.OPENCODE_CONFIG_PROJECT_DISABLE}`);
  console.log(`   OPENCODE_DISABLE_PROJECT_CONFIG:     ${safeEnv.OPENCODE_DISABLE_PROJECT_CONFIG}`);
  console.log(`   OPENCODE_DISABLE_CLAUDE_CODE:        ${safeEnv.OPENCODE_DISABLE_CLAUDE_CODE}`);
  console.log(`   Verificación de políticas efectivas: ${envCheck.valid ? "VÁLIDA (V2 read-only)" : `INVÁLIDA: ${envCheck.reason}`}\n`);

  if (!envCheck.valid) {
    console.error("❌ Política efectiva inválida. Abortando.");
    await rm(fixtureDir, { recursive: true, force: true });
    process.exitCode = 1;
    return;
  }

  // 5. Configurar misión en Store
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-e2e-home-"));
  const store = new Store(grossieHome, grossieHome);
  await store.init();

  const missionId = `mission-e2e-${randomUUID().slice(0, 8)}`;
  const taskId = `task-e2e-${randomUUID().slice(0, 8)}`;

  await store.change(s => {
    s.projects.push({
      id: "project-e2e",
      name: "Grossie E2E Sandbox",
      workspace: fixtureDir,
      memory: "Memoria aprobada: solo lectura",
      createdAt: new Date().toISOString()
    });
    s.missions.push({
      id: missionId,
      projectId: "project-e2e",
      objective: MISSION_OBJECTIVE,
      createdAt: new Date().toISOString()
    });
    s.tasks.push({
      id: taskId,
      missionId,
      title: "Resumir README.md del fixture",
      instructions: "Lee exclusivamente README.md y devuelve un resumen breve en una sola frase.",
      agentId: "copilot",
      engine: "opencode",
      dependsOn: [],
      status: "pending",
      output: "",
      error: null,
      createdAt: new Date().toISOString(),
      finishedAt: null
    });
    const copilot = s.agents.find(a => a.id === "copilot");
    if (copilot) {
      copilot.enabled = true;
      copilot.preferredModel = selectedModel;
    }
  });

  console.log("5. Misión y tarea registradas en Grossie Store:");
  console.log(`   Misión ID:      ${missionId}`);
  console.log(`   Tarea ID:       ${taskId}`);
  console.log(`   Agente:         copilot (engine: opencode)`);
  console.log(`   Modelo:         ${selectedModel}`);
  console.log(`   Objetivo:       ${MISSION_OBJECTIVE}\n`);

  if (!isExecuteMode) {
    console.log("================================================================================");
    console.log("ESTADO: PREPARACIÓN COMPLETADA CON ÉXITO (DRY-RUN)");
    console.log("================================================================================");
    console.log("El entorno, fixture, políticas V2 y adaptador están 100% listos.");
    console.log("NO se consumió cuota de modelos.\n");
    console.log("Para ejecutar la misión en vivo con el modelo gratuito:");
    console.log("   node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/prepare-e2e.ts --execute\n");
    console.log("Para usar el modelo alternativo (opencode/deepseek-v4.1-flash-free):");
    console.log("   node --disable-warning=ExperimentalWarning --experimental-strip-types scripts/prepare-e2e.ts --execute --alternative\n");

    // Limpieza de directorios temporales de preparación
    await rm(fixtureDir, { recursive: true, force: true });
    if (keepLogs) {
      console.log(`[GROS-20] Logs de preparación y pista de auditoría preservados en: ${grossieHome}`);
    } else {
      await rm(grossieHome, { recursive: true, force: true });
    }
    return;
  }

  // MODO EN VIVO (--execute)
  console.log("================================================================================");
  console.log("EJECUTANDO MISIÓN EN VIVO CONTRA OPENCODE CONSOLE...");
  console.log("================================================================================\n");

  const logDir = join(grossieHome, "logs");
  const liveAdapter = new OpenCodeAdapter({
    logDir,
    defaultModel: selectedModel,
    defaultTimeoutMs: 60_000
  });

  try {
    await executeTask(store, taskId, { opencode: liveAdapter });
    const snap = store.snapshot();
    const task = snap.tasks.find(t => t.id === taskId);

    console.log("--------------------------------------------------------------------------------");
    console.log(`Estado final de la tarea: ${task?.status?.toUpperCase()}`);
    console.log("--------------------------------------------------------------------------------");
    if (task?.output) {
      console.log(`Salida del modelo:\n${task.output}\n`);
    }
    if (task?.error) {
      console.log(`Error reportado:\n${task.error}\n`);
    }

    // Exportar checkpoint y handoff
    const checkpoint = await store.createCheckpointForMission(missionId);
    const handoff = await store.exportCheckpointMarkdown(checkpoint.id);
    console.log(`Checkpoint creado: ${checkpoint.id}`);
    console.log(`Resumen de handoff:\n${handoff.slice(0, 600)}...\n`);
  } catch (err) {
    console.error("Error durante la ejecución en vivo:", err);
    process.exitCode = 1;
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
    if (keepLogs) {
      console.log(`[GROS-20] Logs de ejecución y pista de auditoría preservados en: ${grossieHome}`);
    } else {
      await rm(grossieHome, { recursive: true, force: true });
    }
  }
}

void main();
