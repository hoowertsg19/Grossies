/**
 * Harness OFFLINE para pruebas de propagación de fallos del E2E (GROS-16).
 * Ejecuta las MISMAS funciones de fase que el script real (`runPhaseA`/`runPhaseB`) pero con
 * adaptadores sintéticos: no invoca modelos ni consume cuota. Solo vive bajo `test/`.
 *
 * Los escenarios "lie-*" simulan un worker defectuoso que sale con 0 sin haber cumplido su
 * contrato, para demostrar que el orquestador no se fía del código de salida.
 */
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Store } from "../../src/store.ts";
import { executeTask } from "../../src/runner.ts";
import { createStructuredError } from "../../src/contracts/validators.ts";
import type {
  ExecutionEvent,
  ExecutionInput,
  ProviderAdapter
} from "../../src/contracts/provider.ts";
import { runPhaseA, runPhaseB } from "../../scripts/e2e-handoff-core.ts";

function opt(name: string): string {
  const prefix = `--${name}=`;
  const found = process.argv.find(a => a.startsWith(prefix));
  if (!found) throw new Error(`Falta --${name}`);
  return found.slice(prefix.length);
}

type Behavior = "ok" | "fail" | "cancel" | "timeout" | "hang";

function mockAdapter(providerId: "codex" | "opencode", behavior: Behavior): ProviderAdapter {
  const now = () => new Date().toISOString();
  return {
    id: providerId,
    async health() {
      return { providerId, installed: true, authenticated: true, version: "synthetic", message: "ok", checkedAt: now(), cliState: "executable" };
    },
    async capabilities() {
      return { providerId, models: [], readOnlyByDefault: true, supportsSandbox: true, supportsStreaming: true, supportsCancellation: true, supportsWorktreeIsolation: true };
    },
    async quota() {
      return { providerId, status: "available", confidence: "unknown", remaining: null, limit: null, unit: null, resetAt: null, source: null, sampledAt: now() };
    },
    async cancel() {},
    async *execute(input: ExecutionInput): AsyncIterable<ExecutionEvent> {
      const base = {
        id: `ev-${providerId}-${behavior}`,
        runId: input.runId,
        taskId: input.taskId,
        missionId: input.missionId,
        providerId,
        requestedModel: null,
        effectiveModel: null,
        modelVerified: false,
        timestamp: now()
      };
      const err = (code: string, category: "process" | "timeout" | "cancelled", message: string) =>
        createStructuredError({ code, category, message, retryable: false, providerId, runId: input.runId });
      if (behavior === "hang") {
        await new Promise<void>(() => { setInterval(() => {}, 1000); });
      }
      if (behavior === "fail") {
        yield { ...base, kind: "run.failed", message: "Fallo sintético del proveedor", error: err("ESYNTHETIC_EXIT", "process", "Fallo sintético del proveedor") };
        return;
      }
      if (behavior === "cancel") {
        yield { ...base, kind: "run.cancelled", message: "Cancelación sintética", error: err("ECANCELLED", "cancelled", "Cancelación sintética") };
        return;
      }
      if (behavior === "timeout") {
        yield { ...base, kind: "run.failed", message: "Tiempo límite excedido (sintético)", error: err("ETIMEDOUT", "timeout", "Tiempo límite excedido (sintético)") };
        return;
      }
      yield {
        ...base,
        kind: "run.completed",
        message: "Completado (sintético)",
        sessionId: `sess-${providerId}-synthetic`,
        finalOutput: `Salida sintética de ${providerId}`
      };
    }
  };
}

async function main(): Promise<void> {
  const phase = opt("phase");
  const scenario = opt("scenario");
  const opts = {
    grossieHome: opt("grossie-home"),
    missionId: opt("mission-id"),
    taskId: opt("task-id"),
    baseGitSha: opt("base-sha"),
    fixtureDir: process.argv.some(a => a.startsWith("--fixture-dir=")) ? opt("fixture-dir") : undefined
  };
  console.log(`HARNESS_PID=${process.pid} phase=${phase} scenario=${scenario}`);

  if (phase === "a") {
    const behavior: Behavior = (["fail", "cancel", "timeout", "hang"] as const).find(b => b === scenario) ?? "ok";
    const adapters = { codex: mockAdapter("codex", behavior) };
    if (scenario === "lie-no-checkpoint") {
      // Worker defectuoso: completa la tarea pero nunca genera checkpoint y sale con 0.
      const store = new Store(opts.grossieHome, opts.grossieHome);
      await store.init();
      await executeTask(store, opts.taskId, adapters);
      process.exit(0);
    }
    const result = await runPhaseA(opts, adapters, l => console.log(l));
    if (scenario === "lie-corrupt-checkpoint") {
      // Worker defectuoso: corrompe el checkpoint ya escrito y sale con 0.
      await writeFile(join(opts.grossieHome, "checkpoints", `latest-${opts.missionId}.json`), "{ corrupto", "utf8");
      process.exit(0);
    }
    if (!result.ok) console.error(`FALLO: ${result.reason}`);
    process.exit(result.ok ? 0 : 1);
  }

  const behavior: Behavior = (["fail", "cancel", "timeout", "hang"] as const).find(b => b === scenario) ?? "ok";
  const adapters = { opencode: mockAdapter("opencode", behavior) };
  if (scenario === "lie-no-verification") {
    // Worker defectuoso: completa la tarea y sale con 0 sin verificar ni generar checkpoint final.
    const store = new Store(opts.grossieHome, opts.grossieHome);
    await store.init();
    await executeTask(store, opts.taskId, adapters);
    process.exit(0);
  }
  const result = await runPhaseB(opts, { adapters }, l => console.log(l));
  if (!result.ok) console.error(`FALLO: ${result.reason}`);
  process.exit(result.ok ? 0 : 1);
}

main().catch(e => {
  console.error(`HARNESS_ERROR: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
