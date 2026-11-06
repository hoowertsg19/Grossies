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
import {
  canExecuteWithPermissions,
  createStructuredError,
  createUnknownQuota
} from "../contracts/validators.ts";
import { parseCodexJsonlLine, redactSecrets } from "./codex-jsonl.ts";
import {
  buildSafeCodexEnv,
  terminateProcessTree,
  validateProjectWorkspace,
  type KillerSpawnFn
} from "./process-utils.ts";

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 6_000;
const MAX_LOG_BYTES = 3_000_000;
const OUTPUT_CAP = 15_000;
const SAFE_MODEL_ID = /^[A-Za-z0-9._:-]{1,64}$/;

export interface CodexAdapterOptions {
  logDir?: string | null;
  defaultTimeoutMs?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
  killerSpawnFn?: KillerSpawnFn;
}

interface ActiveRun {
  child: ChildProcess;
  cancelledReason: string | null;
}

export class CodexAdapter implements ProviderAdapter {
  readonly id = "codex" as const;
  private readonly logDir: string | null;
  private readonly defaultTimeoutMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly spawnFn: typeof spawn;
  private readonly killerSpawnFn: KillerSpawnFn;
  private readonly activeRuns = new Map<string, ActiveRun>();

  constructor(options: CodexAdapterOptions = {}) {
    this.logDir = options.logDir ?? null;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.platform = options.platform ?? process.platform;
    this.baseEnv = options.env ?? process.env;
    this.spawnFn = options.spawnFn ?? spawn;
    this.killerSpawnFn = options.killerSpawnFn ?? this.spawnFn;
  }

  private get binaryName(): string {
    return this.platform === "win32" ? "codex.cmd" : "codex";
  }

  private runProbe(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; errorCode: string | null }> {
    return new Promise(resolveProbe => {
      let stdout = "";
      let stderr = "";
      let errorCode: string | null = null;
      const child = this.spawnFn(this.binaryName, args, {
        windowsHide: true,
        shell: this.platform === "win32",
        env: buildSafeCodexEnv(this.baseEnv),
        stdio: ["ignore", "pipe", "pipe"]
      });
      const timer = setTimeout(() => {
        void terminateProcessTree(child, this.platform, this.killerSpawnFn);
      }, PROBE_TIMEOUT_MS);
      child.stdout?.on("data", chunk => { stdout = (stdout + chunk.toString()).slice(0, 400); });
      child.stderr?.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(0, 400); });
      child.on("error", (err: NodeJS.ErrnoException) => {
        errorCode = err.code || "ERR_SPAWN";
      });
      child.on("close", code => {
        clearTimeout(timer);
        resolveProbe({ code, stdout: redactSecrets(stdout.trim()), stderr: redactSecrets(stderr.trim()), errorCode });
      });
    });
  }

  async health(): Promise<ProviderHealth> {
    const checkedAt = new Date().toISOString();
    const ver = await this.runProbe(["--version"]);
    if (ver.errorCode || ver.code !== 0) {
      const msg = ver.errorCode === "EACCES" || ver.errorCode === "EPERM"
        ? "Acceso denegado al ejecutar Codex CLI en este entorno"
        : "Codex CLI no detectada en PATH";
      return { providerId: "codex", installed: false, authenticated: null, version: null, message: msg, checkedAt };
    }
    const version = ver.stdout.slice(0, 100) || "instalado";
    const auth = await this.runProbe(["login", "status"]);
    const combined = `${auth.stdout} ${auth.stderr}`.toLowerCase();
    if (auth.code === 0 && !combined.includes("not logged in") && !combined.includes("unauthenticated")) {
      return {
        providerId: "codex", installed: true, authenticated: true, version,
        message: "CLI instalada y sesión autenticada verificada", checkedAt
      };
    }
    if (
      combined.includes("not logged in") ||
      combined.includes("unauthenticated") ||
      combined.includes("login required") ||
      (auth.code !== 0 && !combined.includes("unknown") && !combined.includes("unrecognized"))
    ) {
      return {
        providerId: "codex", installed: true, authenticated: false, version,
        message: "CLI instalada, pero sin sesión autenticada activa (ejecuta codex login)", checkedAt
      };
    }
    return {
      providerId: "codex", installed: true, authenticated: null, version,
      message: "CLI instalada; estado de autenticación no verificable por subcomando", checkedAt
    };
  }

  async capabilities(): Promise<ProviderCapabilities> {
    return {
      providerId: "codex",
      models: [],
      readOnlyByDefault: true,
      supportsSandbox: true,
      supportsStreaming: true,
      supportsCancellation: true,
      supportsWorktreeIsolation: true
    };
  }

  async quota(): Promise<QuotaSnapshot> {
    return createUnknownQuota("codex");
  }

  async cancel(runId: string, reason = "Cancelado por solicitud"): Promise<void> {
    const active = this.activeRuns.get(runId);
    if (!active) return;
    active.cancelledReason = reason;
    await terminateProcessTree(active.child, this.platform, this.killerSpawnFn);
  }

  async *execute(input: ExecutionInput, signal?: AbortSignal): AsyncIterable<ExecutionEvent> {
    const requestedModel = input.requestedModel && SAFE_MODEL_ID.test(input.requestedModel)
      ? input.requestedModel
      : null;
    const baseEvent = (
      kind: ExecutionEvent["kind"],
      message: string,
      extra: Partial<ExecutionEvent> = {}
    ): ExecutionEvent => ({
      id: randomUUID(),
      runId: input.runId,
      taskId: input.taskId,
      missionId: input.missionId,
      providerId: "codex",
      requestedModel,
      effectiveModel: extra.effectiveModel ?? null,
      modelVerified: extra.modelVerified ?? false,
      kind,
      timestamp: new Date().toISOString(),
      message: redactSecrets(message),
      ...extra
    });

    const permCheck = canExecuteWithPermissions(
      { permissions: ["read-only"] },
      input.permissions,
      "not-required"
    );
    if (!permCheck.allowed) {
      const error = createStructuredError({
        code: "EPERMISSION_DENIED", category: "permission",
        message: permCheck.reason || "Permiso denegado", retryable: false,
        providerId: "codex", runId: input.runId
      });
      yield baseEvent("run.failed", error.message, { error });
      return;
    }

    const wsCheck = await validateProjectWorkspace(input.workspace);
    if (!wsCheck.valid) {
      const error = createStructuredError({
        code: "EWORKSPACE_INVALID", category: "validation",
        message: wsCheck.reason || "Workspace inválido", retryable: false,
        providerId: "codex", runId: input.runId
      });
      yield baseEvent("run.failed", error.message, { error });
      return;
    }

    if (signal?.aborted) {
      const error = createStructuredError({
        code: "ECANCELLED", category: "cancelled",
        message: "Ejecución cancelada antes de iniciar", retryable: false,
        providerId: "codex", runId: input.runId
      });
      yield baseEvent("run.cancelled", error.message, { error });
      return;
    }

    const logFile = this.logDir ? join(this.logDir, `${input.taskId}.jsonl`) : null;
    if (this.logDir) await mkdir(this.logDir, { recursive: true });

    const args = ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--json"];
    if (requestedModel) args.push("--model", requestedModel);
    args.push("-");

    const child = this.spawnFn(this.binaryName, args, {
      cwd: wsCheck.resolvedPath,
      shell: this.platform === "win32",
      windowsHide: true,
      env: buildSafeCodexEnv(this.baseEnv),
      stdio: ["pipe", "pipe", "pipe"]
    });

    const activeState: ActiveRun = { child, cancelledReason: null };
    this.activeRuns.set(input.runId, activeState);

    let timedOut = false;
    const timeoutMs = input.timeoutMs > 0 ? input.timeoutMs : this.defaultTimeoutMs;
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateProcessTree(child, this.platform, this.killerSpawnFn);
    }, timeoutMs);

    const onAbort = () => {
      activeState.cancelledReason = "AbortSignal activado";
      void terminateProcessTree(child, this.platform, this.killerSpawnFn);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const queue: ExecutionEvent[] = [
      baseEvent("run.started", "Codex inició análisis en modo solo lectura")
    ];
    let done = false;
    let notify: (() => void) | null = null;
    const pushEvent = (ev: ExecutionEvent) => {
      queue.push(ev);
      if (notify) { const fn = notify; notify = null; fn(); }
    };

    let stdoutBuf = "";
    let stderrBuf = "";
    let finalOutput = "";
    let effectiveModel: string | null = null;
    let modelVerified = false;
    let tokensUsed: { input?: number; output?: number; total?: number } | null = null;
    let logBytes = 0;
    let spawnError: Error | null = null;

    const processLine = (rawLine: string) => {
      const safeLine = redactSecrets(rawLine);
      logBytes += Buffer.byteLength(safeLine);
      if (logFile && logBytes < MAX_LOG_BYTES) {
        void appendFile(logFile, `${safeLine}\n`).catch(() => {});
      }
      const parsed = parseCodexJsonlLine(rawLine, {
        runId: input.runId, taskId: input.taskId, missionId: input.missionId, requestedModel
      });
      if (parsed.effectiveModel && parsed.modelVerified) {
        effectiveModel = parsed.effectiveModel;
        modelVerified = true;
      }
      if (parsed.finalOutput !== undefined) finalOutput = parsed.finalOutput;
      if (parsed.tokensUsed) tokensUsed = parsed.tokensUsed;
      if (parsed.event && parsed.event.kind !== "run.started" && parsed.event.kind !== "run.completed") {
        pushEvent(parsed.event);
      }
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
    child.stderr?.on("data", chunk => {
      stderrBuf = redactSecrets((stderrBuf + chunk.toString()).slice(-3000));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(input.contextPacket || input.instructions || input.goal);
    child.on("error", err => { spawnError = err; });

    child.on("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      this.activeRuns.delete(input.runId);
      if (stdoutBuf.trim()) processLine(stdoutBuf.trim());

      if (activeState.cancelledReason || signal?.aborted) {
        const error = createStructuredError({
          code: "ECANCELLED", category: "cancelled",
          message: activeState.cancelledReason || "Ejecución cancelada",
          retryable: false, providerId: "codex", runId: input.runId
        });
        pushEvent(baseEvent("run.cancelled", error.message, { effectiveModel, modelVerified, error }));
      } else if (timedOut) {
        const error = createStructuredError({
          code: "ETIMEDOUT", category: "timeout",
          message: `Tiempo límite excedido (${timeoutMs} ms)`,
          retryable: true, providerId: "codex", runId: input.runId
        });
        pushEvent(baseEvent("run.failed", error.message, { effectiveModel, modelVerified, error }));
      } else if (spawnError || code !== 0) {
        const rawErr = redactSecrets(spawnError?.message || stderrBuf || `Proceso finalizó con código ${code ?? "desconocido"}`).slice(-1000);
        const isAuthErr = /not logged in|unauthenticated|unauthorized|401|login/i.test(rawErr);
        const error = createStructuredError({
          code: isAuthErr ? "ECODEX_AUTH" : "ECODEX_EXIT",
          category: isAuthErr ? "auth" : "process",
          message: rawErr,
          retryable: !isAuthErr,
          providerId: "codex",
          runId: input.runId
        });
        pushEvent(baseEvent("run.failed", rawErr, { effectiveModel, modelVerified, error }));
      } else {
        pushEvent(baseEvent("run.completed", "Análisis Codex completado", {
          effectiveModel,
          modelVerified,
          finalOutput: finalOutput.slice(0, OUTPUT_CAP),
          tokensUsed
        }));
      }
      done = true;
      if (notify) { const fn = notify; notify = null; fn(); }
    });

    try {
      while (!done || queue.length > 0) {
        if (queue.length === 0) {
          await new Promise<void>(resolveWait => { notify = resolveWait; });
        }
        while (queue.length > 0) {
          yield queue.shift()!;
        }
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (this.activeRuns.has(input.runId)) {
        this.activeRuns.delete(input.runId);
        await terminateProcessTree(child, this.platform, this.killerSpawnFn);
      }
    }
  }
}
