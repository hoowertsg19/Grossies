import { spawn, type ChildProcess } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  ExecutionEvent,
  ExecutionInput,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderHealth,
  QuotaSnapshot
} from "../contracts/provider.ts";
import { canExecuteWithPermissions, createStructuredError, createUnknownQuota } from "../contracts/validators.ts";
import { parseCodexJsonlLine } from "./codex-jsonl.ts";
import { redactDeep, redactSecrets } from "./redaction.ts";
import { resolveCodexCommand, type ResolvedCommand } from "./command-resolver.ts";
import { buildSafeCodexEnv, terminateProcessTree, validateProjectWorkspace, type KillerSpawnFn } from "./process-utils.ts";

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 6_000;
const MAX_LOG_BYTES = 3_000_000;
const OUTPUT_CAP = 15_000;
/** Debe empezar por alfanumérico: impide que el modelo se interprete como opción CLI (`--flag`). */
export const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ACCESS_DENIED = /acceso denegado|access is denied|permission denied|operation not permitted/i;
const NOT_LOGGED_IN = /not logged in|no credentials|unauthenticated|login required|please (run )?codex login/i;

export interface CodexAdapterOptions {
  logDir?: string | null;
  defaultTimeoutMs?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
  killerSpawnFn?: KillerSpawnFn;
  /** Resolución del comando; inyectable para pruebas con procesos sintéticos reales. */
  commandResolver?: () => Promise<ResolvedCommand>;
  /** Opt-in explícito para transmitir CODEX_API_KEY / OPENAI_API_KEY al proceso hijo. */
  allowCodexCredentialEnv?: boolean;
}

interface ActiveRun {
  child: ChildProcess;
  cancelledReason: string | null;
  terminating: Promise<void> | null;
}

interface ProbeResult { code: number | null; stdout: string; stderr: string; errorCode: string | null }

export class CodexAdapter implements ProviderAdapter {
  readonly id = "codex" as const;
  private readonly logDir: string | null;
  private readonly defaultTimeoutMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly spawnFn: typeof spawn;
  private readonly killerSpawnFn: KillerSpawnFn;
  private readonly resolver: () => Promise<ResolvedCommand>;
  private readonly allowCredentialEnv: boolean;
  private readonly activeRuns = new Map<string, ActiveRun>();

  constructor(options: CodexAdapterOptions = {}) {
    this.logDir = options.logDir ?? null;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.platform = options.platform ?? process.platform;
    this.baseEnv = options.env ?? process.env;
    this.spawnFn = options.spawnFn ?? spawn;
    this.killerSpawnFn = options.killerSpawnFn ?? spawn;
    this.allowCredentialEnv = options.allowCodexCredentialEnv === true;
    this.resolver = options.commandResolver
      ?? (options.spawnFn
        ? async () => ({ state: "executable", command: "codex", prefixArgs: [], locatedAt: "codex", reason: "spawnFn inyectada" })
        : () => resolveCodexCommand(this.baseEnv, this.platform));
  }

  /** Número de ejecuciones vivas (diagnóstico y pruebas de limpieza). */
  get activeRunCount(): number { return this.activeRuns.size; }

  private childEnv(): NodeJS.ProcessEnv {
    return buildSafeCodexEnv(this.baseEnv, { allowCodexCredentialEnv: this.allowCredentialEnv });
  }

  private spawnResolved(resolved: ResolvedCommand, args: string[], cwd?: string, stdinMode: "pipe" | "ignore" = "pipe"): ChildProcess {
    return this.spawnFn(resolved.command as string, [...resolved.prefixArgs, ...args], {
      ...(cwd ? { cwd } : {}),
      shell: false,
      windowsHide: true,
      detached: this.platform !== "win32",
      env: this.childEnv(),
      stdio: [stdinMode, "pipe", "pipe"]
    });
  }

  private runProbe(resolved: ResolvedCommand, args: string[]): Promise<ProbeResult> {
    return new Promise(done => {
      let stdout = "";
      let stderr = "";
      let errorCode: string | null = null;
      let settled = false;
      const finish = (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        done({ code, stdout: stdout.trim(), stderr: stderr.trim(), errorCode });
      };
      const child = this.spawnResolved(resolved, args, undefined, "ignore");
      const timer = setTimeout(() => { void terminateProcessTree(child, this.platform, this.killerSpawnFn); }, PROBE_TIMEOUT_MS);
      child.stdout?.on("data", c => { stdout = (stdout + c.toString()).slice(0, 2000); });
      child.stderr?.on("data", c => { stderr = (stderr + c.toString()).slice(0, 2000); });
      child.on("error", (err: NodeJS.ErrnoException) => { errorCode = err.code || "ERR_SPAWN"; if (child.pid === undefined) finish(null); });
      child.on("close", code => finish(code));
    });
  }

  async health(): Promise<ProviderHealth> {
    const checkedAt = new Date().toISOString();
    const base = { providerId: "codex" as const, checkedAt };
    const resolved = await this.resolver();
    if (resolved.state === "missing") {
      return { ...base, installed: false, authenticated: null, version: null, cliState: "missing", message: resolved.reason };
    }
    if (resolved.state !== "executable" || !resolved.command) {
      return { ...base, installed: true, authenticated: null, version: null, cliState: resolved.state, message: resolved.reason };
    }
    const ver = await this.runProbe(resolved, ["--version"]);
    if ((ver.errorCode && ["EACCES", "EPERM"].includes(ver.errorCode)) || ACCESS_DENIED.test(ver.stderr)) {
      return { ...base, installed: true, authenticated: null, version: null, cliState: "blocked", message: "Codex localizada, pero el entorno deniega su ejecución (acceso denegado)" };
    }
    if (ver.errorCode === "ENOENT") {
      return { ...base, installed: false, authenticated: null, version: null, cliState: "missing", message: "El comando resuelto desapareció antes de ejecutarse" };
    }
    if (ver.code !== 0) {
      return { ...base, installed: true, authenticated: null, version: null, cliState: "unsupported", message: `Codex localizada, pero --version terminó con código ${ver.code ?? "desconocido"}` };
    }
    const version = redactSecrets(ver.stdout.split(/\r?\n/)[0] ?? "").slice(0, 100) || null;
    // La salida de `login status` puede incluir fragmentos de credenciales: nunca se expone, solo se clasifica.
    const auth = await this.runProbe(resolved, ["login", "status"]);
    const text = `${auth.stdout}\n${auth.stderr}`;
    if (NOT_LOGGED_IN.test(text)) {
      return { ...base, installed: true, authenticated: false, version, cliState: "executable", message: "CLI ejecutable, sin sesión autenticada (ejecuta `codex login` en tu terminal)" };
    }
    if (auth.code === 0 && /logged in/i.test(text)) {
      return { ...base, installed: true, authenticated: true, version, cliState: "executable", message: "CLI ejecutable y sesión autenticada" };
    }
    return { ...base, installed: true, authenticated: null, version, cliState: "executable", message: "CLI ejecutable; el estado de autenticación no pudo verificarse" };
  }

  async capabilities(): Promise<ProviderCapabilities> {
    return { providerId: "codex", models: [], readOnlyByDefault: true, supportsSandbox: true, supportsStreaming: true, supportsCancellation: true, supportsWorktreeIsolation: true };
  }

  async quota(): Promise<QuotaSnapshot> {
    return createUnknownQuota("codex");
  }

  private requestTermination(state: ActiveRun, reason: string | null): Promise<void> {
    if (reason && !state.cancelledReason) state.cancelledReason = reason;
    if (!state.terminating) state.terminating = terminateProcessTree(state.child, this.platform, this.killerSpawnFn);
    return state.terminating;
  }

  /** Idempotente: llamadas repetidas reutilizan la misma terminación; sin ejecución activa es no-op. */
  async cancel(runId: string, reason = "Cancelado por solicitud"): Promise<void> {
    const active = this.activeRuns.get(runId);
    if (active) await this.requestTermination(active, reason);
  }

  async *execute(input: ExecutionInput, signal?: AbortSignal): AsyncIterable<ExecutionEvent> {
    const requestedModel = input.requestedModel && SAFE_MODEL_ID.test(input.requestedModel) ? input.requestedModel : null;
    let sessionId: string | null = null;
    const make = (kind: ExecutionEvent["kind"], message: string, extra: Partial<ExecutionEvent> = {}): ExecutionEvent => redactDeep({
      id: randomUUID(), runId: input.runId, taskId: input.taskId, missionId: input.missionId, providerId: "codex",
      requestedModel, effectiveModel: null, modelVerified: false, sessionId: extra.sessionId ?? sessionId ?? null, kind, timestamp: new Date().toISOString(), message, ...extra
    });
    const fail = (code: string, category: Parameters<typeof createStructuredError>[0]["category"], message: string, kind: ExecutionEvent["kind"] = "run.failed") =>
      make(kind, message, { error: createStructuredError({ code, category, message, retryable: false, providerId: "codex", runId: input.runId }) });

    if (input.requestedModel && !requestedModel) { yield fail("EINVALID_MODEL", "validation", "Identificador de modelo inválido"); return; }
    const perm = canExecuteWithPermissions({ permissions: ["read-only"] }, input.permissions, "not-required");
    if (!perm.allowed) { yield fail("EPERMISSION_DENIED", "permission", perm.reason || "Permiso denegado"); return; }
    if (this.activeRuns.has(input.runId)) { yield fail("EDUPLICATE_RUN", "validation", "Ya existe una ejecución activa con ese runId"); return; }
    const ws = await validateProjectWorkspace(input.workspace);
    if (!ws.valid) { yield fail("EWORKSPACE_INVALID", "validation", ws.reason || "Workspace inválido"); return; }
    if (signal?.aborted) { yield fail("ECANCELLED", "cancelled", "Ejecución cancelada antes de iniciar", "run.cancelled"); return; }
    const resolved = await this.resolver();
    if (resolved.state !== "executable" || !resolved.command) { yield fail("ECODEX_UNAVAILABLE", "provider-unavailable", resolved.reason); return; }

    const logFile = this.logDir ? join(this.logDir, `${input.taskId}.jsonl`) : null;
    if (this.logDir) await mkdir(this.logDir, { recursive: true });
    const args = ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--json"];
    if (requestedModel) args.push("--model", requestedModel);
    args.push("-");

    const child = this.spawnResolved(resolved, args, ws.resolvedPath);
    const state: ActiveRun = { child, cancelledReason: null, terminating: null };
    this.activeRuns.set(input.runId, state);

    let timedOut = false;
    const timeoutMs = input.timeoutMs > 0 ? input.timeoutMs : this.defaultTimeoutMs;
    const timer = setTimeout(() => { timedOut = true; void this.requestTermination(state, null); }, timeoutMs);
    const onAbort = () => { void this.requestTermination(state, "AbortSignal activado"); };
    signal?.addEventListener("abort", onAbort, { once: true });

    const queue: ExecutionEvent[] = [make("run.started", "Codex inició análisis en modo solo lectura")];
    let done = false;
    let notify: (() => void) | null = null;
    const wake = () => { if (notify) { const fn = notify; notify = null; fn(); } };
    const push = (ev: ExecutionEvent) => { queue.push(redactDeep(ev)); wake(); };

    let stdoutBuf = "";
    let stderrBuf = "";
    let finalOutput = "";
    let effectiveModel: string | null = null;
    let modelVerified = false;
    let tokensUsed: ExecutionEvent["tokensUsed"] = null;
    let logBytes = 0;
    let spawnError: Error | null = null;
    let finished = false;

    const processLine = (rawLine: string) => {
      const safeLine = redactSecrets(rawLine);
      logBytes += Buffer.byteLength(safeLine);
      if (logFile && logBytes < MAX_LOG_BYTES) void appendFile(logFile, `${safeLine}\n`).catch(() => {});
      const parsed = parseCodexJsonlLine(rawLine, { runId: input.runId, taskId: input.taskId, missionId: input.missionId, requestedModel });
      if (parsed.sessionId) {
        sessionId = parsed.sessionId;
      }
      if (parsed.effectiveModel && parsed.modelVerified && SAFE_MODEL_ID.test(parsed.effectiveModel)) {
        effectiveModel = parsed.effectiveModel;
        modelVerified = true;
      }
      if (parsed.finalOutput !== undefined) finalOutput = redactSecrets(parsed.finalOutput);
      if (parsed.tokensUsed) tokensUsed = parsed.tokensUsed;
      if (parsed.event) {
        if (parsed.event.kind === "run.started") {
          push({ ...parsed.event, kind: "run.progress", sessionId: parsed.event.sessionId ?? sessionId });
        } else if (parsed.event.kind !== "run.completed") {
          push({ ...parsed.event, sessionId: parsed.event.sessionId ?? sessionId });
        }
      }
    };

    const finalize = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      this.activeRuns.delete(input.runId);
      if (stdoutBuf.trim()) processLine(stdoutBuf.trim());
      const modelInfo = { effectiveModel, modelVerified };
      // Regla de carrera: si el proceso terminó con éxito antes de que la terminación surtiera efecto, prevalece el éxito real.
      if (code === 0 && !spawnError) {
        push(make("run.completed", "Análisis Codex completado", { ...modelInfo, sessionId, finalOutput: finalOutput.slice(0, OUTPUT_CAP), tokensUsed }));
      } else if (state.cancelledReason || signal?.aborted) {
        const msg = state.cancelledReason || "Ejecución cancelada";
        push(make("run.cancelled", msg, { ...modelInfo, sessionId, error: createStructuredError({ code: "ECANCELLED", category: "cancelled", message: msg, retryable: false, providerId: "codex", runId: input.runId }) }));
      } else if (timedOut) {
        const msg = `Tiempo límite excedido (${timeoutMs} ms)`;
        push(make("run.failed", msg, { ...modelInfo, sessionId, error: createStructuredError({ code: "ETIMEDOUT", category: "timeout", message: msg, retryable: true, providerId: "codex", runId: input.runId }) }));
      } else {
        const raw = redactSecrets(spawnError?.message || stderrBuf || `Proceso finalizó con código ${code ?? "desconocido"}`).slice(-1000);
        const isAuth = NOT_LOGGED_IN.test(raw) || /unauthorized|\b401\b/i.test(raw);
        push(make("run.failed", raw, { ...modelInfo, sessionId, error: createStructuredError({ code: isAuth ? "ECODEX_AUTH" : "ECODEX_EXIT", category: isAuth ? "auth" : "process", message: raw, retryable: !isAuth, providerId: "codex", runId: input.runId }) }));
      }
      done = true;
      wake();
    };

    child.stdout?.on("data", chunk => {
      stdoutBuf += chunk.toString();
      let idx: number;
      while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        processLine(line);
      }
    });
    child.stderr?.on("data", chunk => { stderrBuf = (stderrBuf + chunk.toString()).slice(-3000); });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input.contextPacket || input.instructions || input.goal);
    child.on("error", err => { spawnError = err; if (child.pid === undefined) finalize(null); });
    child.on("close", code => finalize(code));

    try {
      while (!done || queue.length > 0) {
        if (queue.length === 0) await new Promise<void>(r => { notify = r; });
        while (queue.length > 0) yield queue.shift()!;
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (this.activeRuns.get(input.runId) === state) {
        // El consumidor abandonó el iterable: no se deja el proceso vivo.
        this.activeRuns.delete(input.runId);
        await this.requestTermination(state, "Consumidor del stream cerrado");
      }
    }
  }
}
