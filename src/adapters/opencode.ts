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
import {
  classifyOpenCodeErrorMessage,
  parseOpenCodeJsonlLine,
  SAFE_OPENCODE_MODEL_ID,
  type OpenCodePolicyViolation
} from "./opencode-jsonl.ts";
import { redactDeep, redactSecrets } from "./redaction.ts";
import { resolveOpenCodeCommand, type ResolvedCommand } from "./command-resolver.ts";
import {
  buildSafeOpenCodeEnv,
  terminateProcessTree,
  validateProjectWorkspace,
  verifyEffectiveOpenCodeEnv,
  type KillerSpawnFn
} from "./process-utils.ts";

export { SAFE_OPENCODE_MODEL_ID } from "./opencode-jsonl.ts";

/** Modelo gratuito por defecto en OpenCode Console para ejecuciones de solo lectura en Grossie. */
export const OPENCODE_FREE_TARGET_MODEL = "opencode/glm-5.3-flash-free" as const;

/** Modelo gratuito alternativo en OpenCode Console (sin fallback automático; requiere selección explícita). */
export const OPENCODE_FREE_ALTERNATIVE_MODEL = "opencode/deepseek-v4.1-flash-free" as const;

/** Flags de CLI utilizados por `OpenCodeAdapter.execute` en `opencode run`, verificables por contrato. */
export const OPENCODE_RUN_STATIC_FLAGS = ["--standalone", "--format", "--agent", "--model"] as const;

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_PROBE_TIMEOUT_MS = 12_000;
const DEFAULT_HEALTH_CACHE_TTL_MS = 15_000;
const MAX_LOG_BYTES = 3_000_000;
const OUTPUT_CAP = 15_000;
const PROMPT_CAP = 8_000;
const ACCESS_DENIED = /acceso denegado|access is denied|permission denied|operation not permitted/i;
const NOT_LOGGED_IN = /not logged in|no credentials|0 credentials|unauthenticated|login required|sin credenciales|please (run )?opencode auth/i;
/** Solo se declara compatibilidad con la serie OpenCode 2.x validada por los contratos V2. */
const COMPATIBLE_SEMVER = /(?:^|\b)v?2\.\d+\.\d+/i;

export interface OpenCodeAdapterOptions {
  logDir?: string | null;
  defaultTimeoutMs?: number;
  probeTimeoutMs?: number;
  /** Tiempo de vida en ms del caché de `health()` (por defecto 15_000 ms; 0 deshabilita caché TTL pero mantiene deduplicación en vuelo). */
  healthCacheTtlMs?: number;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawnFn?: typeof spawn;
  killerSpawnFn?: KillerSpawnFn;
  /** Resolución del comando; inyectable para pruebas con procesos sintéticos reales. */
  commandResolver?: () => Promise<ResolvedCommand>;
  /** Opt-in explícito para transmitir OPENCODE_API_KEY al proceso hijo. */
  allowOpenCodeCredentialEnv?: boolean;
  /** Modelo por defecto de OpenCode (por defecto 'opencode/glm-5.3-flash-free'). */
  defaultModel?: string | null;
}

interface ActiveRun {
  child: ChildProcess;
  cancelledReason: string | null;
  terminating: Promise<void> | null;
}

interface ProbeResult {
  code: number | null;
  stdout: string;
  stderr: string;
  errorCode: string | null;
}

function parseAuthListJson(stdout: string): { validJson: boolean; authenticated: boolean; providers: string[] } {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) {
    return { validJson: false, authenticated: false, providers: [] };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const items = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).providers)
        ? ((parsed as Record<string, unknown>).providers as unknown[])
        : null;
    if (!items) return { validJson: false, authenticated: false, providers: [] };

    const providers: string[] = [];
    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const conns = Array.isArray(item.connections) ? item.connections : [];
      const hasConn = conns.length > 0 || item.authenticated === true || item.type === "credential";
      if (hasConn) {
        const label = typeof item.name === "string" && item.name.trim()
          ? item.name.trim()
          : typeof item.id === "string" && item.id.trim()
            ? item.id.trim()
            : "provider";
        providers.push(redactSecrets(label).slice(0, 40));
      }
    }
    return { validJson: true, authenticated: providers.length > 0, providers };
  } catch {
    return { validJson: false, authenticated: false, providers: [] };
  }
}

function buildReadOnlyPrompt(input: ExecutionInput): string {
  const sections = [
    `[GROSSIE READ-ONLY MISSION — taskId=${input.taskId} runId=${input.runId}]`,
    "REGLA ESTRICTA: Ejecución exclusivamente de SOLO LECTURA. No modifiques archivos, no ejecutes comandos de shell ni solicites permisos.",
    `Objetivo: ${input.goal}`,
    input.instructions ? `Instrucciones: ${input.instructions}` : "",
    input.contextPacket ? `Contexto:\n${input.contextPacket}` : ""
  ].filter(Boolean);
  return sections.join("\n\n").slice(0, PROMPT_CAP);
}

export class OpenCodeAdapter implements ProviderAdapter {
  readonly id = "opencode" as const;
  private readonly logDir: string | null;
  private readonly defaultTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly healthCacheTtlMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly spawnFn: typeof spawn;
  private readonly killerSpawnFn: KillerSpawnFn;
  private readonly resolver: () => Promise<ResolvedCommand>;
  private readonly allowCredentialEnv: boolean;
  private readonly defaultModel: string | null;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private cachedHealth: { value: ProviderHealth; expiresAt: number } | null = null;
  private inFlightHealth: Promise<ProviderHealth> | null = null;

  constructor(options: OpenCodeAdapterOptions = {}) {
    this.logDir = options.logDir ?? null;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.healthCacheTtlMs = options.healthCacheTtlMs ?? DEFAULT_HEALTH_CACHE_TTL_MS;
    this.platform = options.platform ?? process.platform;
    this.baseEnv = options.env ?? process.env;
    this.spawnFn = options.spawnFn ?? spawn;
    this.killerSpawnFn = options.killerSpawnFn ?? spawn;
    this.allowCredentialEnv = options.allowOpenCodeCredentialEnv === true;
    this.defaultModel = options.defaultModel !== undefined ? options.defaultModel : OPENCODE_FREE_TARGET_MODEL;
    this.resolver = options.commandResolver
      ?? (options.spawnFn
        ? async () => ({ state: "executable", command: "opencode", prefixArgs: [], locatedAt: "opencode", reason: "spawnFn inyectada" })
        : () => resolveOpenCodeCommand(this.baseEnv, this.platform));
  }

  /** Número de ejecuciones vivas (diagnóstico y pruebas de limpieza). */
  get activeRunCount(): number {
    return this.activeRuns.size;
  }

  /** Invalida el resultado cacheado de `health()` ante cambios de sesión o errores de autenticación. */
  invalidateHealthCache(): void {
    this.cachedHealth = null;
  }

  private childEnv(): NodeJS.ProcessEnv {
    return buildSafeOpenCodeEnv(this.baseEnv, { allowOpenCodeCredentialEnv: this.allowCredentialEnv });
  }

  private spawnResolved(
    resolved: ResolvedCommand,
    args: string[],
    cwd?: string,
    stdinMode: "pipe" | "ignore" = "pipe",
    explicitEnv?: NodeJS.ProcessEnv
  ): ChildProcess {
    return this.spawnFn(resolved.command as string, [...resolved.prefixArgs, ...args], {
      ...(cwd ? { cwd } : {}),
      shell: false,
      windowsHide: true,
      detached: this.platform !== "win32",
      env: explicitEnv ?? this.childEnv(),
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
      const timer = setTimeout(() => {
        void terminateProcessTree(child, this.platform, this.killerSpawnFn);
      }, this.probeTimeoutMs);
      child.stdout?.on("data", c => { stdout = (stdout + c.toString()).slice(0, 4000); });
      child.stderr?.on("data", c => { stderr = (stderr + c.toString()).slice(0, 2000); });
      child.on("error", (err: NodeJS.ErrnoException) => {
        errorCode = err.code || "ERR_SPAWN";
        if (child.pid === undefined) finish(null);
      });
      child.on("close", code => finish(code));
    });
  }

  /**
   * Consulta el estado del CLI y su autenticación con deduplicación de consultas en vuelo
   * y caché de vida corta (`healthCacheTtlMs`) para evitar ráfagas de procesos concurrentes.
   */
  async health(): Promise<ProviderHealth> {
    const now = Date.now();
    if (this.cachedHealth && now < this.cachedHealth.expiresAt) {
      return { ...this.cachedHealth.value };
    }
    if (this.inFlightHealth) {
      const shared = await this.inFlightHealth;
      return { ...shared };
    }
    const probePromise = this.computeHealth();
    this.inFlightHealth = probePromise;
    try {
      const result = await probePromise;
      if (this.healthCacheTtlMs > 0) {
        this.cachedHealth = { value: result, expiresAt: Date.now() + this.healthCacheTtlMs };
      }
      return { ...result };
    } finally {
      if (this.inFlightHealth === probePromise) {
        this.inFlightHealth = null;
      }
    }
  }

  private async computeHealth(): Promise<ProviderHealth> {
    const checkedAt = new Date().toISOString();
    const base = { providerId: "opencode" as const, checkedAt };
    const resolved = await this.resolver();
    if (resolved.state === "missing") {
      return { ...base, installed: false, authenticated: null, version: null, cliState: "missing", message: resolved.reason };
    }
    if (resolved.state !== "executable" || !resolved.command) {
      return { ...base, installed: true, authenticated: null, version: null, cliState: resolved.state, message: resolved.reason };
    }

    const ver = await this.runProbe(resolved, ["--version"]);
    if ((ver.errorCode && ["EACCES", "EPERM"].includes(ver.errorCode)) || ACCESS_DENIED.test(ver.stderr)) {
      return { ...base, installed: true, authenticated: null, version: null, cliState: "blocked", message: "OpenCode localizada, pero el entorno deniega su ejecución (acceso denegado)" };
    }
    if (ver.errorCode === "ENOENT") {
      return { ...base, installed: false, authenticated: null, version: null, cliState: "missing", message: "El comando de OpenCode desapareció antes de ejecutarse" };
    }
    if (ver.code !== 0) {
      return { ...base, installed: true, authenticated: null, version: null, cliState: "unsupported", message: `OpenCode localizada, pero --version terminó con código ${ver.code ?? "desconocido"}` };
    }

    const version = redactSecrets(ver.stdout.split(/\r?\n/)[0] ?? "").slice(0, 100) || null;
    if (!version || !COMPATIBLE_SEMVER.test(version)) {
      return {
        ...base,
        installed: true,
        authenticated: null,
        version,
        cliState: "unsupported",
        message: `Versión de OpenCode incompatible o no soportada: ${version ?? "desconocida"} (se requiere OpenCode 2.x)`
      };
    }

    // Consultamos `auth list --standalone --format json`: solo metadatos de proveedores, sin exportar secretos.
    const auth = await this.runProbe(resolved, ["auth", "list", "--standalone", "--format", "json"]);
    if ((auth.errorCode && ["EACCES", "EPERM"].includes(auth.errorCode)) || ACCESS_DENIED.test(auth.stderr)) {
      return { ...base, installed: true, authenticated: null, version, cliState: "blocked", message: "OpenCode localizada, pero el acceso a credenciales fue denegado" };
    }

    const parsedJson = parseAuthListJson(auth.stdout);
    if (parsedJson.validJson && auth.code === 0) {
      if (parsedJson.authenticated) {
        return {
          ...base,
          installed: true,
          authenticated: true,
          version,
          cliState: "executable",
          message: `OpenCode ejecutable y autenticado (${parsedJson.providers.join(", ")})`
        };
      }
      return {
        ...base,
        installed: true,
        authenticated: false,
        version,
        cliState: "executable",
        message: "OpenCode ejecutable, sin credenciales activas (ejecuta `opencode auth login`)"
      };
    }

    const text = `${auth.stdout}\n${auth.stderr}`;
    if (NOT_LOGGED_IN.test(text)) {
      return {
        ...base,
        installed: true,
        authenticated: false,
        version,
        cliState: "executable",
        message: "OpenCode ejecutable, sin sesión autenticada (ejecuta `opencode auth login`)"
      };
    }
    if (auth.code === 0 && /logged in|authenticated|oauth|api key|credential/i.test(text)) {
      return {
        ...base,
        installed: true,
        authenticated: true,
        version,
        cliState: "executable",
        message: "OpenCode ejecutable y sesión autenticada"
      };
    }
    return {
      ...base,
      installed: true,
      authenticated: null,
      version,
      cliState: "executable",
      message: "OpenCode ejecutable; el estado de autenticación no pudo verificarse"
    };
  }

  async capabilities(): Promise<ProviderCapabilities> {
    return {
      providerId: "opencode",
      models: [],
      readOnlyByDefault: true,
      supportsSandbox: true,
      supportsStreaming: true,
      supportsCancellation: true,
      supportsWorktreeIsolation: true
    };
  }

  async quota(): Promise<QuotaSnapshot> {
    return createUnknownQuota("opencode");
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
    const selectedModel = input.requestedModel ?? this.defaultModel;
    const isValidModel = typeof selectedModel === "string" && SAFE_OPENCODE_MODEL_ID.test(selectedModel);
    const requestedModel = isValidModel ? selectedModel : null;
    let sessionId: string | null = null;
    const make = (kind: ExecutionEvent["kind"], message: string, extra: Partial<ExecutionEvent> = {}): ExecutionEvent =>
      redactDeep({
        id: randomUUID(),
        runId: input.runId,
        taskId: input.taskId,
        missionId: input.missionId,
        providerId: "opencode",
        requestedModel,
        effectiveModel: null,
        modelVerified: false,
        sessionId: extra.sessionId ?? sessionId ?? null,
        kind,
        timestamp: new Date().toISOString(),
        message,
        ...extra
      });
    const fail = (
      code: string,
      category: Parameters<typeof createStructuredError>[0]["category"],
      message: string,
      kind: ExecutionEvent["kind"] = "run.failed",
      retryable = false
    ) =>
      make(kind, message, {
        error: createStructuredError({ code, category, message, retryable, providerId: "opencode", runId: input.runId })
      });

    if (!selectedModel || !isValidModel) {
      yield fail(
        "EINVALID_MODEL",
        "validation",
        "Identificador de modelo inválido para OpenCode: debe usar el formato 'provider/model'"
      );
      return;
    }
    const perm = canExecuteWithPermissions({ permissions: ["read-only"] }, input.permissions, "not-required");
    if (!perm.allowed) {
      yield fail("EPERMISSION_DENIED", "permission", perm.reason || "Permiso denegado: OpenCode solo opera en modo lectura");
      return;
    }
    const safeChildEnv = this.childEnv();
    const envCheck = verifyEffectiveOpenCodeEnv(safeChildEnv);
    if (!envCheck.valid) {
      yield fail("EPERMISSION_DENIED", "permission", envCheck.reason || "La política efectiva V2 de solo lectura no pudo verificarse");
      return;
    }
    if (this.activeRuns.has(input.runId)) {
      yield fail("EDUPLICATE_RUN", "validation", "Ya existe una ejecución activa con ese runId");
      return;
    }
    const ws = await validateProjectWorkspace(input.workspace);
    if (!ws.valid) {
      yield fail("EWORKSPACE_INVALID", "validation", ws.reason || "Workspace inválido");
      return;
    }
    if (signal?.aborted) {
      yield fail("ECANCELLED", "cancelled", "Ejecución cancelada antes de iniciar", "run.cancelled");
      return;
    }
    const resolved = await this.resolver();
    if (resolved.state !== "executable" || !resolved.command) {
      this.invalidateHealthCache();
      yield fail("EOPENCODE_UNAVAILABLE", "provider-unavailable", resolved.reason);
      return;
    }

    const logFile = this.logDir ? join(this.logDir, `${input.taskId}.jsonl`) : null;
    if (this.logDir) await mkdir(this.logDir, { recursive: true });

    // Nunca se incluye `--auto` ni `--dir` (OpenCode V2 usa `cwd` del proceso).
    // Se fuerzan `--agent build` y `--model` explícito bajo política V2 read-only, evitando cualquier fallback silencioso.
    const args: string[] = ["run", "--standalone", "--format", "json", "--agent", "build", "--model", requestedModel!];
    args.push(buildReadOnlyPrompt(input));

    const child = this.spawnResolved(resolved, args, ws.resolvedPath, "pipe", safeChildEnv);
    const state: ActiveRun = { child, cancelledReason: null, terminating: null };
    this.activeRuns.set(input.runId, state);

    let timedOut = false;
    const timeoutMs = input.timeoutMs > 0 ? input.timeoutMs : this.defaultTimeoutMs;
    const timer = setTimeout(() => {
      timedOut = true;
      void this.requestTermination(state, null);
    }, timeoutMs);
    const onAbort = () => {
      void this.requestTermination(state, "AbortSignal activado");
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const queue: ExecutionEvent[] = [make("run.started", "OpenCode inició análisis en modo solo lectura")];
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
    let policyViolation: OpenCodePolicyViolation | null = null;
    let streamFailedEvent: ExecutionEvent | null = null;
    let finished = false;

    const processLine = (rawLine: string) => {
      const safeLine = redactSecrets(rawLine);
      logBytes += Buffer.byteLength(safeLine);
      if (logFile && logBytes < MAX_LOG_BYTES) void appendFile(logFile, `${safeLine}\n`).catch(() => {});

      const parsed = parseOpenCodeJsonlLine(rawLine, {
        runId: input.runId,
        taskId: input.taskId,
        missionId: input.missionId,
        requestedModel,
        workspace: ws.resolvedPath
      });
      if (parsed.sessionId) {
        sessionId = parsed.sessionId;
      }
      if (parsed.effectiveModel && parsed.modelVerified && SAFE_OPENCODE_MODEL_ID.test(parsed.effectiveModel)) {
        effectiveModel = parsed.effectiveModel;
        modelVerified = true;
      }
      if (parsed.policyViolation && !policyViolation) {
        policyViolation = parsed.policyViolation;
        void this.requestTermination(state, null);
        return;
      }
      if (parsed.finalOutput !== undefined) {
        finalOutput = redactSecrets(parsed.finalOutput);
      } else if (parsed.event?.outputDelta) {
        finalOutput += redactSecrets(parsed.event.outputDelta);
      }
      if (parsed.tokensUsed) tokensUsed = parsed.tokensUsed;
      if (parsed.event) {
        if (parsed.event.kind === "run.failed") {
          if (parsed.event.error?.category === "auth") {
            this.invalidateHealthCache();
          }
          streamFailedEvent = parsed.event;
          push({ ...parsed.event, sessionId: parsed.event.sessionId ?? sessionId });
        } else if (parsed.event.kind === "run.started") {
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

      if (policyViolation) {
        push(make("run.failed", policyViolation.reason, {
          ...modelInfo,
          sessionId,
          error: createStructuredError({
            code: policyViolation.code,
            category: "permission",
            message: policyViolation.reason,
            retryable: false,
            providerId: "opencode",
            runId: input.runId,
            details: { forbiddenTool: policyViolation.toolName }
          })
        }));
      } else if (streamFailedEvent) {
        // El evento `run.failed` ya fue emitido desde el stream JSONL; no duplicar ni sobrescribir con completed.
      } else if (code === 0 && !spawnError) {
        push(make("run.completed", "Análisis OpenCode completado", {
          ...modelInfo,
          sessionId,
          finalOutput: finalOutput.slice(0, OUTPUT_CAP),
          tokensUsed
        }));
      } else if (state.cancelledReason || signal?.aborted) {
        const msg = state.cancelledReason || "Ejecución cancelada";
        push(make("run.cancelled", msg, {
          ...modelInfo,
          sessionId,
          error: createStructuredError({
            code: "ECANCELLED",
            category: "cancelled",
            message: msg,
            retryable: false,
            providerId: "opencode",
            runId: input.runId
          })
        }));
      } else if (timedOut) {
        const msg = `Tiempo límite excedido (${timeoutMs} ms)`;
        push(make("run.failed", msg, {
          ...modelInfo,
          sessionId,
          error: createStructuredError({
            code: "ETIMEDOUT",
            category: "timeout",
            message: msg,
            retryable: true,
            providerId: "opencode",
            runId: input.runId
          })
        }));
      } else {
        const raw = redactSecrets(spawnError?.message || stderrBuf || `Proceso de OpenCode finalizó con código ${code ?? "desconocido"}`).slice(-1000);
        const classified = classifyOpenCodeErrorMessage(raw);
        if (classified.category === "auth") {
          this.invalidateHealthCache();
        }
        const errCode = classified.code === "EOPENCODE_EVENT" ? "EOPENCODE_EXIT" : classified.code;
        push(make("run.failed", raw, {
          ...modelInfo,
          sessionId,
          error: createStructuredError({
            code: errCode,
            category: classified.category,
            message: raw,
            retryable: classified.retryable,
            providerId: "opencode",
            runId: input.runId
          })
        }));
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
    child.stdin?.end();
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
        this.activeRuns.delete(input.runId);
        await this.requestTermination(state, "Consumidor del stream cerrado");
      }
    }
  }
}
