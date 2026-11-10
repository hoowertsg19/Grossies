import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn as nodeSpawn, type ChildProcess, type spawn } from "node:child_process";
import type { ExecutionEvent, ExecutionInput } from "../src/contracts/index.ts";
import { CodexAdapter, SAFE_MODEL_ID } from "../src/adapters/codex.ts";
import { resolveCodexCommand, resolveShimEntrypoint } from "../src/adapters/command-resolver.ts";
import { buildSafeCodexEnv, validateProjectWorkspace } from "../src/adapters/process-utils.ts";
import { redactDeep, redactSecrets } from "../src/adapters/redaction.ts";
import { Store } from "../src/store.ts";
import { planMission, canStart } from "../src/planner.ts";
import { cancelTask, executeCodex, isRunning } from "../src/runner.ts";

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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidExit(pid: number, timeoutMs = 4_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

test("M-1. Distingue CLI ausente (missing), bloqueada (blocked), shim inválido (unsupported) y ejecutable", async () => {
  // 1a. Ausente en PATH
  const missingAdapter = new CodexAdapter({
    commandResolver: async () => ({
      state: "missing",
      command: null,
      prefixArgs: [],
      locatedAt: null,
      reason: "Codex CLI no localizada en PATH"
    })
  });
  const missingHealth = await missingAdapter.health();
  assert.equal(missingHealth.installed, false);
  assert.equal(missingHealth.authenticated, null);
  assert.equal(missingHealth.cliState, "missing");

  // 1b. Localizada en PATH pero bloqueada por EPERM/EACCES al leer el shim
  const blockedResolved = await resolveCodexCommand(
    { PATH: "C:\\fake\\bin" },
    "win32",
    {
      isFile: async p => p.endsWith("codex.cmd"),
      readFile: async () => {
        const err: NodeJS.ErrnoException = new Error("EPERM: operation not permitted");
        err.code = "EPERM";
        throw err;
      },
      access: async () => {},
      realpath: async p => p
    }
  );
  assert.equal(blockedResolved.state, "blocked");
  assert.equal(blockedResolved.command, null);

  const blockedAdapter = new CodexAdapter({ commandResolver: async () => blockedResolved });
  const blockedHealth = await blockedAdapter.health();
  assert.equal(blockedHealth.installed, true);
  assert.equal(blockedHealth.authenticated, null);
  assert.equal(blockedHealth.cliState, "blocked");

  // 1c. Shim que intenta apuntar fuera de su directorio es rechazado como unsupported
  const escapeShim = await resolveShimEntrypoint("C:\\fake\\bin\\codex.cmd", {
    isFile: async () => true,
    readFile: async () => '@IF EXIST "%~dp0\\node.exe" "%~dp0\\..\\..\\evil.js" %*\r\n',
    access: async () => {},
    realpath: async p => p
  });
  assert.equal(escapeShim.state, "unsupported");
  assert.equal(escapeShim.command, null);

  // 1d. Shim npm válido resuelve entrypoint JS con process.execPath y shell: false
  const validShim = await resolveShimEntrypoint("C:\\fake\\bin\\codex.cmd", {
    isFile: async () => true,
    readFile: async () => '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    access: async () => {},
    realpath: async p => p
  });
  assert.equal(validShim.state, "executable");
  assert.equal(validShim.command, process.execPath);
  assert.deepEqual(validShim.prefixArgs, ["C:\\fake\\bin\\node_modules\\@openai\\codex\\bin\\codex.js"]);

  // 1e. Verificación real en el host actual sin emitir DEP0190
  let dep0190Emitted = false;
  const onWarning = (w: Error & { code?: string }) => {
    if (w.code === "DEP0190") dep0190Emitted = true;
  };
  process.on("warning", onWarning);
  try {
    const hostAdapter = new CodexAdapter();
    const hostHealth = await hostAdapter.health();
    assert.equal(dep0190Emitted, false, "No debe emitirse [DEP0190] DeprecationWarning");
    assert.ok(["missing", "blocked", "unsupported", "executable"].includes(hostHealth.cliState ?? ""));
    if (hostHealth.cliState === "blocked") {
      assert.equal(hostHealth.installed, true);
      assert.equal(hostHealth.authenticated, null);
    }
  } finally {
    process.off("warning", onWarning);
  }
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
  assert.equal(health.cliState, "executable");
  assert.equal(health.version, "codex-cli 0.42.0");
  assert.match(health.message, /codex login/);
});

test("M-2. Validación segura de rutas con fs.realpath() rechaza junctions/symlinks hacia rutas protegidas", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-realpath-"));
  try {
    // Ruta inexistente (p. ej. estado heredado D:\Grossies\Grossie)
    const missingWs = await validateProjectWorkspace(join(dir, "no-existe"));
    assert.equal(missingWs.valid, false);

    // Directorio de credenciales oculto (.ssh)
    const sshDir = join(dir, ".ssh");
    await mkdir(sshDir, { recursive: true });
    const sshCheck = await validateProjectWorkspace(sshDir);
    assert.equal(sshCheck.valid, false);

    // Junction/symlink que aparenta ser un proyecto inocente pero apunta a .ssh
    const linkToSsh = join(dir, "innocent-link-ssh");
    await symlink(sshDir, linkToSsh, "junction");
    const linkSshCheck = await validateProjectWorkspace(linkToSsh);
    assert.equal(linkSshCheck.valid, false);
    assert.match(linkSshCheck.reason ?? "", /credenciales|sensible/i);

    if (process.platform === "win32") {
      const linkToWin = join(dir, "innocent-link-windows");
      await symlink("C:\\Windows\\System32", linkToWin, "junction");
      const linkWinCheck = await validateProjectWorkspace(linkToWin);
      assert.equal(linkWinCheck.valid, false);
      assert.match(linkWinCheck.reason ?? "", /sistema/i);
    }

    // Junction hacia un directorio válido sí se permite y devuelve la ruta canónica real
    const realProjectDir = join(dir, "real-project");
    const linkToProject = join(dir, "project-junction");
    await mkdir(realProjectDir, { recursive: true });
    await symlink(realProjectDir, linkToProject, "junction");
    const validCheck = await validateProjectWorkspace(linkToProject);
    assert.equal(validCheck.valid, true);
    assert.equal(validCheck.resolvedPath.toLowerCase(), (await realpath(realProjectDir)).toLowerCase());
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("M-3, M-4 y m-1. Bloqueo de modelos con prefijo '-', filtrado de entorno y redacción profunda (incluyendo JSON escapado)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-codex-sec-"));
  try {
    assert.equal(SAFE_MODEL_ID.test("gpt-5-codex"), true);
    assert.equal(SAFE_MODEL_ID.test("--dangerously-bypass-approvals-and-sandbox"), false);
    assert.equal(SAFE_MODEL_ID.test("-o=evil"), false);

    // Intento de inyección de flag vía requestedModel no debe llegar a invocar spawn
    let spawnCalled = false;
    const neverSpawn = (() => {
      spawnCalled = true;
      return createFakeChild() as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const flagAdapter = new CodexAdapter({ spawnFn: neverSpawn });
    const flagEvents: ExecutionEvent[] = [];
    for await (const ev of flagAdapter.execute(makeInput(dir, { requestedModel: "--model-injection" }))) {
      flagEvents.push(ev);
    }
    assert.equal(spawnCalled, false);
    assert.equal(flagEvents[0]?.kind, "run.failed");
    assert.equal(flagEvents[0]?.error?.code, "EINVALID_MODEL");

    // Filtrado de entorno por defecto vs opt-in explícito
    const pollutedEnv: NodeJS.ProcessEnv = {
      Path: process.env.PATH,
      SystemDrive: "C:",
      ProgramData: "C:\\ProgramData",
      CODEX_HOME: "C:\\Users\\test\\.codex",
      OPENAI_API_KEY: "sk-proj-do-not-leak-999999999999",
      CODEX_API_KEY: "sk-codex-do-not-leak-888888888888",
      GITHUB_TOKEN: "ghp_secretToken999999999999",
      DATABASE_URL: "postgres://user:pass@localhost/db"
    };
    const defaultSafeEnv = buildSafeCodexEnv(pollutedEnv);
    assert.equal(defaultSafeEnv.OPENAI_API_KEY, undefined);
    assert.equal(defaultSafeEnv.CODEX_API_KEY, undefined);
    assert.equal(defaultSafeEnv.GITHUB_TOKEN, undefined);
    assert.equal(defaultSafeEnv.DATABASE_URL, undefined);
    assert.equal(defaultSafeEnv.SystemDrive, "C:");
    assert.equal(defaultSafeEnv.CODEX_HOME, "C:\\Users\\test\\.codex");

    const optInEnv = buildSafeCodexEnv(pollutedEnv, { allowCodexCredentialEnv: true });
    assert.equal(optInEnv.OPENAI_API_KEY, "sk-proj-do-not-leak-999999999999");
    assert.equal(optInEnv.CODEX_API_KEY, "sk-codex-do-not-leak-888888888888");
    assert.equal(optInEnv.GITHUB_TOKEN, undefined);

    // Redacción profunda incluyendo comillas escapadas en JSON serializado
    const escapedJsonLine = '{"type":"item.completed","item":{"type":"agent_message","text":"Config: {\\"api_key\\":\\"super_secret_escaped_123456\\",\\"token\\":\\"sk-abcdef1234567890\\"}"}}';
    assert.doesNotMatch(redactSecrets(escapedJsonLine), /super_secret_escaped_123456/);
    assert.doesNotMatch(redactSecrets(escapedJsonLine), /sk-abcdef1234567890/);

    const nestedObj = redactDeep({
      msg: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      nested: { raw: '{\\"password\\":\\"my_hunter2_password\\"}' }
    });
    assert.doesNotMatch(nestedObj.msg, /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9/);
    assert.doesNotMatch(nestedObj.nested.raw, /my_hunter2_password/);

    // Ejecución simulada completa verificando que eventos y logs estén redactados
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const fakeSpawn = ((_cmd: string, _args: readonly string[], opts: { env?: NodeJS.ProcessEnv }) => {
      capturedEnv = opts.env;
      const child = createFakeChild();
      setImmediate(() => {
        child.stdout.write('{"type":"thread.started","model":"gpt-5-codex"}\n');
        child.stdout.write('línea corrupta no JSON con token sk-secret1234567890abcdef\n');
        child.stdout.write('{"type":"item.completed","item":{"type":"command_execution","command":"git status"}}\n');
        child.stdout.write(`${escapedJsonLine}\n`);
        child.stdout.write('{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":50,"total_tokens":150}}\n');
        child.exitCode = 0;
        child.emit("close", 0, null);
      });
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const adapter = new CodexAdapter({ logDir: dir, env: pollutedEnv, spawnFn: fakeSpawn });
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
    assert.doesNotMatch(completed.finalOutput ?? "", /super_secret_escaped_123456/);
    assert.doesNotMatch(completed.finalOutput ?? "", /sk-abcdef1234567890/);
    assert.match(completed.finalOutput ?? "", /\[REDACTED\]/);

    const logContent = await readFile(join(dir, "task-test-1.jsonl"), "utf8");
    assert.doesNotMatch(logContent, /sk-secret1234567890abcdef/);
    assert.doesNotMatch(logContent, /super_secret_escaped_123456/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("5. Fallo de proceso devuelve run.failed con StructuredError redactado", async () => {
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
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("M-5. Procesos sintéticos REALES: timeout mata proceso hijo y nieto en Windows, cancelación idempotente y abandono temprano del stream", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-real-proc-"));
  const scriptPath = join(dir, "synthetic-codex.mjs");
  // Script Node real que lanza un proceso nieto y espera indefinidamente hasta ser terminado
  const scriptCode = `
import { spawn } from "node:child_process";
const grandChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
console.log(JSON.stringify({ type: "thread.started", model: "gpt-5-codex" }));
console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "GRANDCHILD_PID=" + grandChild.pid } }));
setInterval(() => {}, 1000);
`;
  await writeFile(scriptPath, scriptCode, "utf8");

  const realResolver = async () => ({
    state: "executable" as const,
    command: process.execPath,
    prefixArgs: [scriptPath],
    locatedAt: scriptPath,
    reason: "Proceso sintético real para prueba"
  });

  try {
    // Caso A: Timeout real termina proceso hijo y proceso nieto (árbol completo)
    const adapterTimeout = new CodexAdapter({ commandResolver: realResolver });
    let grandChildPid = 0;
    const timeoutEvents: ExecutionEvent[] = [];

    for await (const ev of adapterTimeout.execute(makeInput(dir, { runId: "real-timeout-1", timeoutMs: 350 }))) {
      timeoutEvents.push(ev);
      const match = (ev.finalOutput ?? ev.message).match(/GRANDCHILD_PID=(\d+)/);
      if (match) grandChildPid = Number(match[1]);
    }

    assert.equal(adapterTimeout.activeRunCount, 0);
    const failedEv = timeoutEvents.find(e => e.kind === "run.failed");
    assert.ok(failedEv, "Debe emitir evento run.failed tras timeout");
    assert.equal(failedEv.error?.code, "ETIMEDOUT");
    assert.ok(grandChildPid > 0, "Debe haber capturado el PID del proceso nieto");
    const grandChildExited = await waitForPidExit(grandChildPid);
    assert.equal(grandChildExited, true, "El proceso nieto debe haber sido terminado por taskkill /T /F");

    // Caso B: Cancelación idempotente sobre proceso sintético real
    const adapterCancel = new CodexAdapter({ commandResolver: realResolver });
    const cancelEvents: ExecutionEvent[] = [];
    let cancelGrandChildPid = 0;

    for await (const ev of adapterCancel.execute(makeInput(dir, { runId: "real-cancel-1", timeoutMs: 10_000 }))) {
      cancelEvents.push(ev);
      const match = (ev.finalOutput ?? ev.message).match(/GRANDCHILD_PID=(\d+)/);
      if (match) {
        cancelGrandChildPid = Number(match[1]);
        // Llamadas concurrentes e idempotentes a cancel()
        await Promise.all([
          adapterCancel.cancel("real-cancel-1", "Cancelación de prueba"),
          adapterCancel.cancel("real-cancel-1", "Segunda llamada idempotente"),
          adapterCancel.cancel("run-inexistente", "No-op seguro")
        ]);
      }
    }

    assert.equal(adapterCancel.activeRunCount, 0);
    const cancelledEv = cancelEvents.find(e => e.kind === "run.cancelled");
    assert.ok(cancelledEv, "Debe emitir run.cancelled");
    assert.equal(cancelledEv.error?.code, "ECANCELLED");
    assert.ok(cancelGrandChildPid > 0);
    assert.equal(await waitForPidExit(cancelGrandChildPid), true);

    // Caso C: El consumidor rompe el for-await tempranamente (break) -> finally limpia el proceso real
    const adapterBreak = new CodexAdapter({ commandResolver: realResolver });
    let breakGrandChildPid = 0;
    for await (const ev of adapterBreak.execute(makeInput(dir, { runId: "real-break-1", timeoutMs: 10_000 }))) {
      const match = (ev.finalOutput ?? ev.message).match(/GRANDCHILD_PID=(\d+)/);
      if (match) {
        breakGrandChildPid = Number(match[1]);
        break;
      }
    }
    assert.equal(adapterBreak.activeRunCount, 0, "No deben quedar ejecuciones activas tras break del consumidor");
    assert.ok(breakGrandChildPid > 0);
    assert.equal(await waitForPidExit(breakGrandChildPid), true, "El proceso nieto debe morir cuando el consumidor cierra el iterable");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("9, 10 y m-2. Modelo efectivo nulo, integración con runner/Store y cancelación sin condición de carrera", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-codex-runner-"));
  try {
    const fakeSpawn = (() => {
      const child = createFakeChild(8888);
      setImmediate(() => {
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
    assert.equal(canStart(t2, snap.tasks), true);

    // Prueba de condición de carrera (m-2): cancelar inmediatamente tras lanzar executeCodex (antes de que store.change resuelva)
    let raceTaskId = "";
    await store.change(s => {
      s.missions.push({
        id: "m-race-1",
        projectId: "grossie",
        objective: "Validar cancelación inmediata sin carrera en runner",
        createdAt: new Date().toISOString()
      });
      const tasks = planMission("m-race-1", "Validar cancelación inmediata sin carrera en runner");
      raceTaskId = tasks[0].id;
      s.tasks.push(...tasks);
    });

    const runPromise = executeCodex(store, raceTaskId, adapter);
    assert.equal(isRunning(raceTaskId), true, "La tarea debe quedar registrada en liveRuns inmediatamente");
    const cancelledImmediately = await cancelTask(raceTaskId, "Cancelación inmediata antes de spawn");
    assert.equal(cancelledImmediately, true);
    await runPromise;

    const raceTask = store.snapshot().tasks.find(t => t.id === raceTaskId)!;
    assert.equal(raceTask.status, "interrupted");
    assert.equal(isRunning(raceTaskId), false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("10b. Compatibilidad con endpoints HTTP existentes y validación de workspace en POST /api/projects", async () => {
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

  let stderrOutput = "";
  serverProc.stderr.on("data", chunk => { stderrOutput += chunk.toString(); });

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
      codex: { installed: string; installedBool: boolean; cliState: string | null; authenticated: boolean | null; quota: null; quotaSource: string };
      opencode: { installed: string; installedBool: boolean; cliState: string | null; authenticated: boolean | null; quota: null; quotaSource: string };
    };
    assert.equal(typeof provJson.codex.installed, "string");
    assert.equal(typeof provJson.codex.installedBool, "boolean");
    assert.equal(provJson.codex.quota, null);
    assert.equal(provJson.codex.quotaSource, "unavailable");
    assert.equal(typeof provJson.opencode.installed, "string");
    assert.equal(typeof provJson.opencode.installedBool, "boolean");
    assert.equal(provJson.opencode.quota, null);
    assert.equal(provJson.opencode.quotaSource, "unavailable");
    assert.doesNotMatch(stderrOutput, /DEP0190/, "El servidor no debe emitir [DEP0190] al consultar /api/providers");

    // POST /api/projects debe rechazar rutas de sistema o junctions a directorios sensibles
    const sshDir = join(dir, ".ssh");
    const sshJunction = join(dir, "proyecto-trampa");
    await mkdir(sshDir, { recursive: true });
    await symlink(sshDir, sshJunction, "junction");

    const badProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Proyecto Trampa", workspace: sshJunction })
    });
    assert.equal(badProjRes.status, 400);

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

test("11. Captura de thread_id y modelo efectivo desde JSONL sintético de Codex y propagación a Task y Checkpoint", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-codex-session-meta-"));
  try {
    const fakeSpawn = (() => {
      const child = createFakeChild(8889);
      setImmediate(() => {
        child.stdout.write('{"type":"thread.started","thread_id":"thread_codex_synth_12345","model":"gpt-5-codex"}\n');
        child.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"Análisis estático de requisitos completado."}}\n');
        child.stdout.write('{"type":"turn.completed","usage":{"input_tokens":120,"output_tokens":80,"total_tokens":200}}\n');
        child.exitCode = 0;
        child.emit("close", 0, null);
      });
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const adapter = new CodexAdapter({ logDir: join(dir, "logs"), spawnFn: fakeSpawn });
    const store = new Store(dir, dir);
    await store.init();

    const missionId = "mis-codex-meta-1";
    const taskId = "task-codex-meta-1";
    await store.change(s => {
      s.projects.push({ id: "p-meta", name: "Meta Test", workspace: dir, memory: "Regla memoria", createdAt: new Date().toISOString() });
      s.missions.push({ id: missionId, projectId: "p-meta", objective: "Auditar metadatos Codex", createdAt: new Date().toISOString() });
      s.tasks.push({
        id: taskId,
        missionId,
        title: "Tarea con sesión Codex",
        instructions: "Auditar código",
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
    });

    await executeCodex(store, taskId, adapter);

    const snap = store.snapshot();
    const task = snap.tasks.find(t => t.id === taskId)!;
    assert.equal(task.status, "completed");
    assert.equal(task.sessionId, "thread_codex_synth_12345", "El sessionId extraído de thread_id debe propagarse a Task");
    assert.equal(task.effectiveModel, "gpt-5-codex", "El effectiveModel extraído debe propagarse a Task");
    assert.match(task.output, /Análisis estático de requisitos completado/);

    // Verificar en checkpoint generado por Store
    const cp = await store.createCheckpointForMission(missionId, {
      baseGitSha: "sha-base-test-1234",
      headGitSha: "sha-base-test-1234",
      modifiedFiles: []
    });
    const summary = cp.taskSummaries.find(t => t.taskId === taskId)!;
    assert.equal(summary.sessionId, "thread_codex_synth_12345");
    assert.equal(summary.effectiveModel, "gpt-5-codex");
    assert.equal(summary.provenance?.effectiveModel, "gpt-5-codex");

    // Verificar persistencia en disco de state.json
    const reloaded = new Store(dir, dir);
    await reloaded.init();
    const reloadedTask = reloaded.snapshot().tasks.find(t => t.id === taskId)!;
    assert.equal(reloadedTask.sessionId, "thread_codex_synth_12345");
    assert.equal(reloadedTask.effectiveModel, "gpt-5-codex");

    // Caso negativo: sin thread_id ni model en stream, ambos se mantienen null sin fabricar valores
    const fakeSpawnEmpty = (() => {
      const child = createFakeChild(8890);
      setImmediate(() => {
        child.stdout.write('{"type":"thread.started"}\n');
        child.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"Sin modelo ni sesión."}}\n');
        child.exitCode = 0;
        child.emit("close", 0, null);
      });
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const adapterEmpty = new CodexAdapter({ spawnFn: fakeSpawnEmpty });
    const emptyTaskId = "task-codex-empty-1";
    await store.change(s => {
      s.tasks.push({
        id: emptyTaskId,
        missionId,
        title: "Tarea sin metadatos",
        instructions: "Auditar",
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
    });

    await executeCodex(store, emptyTaskId, adapterEmpty);
    const snapEmpty = store.snapshot().tasks.find(t => t.id === emptyTaskId)!;
    assert.equal(snapEmpty.sessionId, null, "Sin thread_id en stream, sessionId debe ser null");
    assert.equal(snapEmpty.effectiveModel, null, "Sin model en stream, effectiveModel debe ser null");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
