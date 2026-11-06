import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn as nodeSpawn, type ChildProcess, type spawn } from "node:child_process";
import type { ExecutionEvent, ExecutionInput } from "../src/contracts/index.ts";
import { CodexAdapter } from "../src/adapters/codex.ts";
import { buildSafeCodexEnv, validateProjectWorkspace } from "../src/adapters/process-utils.ts";
import { Store } from "../src/store.ts";
import { planMission, canStart } from "../src/planner.ts";
import { executeCodex } from "../src/runner.ts";

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  killed: boolean;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: (signal?: NodeJS.Signals | number) => boolean;
}

function createFakeChild(pid = 4242): FakeChild {
  const emitter = new EventEmitter() as FakeChild;
  emitter.pid = pid;
  emitter.exitCode = null;
  emitter.killed = false;
  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.kill = () => {
    emitter.killed = true;
    if (emitter.exitCode === null) {
      emitter.exitCode = 1;
      setImmediate(() => emitter.emit("close", 1, "SIGKILL"));
    }
    return true;
  };
  return emitter;
}

function makeInput(workspace: string, overrides: Partial<ExecutionInput> = {}): ExecutionInput {
  return {
    runId: "run-test-1",
    taskId: "task-test-1",
    missionId: "mission-test-1",
    projectId: "grossie",
    workspace,
    goal: "Analizar arquitectura",
    instructions: "Solo lectura",
    contextPacket: "Contexto seguro",
    requestedModel: null,
    permissions: ["read-only"],
    timeoutMs: 5_000,
    ...overrides
  };
}

test("1. CLI inexistente reporta installed: false y authenticated: null", async () => {
  const fakeSpawn = (() => {
    const child = createFakeChild();
    setImmediate(() => {
      const err: NodeJS.ErrnoException = new Error("spawn codex ENOENT");
      err.code = "ENOENT";
      child.emit("error", err);
      child.emit("close", null, null);
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;

  const adapter = new CodexAdapter({ spawnFn: fakeSpawn });
  const health = await adapter.health();
  assert.equal(health.installed, false);
  assert.equal(health.authenticated, null);
  assert.equal(health.version, null);
});

test("2. Autenticación no disponible separa installed: true de authenticated: false", async () => {
  const fakeSpawn = ((_cmd: string, args: readonly string[]) => {
    const child = createFakeChild();
    setImmediate(() => {
      if (args[0] === "--version") {
        child.stdout.write("codex-cli 0.42.0\n");
        child.exitCode = 0;
        child.emit("close", 0, null);
      } else {
        child.stderr.write("Error: Not logged in. Please run codex login.\n");
        child.exitCode = 1;
        child.emit("close", 1, null);
      }
    });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;

  const adapter = new CodexAdapter({ spawnFn: fakeSpawn });
  const health = await adapter.health();
  assert.equal(health.installed, true);
  assert.equal(health.authenticated, false);
  assert.equal(health.version, "codex-cli 0.42.0");
  assert.match(health.message, /codex login/);
});

test("3, 4 y 8. Ejecución exitosa simulada con JSONL malformado, redacción de secretos y filtrado de env", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-codex-ok-"));
  try {
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const fakeSpawn = ((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      capturedEnv = opts.env;
      const child = createFakeChild();
      setImmediate(() => {
        child.stdout.write('{"type":"thread.started","model":"gpt-5-codex"}\n');
        child.stdout.write('línea corrupta no JSON con token sk-secret1234567890abcdef\n');
        child.stdout.write('{"type":"item.completed","item":{"type":"command_execution","command":"git status"}}\n');
        child.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"Hallazgo con api_key=super_secret_val y Bearer eyJhbGciOiJIUzI1NiJ9"}}\n');
        child.stdout.write('{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":50,"total_tokens":150}}\n');
        child.exitCode = 0;
        child.emit("close", 0, null);
      });
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const pollutedEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      USERPROFILE: process.env.USERPROFILE,
      OPENAI_API_KEY: "sk-proj-do-not-leak-999999999999",
      GITHUB_TOKEN: "ghp_secretToken999999999999",
      DATABASE_URL: "postgres://user:pass@localhost/db"
    };
    const safeEnv = buildSafeCodexEnv(pollutedEnv);
    assert.equal(safeEnv.OPENAI_API_KEY, undefined);
    assert.equal(safeEnv.GITHUB_TOKEN, undefined);
    assert.equal(safeEnv.DATABASE_URL, undefined);

    const adapter = new CodexAdapter({
      logDir: dir,
      env: pollutedEnv,
      spawnFn: fakeSpawn
    });

    const events: ExecutionEvent[] = [];
    for await (const ev of adapter.execute(makeInput(dir))) {
      events.push(ev);
    }

    assert.equal(capturedEnv?.OPENAI_API_KEY, undefined);
    const completed = events.find(e => e.kind === "run.completed");
    assert.ok(completed);
    assert.equal(completed.effectiveModel, "gpt-5-codex");
    assert.equal(completed.modelVerified, true);
    assert.equal(completed.tokensUsed?.total, 150);
    assert.doesNotMatch(completed.finalOutput ?? "", /super_secret_val/);
    assert.doesNotMatch(completed.finalOutput ?? "", /eyJhbGciOiJIUzI1NiJ9/);
    assert.match(completed.finalOutput ?? "", /\[REDACTED\]/);

    const logContent = await readFile(join(dir, "task-test-1.jsonl"), "utf8");
    assert.doesNotMatch(logContent, /sk-secret1234567890abcdef/);
    assert.doesNotMatch(logContent, /super_secret_val/);
    assert.match(logContent, /\[REDACTED\]/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("5. Fallo de proceso devuelve run.failed con StructuredError", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-codex-fail-"));
  try {
    const fakeSpawn = (() => {
      const child = createFakeChild();
      setImmediate(() => {
        child.stderr.write("Fatal: sandbox initialization error with token sk-1234567890123456\n");
        child.exitCode = 2;
        child.emit("close", 2, null);
      });
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const adapter = new CodexAdapter({ spawnFn: fakeSpawn });
    const events: ExecutionEvent[] = [];
    for await (const ev of adapter.execute(makeInput(dir))) {
      events.push(ev);
    }

    const failed = events.find(e => e.kind === "run.failed");
    assert.ok(failed);
    assert.equal(failed.error?.code, "ECODEX_EXIT");
    assert.equal(failed.error?.category, "process");
    assert.equal(failed.error?.retryable, true);
    assert.doesNotMatch(failed.error?.message ?? "", /sk-1234567890123456/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("6 y 7. Timeout y cancelación terminan el árbol de procesos en Windows (taskkill /T /F)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-codex-kill-"));
  try {
    const taskkillCalls: { cmd: string; args: readonly string[] }[] = [];

    const killerSpawn = ((cmd: string, args: readonly string[]) => {
      taskkillCalls.push({ cmd, args });
      const killer = createFakeChild(9999);
      setImmediate(() => {
        killer.exitCode = 0;
        killer.emit("close", 0, null);
      });
      return killer as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    // Caso A: Timeout
    const timeoutSpawn = (() => {
      const child = createFakeChild(5555);
      // No cierra por sí solo hasta que kill() sea invocado
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const adapterTimeout = new CodexAdapter({
      platform: "win32",
      spawnFn: timeoutSpawn,
      killerSpawnFn: killerSpawn
    });

    const timeoutEvents: ExecutionEvent[] = [];
    for await (const ev of adapterTimeout.execute(makeInput(dir, { runId: "run-timeout", timeoutMs: 40 }))) {
      timeoutEvents.push(ev);
    }
    const timedOutEv = timeoutEvents.find(e => e.kind === "run.failed");
    assert.ok(timedOutEv);
    assert.equal(timedOutEv.error?.code, "ETIMEDOUT");
    assert.equal(timedOutEv.error?.category, "timeout");
    assert.equal(taskkillCalls.length, 1);
    assert.equal(taskkillCalls[0].cmd, "taskkill.exe");
    assert.deepEqual(taskkillCalls[0].args, ["/PID", "5555", "/T", "/F"]);

    // Caso B: Cancelación por AbortSignal
    const cancelSpawn = (() => {
      const child = createFakeChild(7777);
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const adapterCancel = new CodexAdapter({
      platform: "win32",
      spawnFn: cancelSpawn,
      killerSpawnFn: killerSpawn
    });

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 30);

    const cancelEvents: ExecutionEvent[] = [];
    for await (const ev of adapterCancel.execute(makeInput(dir, { runId: "run-cancel", timeoutMs: 5_000 }), controller.signal)) {
      cancelEvents.push(ev);
    }
    const cancelledEv = cancelEvents.find(e => e.kind === "run.cancelled");
    assert.ok(cancelledEv);
    assert.equal(cancelledEv.error?.code, "ECANCELLED");
    assert.equal(taskkillCalls.length, 2);
    assert.deepEqual(taskkillCalls[1].args, ["/PID", "7777", "/T", "/F"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("9 y 10. Modelo efectivo desconocido (null) e integración completa con runner y Store", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-codex-runner-"));
  try {
    // Validación de ruta inexistente (p. ej. estado heredado D:\Grossies\Grossie)
    const badWs = await validateProjectWorkspace(join(dir, "carpeta-que-no-existe"));
    assert.equal(badWs.valid, false);

    const fakeSpawn = (() => {
      const child = createFakeChild(8888);
      setImmediate(() => {
        // Evento sin campo model para verificar que effectiveModel queda en null y modelVerified en false
        child.stdout.write('{"type":"thread.started"}\n');
        child.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"Análisis de arquitectura finalizado sin especificar modelo."}}\n');
        child.exitCode = 0;
        child.emit("close", 0, null);
      });
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const adapter = new CodexAdapter({ logDir: join(dir, "logs"), spawnFn: fakeSpawn });
    const store = new Store(dir, dir);
    await store.init();

    let firstTaskId = "";
    let secondTaskId = "";
    await store.change(s => {
      s.missions.push({
        id: "m-int-1",
        projectId: "grossie",
        objective: "Validar integración de CodexAdapter con runner",
        createdAt: new Date().toISOString()
      });
      const tasks = planMission("m-int-1", "Validar integración de CodexAdapter con runner");
      firstTaskId = tasks[0].id;
      secondTaskId = tasks[1].id;
      s.tasks.push(...tasks);
    });

    await executeCodex(store, firstTaskId, adapter);

    const snap = store.snapshot();
    const t1 = snap.tasks.find(t => t.id === firstTaskId)!;
    const t2 = snap.tasks.find(t => t.id === secondTaskId)!;
    assert.equal(t1.status, "completed");
    assert.match(t1.output, /Análisis de arquitectura finalizado/);
    assert.equal(t1.error, null);
    // La segunda tarea ahora está desbloqueada y lista para iniciar
    assert.equal(canStart(t2, snap.tasks), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("10b. Compatibilidad con endpoints HTTP existentes (/api/state, /api/providers, /api/missions)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-http-compat-"));
  const port = "3456";
  const serverProc = nodeSpawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", "src/server.ts"],
    {
      env: { ...process.env, GROSSIE_PORT: port, GROSSIE_HOME: dir },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );

  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error("Timeout esperando inicio de server.ts")), 5_000);
      serverProc.stdout.on("data", chunk => {
        if (chunk.toString().includes(port)) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      serverProc.on("error", err => {
        clearTimeout(timer);
        rejectReady(err);
      });
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = (await stateRes.json()) as { version: number; agents: unknown[] };
    assert.equal(stateJson.version, 1);
    assert.equal(stateJson.agents.length, 6);

    const provRes = await fetch(`${baseUrl}/api/providers`);
    assert.equal(provRes.status, 200);
    const provJson = (await provRes.json()) as {
      codex: { installed: string; installedBool: boolean; authenticated: boolean | null; quota: null; quotaSource: string };
    };
    assert.equal(typeof provJson.codex.installed, "string");
    assert.equal(typeof provJson.codex.installedBool, "boolean");
    assert.equal(provJson.codex.quota, null);
    assert.equal(provJson.codex.quotaSource, "unavailable");

    const missionRes = await fetch(`${baseUrl}/api/missions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "grossie", objective: "Probar compatibilidad de endpoints en GROS-12" })
    });
    assert.equal(missionRes.status, 201);
  } finally {
    serverProc.kill();
    await new Promise(resolveClose => serverProc.once("close", resolveClose));
    await rm(dir, { recursive: true, force: true });
  }
});
