import { randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import type { ErrorCategory } from "../contracts/common.ts";
import { createStructuredError } from "../contracts/validators.ts";
import type { ExecutionEvent, ExecutionEventKind } from "../contracts/provider.ts";
import { redactSecrets } from "./redaction.ts";

export { redactSecrets } from "./redaction.ts";

/**
 * Permite únicamente identificadores de modelo válidos en OpenCode V2 con formato `provider/model`
 * (y variante opcional `#variant`), bloqueando modelos incompletos sin proveedor, flags (`-`), `..` o metacaracteres.
 */
export const SAFE_OPENCODE_MODEL_ID =
  /^(?!.*\.\.)[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}\/[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,79}(?:#[a-zA-Z0-9][a-zA-Z0-9._-]{0,31})?$/;

/**
 * Herramientas de escritura, edición, ejecución de comandos, búsqueda indirecta, subagentes,
 * red, navegador, preguntas interactivas o integraciones prohibidas en modo de solo lectura de Grossie (GROS-14).
 * En el perfil estricto de GROS-14, las herramientas de búsqueda (grep, glob, list, codesearch)
 * quedan bloqueadas para evitar la lectura indirecta de secretos o contenido no autorizado;
 * únicamente se permite la herramienta de lectura segura de archivos (`read`).
 */
export const FORBIDDEN_OPENCODE_TOOLS = new Set([
  "bash",
  "sh",
  "shell",
  "cmd",
  "powershell",
  "pwsh",
  "edit",
  "write",
  "patch",
  "multiedit",
  "todowrite",
  "apply_patch",
  "create_file",
  "delete_file",
  "rm",
  "mv",
  "grep",
  "glob",
  "list",
  "codesearch",
  "task",
  "subagent",
  "external_directory",
  "webfetch",
  "websearch",
  "browser",
  "question",
  "mcp",
  "skill",
  "plugin"
]);

const SENSITIVE_TARGET_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])\.env(?:\.[a-zA-Z0-9._-]+)?$/i,
  /(?:^|[\\/])[^\\/]*(?:secret|credential)[^\\/]*$/i,
  /\.(?:pem|key|pfx|p12|kdbx)$/i,
  /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /(?:^|[\\/])[^\\/]*auth\.json$/i,
  /(?:^|[\\/])\.(?:npmrc|netrc|pypirc)$/i,
  /(?:^|[\\/])\.(?:ssh|gnupg|aws|azure|kube|codex|opencode)(?:[\\/]|$)/i
];

export interface OpenCodeParseContext {
  runId: string;
  taskId: string;
  missionId: string;
  requestedModel: string | null;
  workspace?: string;
}

export interface OpenCodePolicyViolation {
  code: "EPERMISSION_DENIED";
  toolName: string;
  reason: string;
}

export interface OpenCodeParsedLine {
  status: "event" | "ignored" | "malformed";
  event: ExecutionEvent | null;
  sessionId?: string | null;
  finalOutput?: string;
  effectiveModel?: string | null;
  modelVerified?: boolean;
  tokensUsed?: { input?: number; output?: number; total?: number } | null;
  policyViolation?: OpenCodePolicyViolation | null;
}

const VALID_EVENT_KINDS = new Set<ExecutionEventKind>([
  "run.started",
  "run.progress",
  "run.output.delta",
  "run.tool.called",
  "run.approval.requested",
  "run.completed",
  "run.failed",
  "run.cancelled"
]);

const PERMISSION_EVENT_TYPES = new Set([
  "permission.asked",
  "permission.request",
  "permission.updated",
  "approval_request",
  "run.approval.requested"
]);

function normalizeToolName(rawName: unknown): string {
  if (typeof rawName !== "string") return "";
  return rawName.trim().toLowerCase();
}

function isForbiddenToolName(toolName: string): boolean {
  const normalized = normalizeToolName(toolName);
  if (!normalized) return false;
  if (FORBIDDEN_OPENCODE_TOOLS.has(normalized)) return true;
  if (
    normalized.startsWith("mcp_") ||
    normalized.startsWith("mcp:") ||
    normalized.startsWith("mcp/") ||
    normalized.startsWith("skill:") ||
    normalized.startsWith("skill/") ||
    normalized.startsWith("plugin:") ||
    normalized.startsWith("plugin/")
  ) {
    return true;
  }
  const base = normalized.split(/[/:.]/).pop() ?? normalized;
  return FORBIDDEN_OPENCODE_TOOLS.has(base);
}

function collectCandidateStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 4 || value === null || value === undefined) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    out.push(trimmed);
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        collectCandidateStrings(JSON.parse(trimmed), out, depth + 1);
      } catch {
        // No es JSON anidado
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCandidateStrings(item, out, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const val of Object.values(value as Record<string, unknown>)) {
      collectCandidateStrings(val, out, depth + 1);
    }
  }
}

function isOutsideWorkspace(candidatePath: string, workspace?: string): boolean {
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidatePath)) return true;
  if (/^~[\\/]/.test(candidatePath)) return true;
  if (/^(?:\/(?:etc|proc|sys|root|var|home|Users)|[A-Za-z]:[\\/](?:Windows|Program Files|ProgramData|Users))[\\/]/i.test(candidatePath)) {
    if (!workspace) return true;
  }
  if (workspace && (isAbsolute(candidatePath) || /^[A-Za-z]:[\\/]/.test(candidatePath))) {
    const normWs = resolve(workspace).toLowerCase();
    const normTarget = resolve(candidatePath).toLowerCase();
    const rel = relative(normWs, normTarget);
    if (rel.startsWith("..") || isAbsolute(rel)) return true;
  }
  return false;
}

function inspectToolArgumentsViolation(
  toolName: string,
  sources: unknown[],
  workspace?: string
): OpenCodePolicyViolation | null {
  const candidates: string[] = [];
  for (const src of sources) collectCandidateStrings(src, candidates);

  for (const rawVal of candidates) {
    const cleaned = rawVal.replace(/^['"]|['"]$/g, "").trim();
    if (!cleaned) continue;

    if (isOutsideWorkspace(cleaned, workspace)) {
      return {
        code: "EPERMISSION_DENIED",
        toolName: toolName || "read",
        reason: `OpenCode intentó acceder a una ruta fuera del workspace autorizado mediante '${toolName || "read"}': ${redactSecrets(cleaned).slice(0, 120)}`
      };
    }

    for (const pattern of SENSITIVE_TARGET_PATTERNS) {
      if (pattern.test(cleaned)) {
        return {
          code: "EPERMISSION_DENIED",
          toolName: toolName || "read",
          reason: `OpenCode intentó inspeccionar un archivo sensible o credencial mediante '${toolName || "read"}': ${redactSecrets(cleaned).slice(0, 120)}`
        };
      }
    }
  }
  return null;
}

function extractSessionId(raw: Record<string, unknown>): string | null {
  const part = raw.part && typeof raw.part === "object" ? (raw.part as Record<string, unknown>) : null;
  const info = raw.info && typeof raw.info === "object" ? (raw.info as Record<string, unknown>) : null;
  const sessionObj = raw.session && typeof raw.session === "object" ? (raw.session as Record<string, unknown>) : null;

  const candidate = typeof raw.sessionID === "string"
    ? raw.sessionID.trim()
    : typeof raw.sessionId === "string"
      ? raw.sessionId.trim()
      : typeof raw.session_id === "string"
        ? raw.session_id.trim()
        : typeof raw.thread_id === "string"
          ? raw.thread_id.trim()
          : typeof raw.threadId === "string"
            ? raw.threadId.trim()
            : typeof raw.session === "string"
              ? raw.session.trim()
              : sessionObj && typeof sessionObj.id === "string"
                ? sessionObj.id.trim()
                : sessionObj && typeof sessionObj.sessionID === "string"
                  ? sessionObj.sessionID.trim()
                  : part && typeof part.sessionID === "string"
                    ? part.sessionID.trim()
                    : part && typeof part.sessionId === "string"
                      ? part.sessionId.trim()
                      : part && typeof part.session_id === "string"
                        ? part.session_id.trim()
                        : info && typeof info.sessionID === "string"
                          ? info.sessionID.trim()
                          : info && typeof info.sessionId === "string"
                            ? info.sessionId.trim()
                            : ((raw.type === "session" || raw.type === "session.started" || raw.type === "session.created") && typeof raw.id === "string")
                              ? raw.id.trim()
                              : "";
  return candidate.length > 0 && candidate.length <= 128 ? candidate : null;
}

function extractVerifiedOpenCodeModel(raw: Record<string, unknown>): { effectiveModel: string | null; modelVerified: boolean } {
  const part = raw.part && typeof raw.part === "object" ? (raw.part as Record<string, unknown>) : null;
  const info = raw.info && typeof raw.info === "object" ? (raw.info as Record<string, unknown>) : null;

  const providerPart = typeof raw.providerID === "string"
    ? raw.providerID.trim()
    : typeof raw.providerId === "string"
      ? raw.providerId.trim()
      : part && typeof part.providerID === "string"
        ? part.providerID.trim()
        : part && typeof part.providerId === "string"
          ? part.providerId.trim()
          : info && typeof info.providerID === "string"
            ? info.providerID.trim()
            : info && typeof info.providerId === "string"
              ? info.providerId.trim()
              : "";

  const modelIdPart = typeof raw.modelID === "string"
    ? raw.modelID.trim()
    : typeof raw.modelId === "string"
      ? raw.modelId.trim()
      : typeof raw.model_id === "string"
        ? raw.model_id.trim()
        : part && typeof part.modelID === "string"
          ? part.modelID.trim()
          : part && typeof part.modelId === "string"
            ? part.modelId.trim()
            : part && typeof part.model_id === "string"
              ? part.model_id.trim()
              : info && typeof info.modelID === "string"
                ? info.modelID.trim()
                : info && typeof info.modelId === "string"
                  ? info.modelId.trim()
                  : info && typeof info.model_id === "string"
                    ? info.model_id.trim()
                    : "";

  const combined = providerPart && modelIdPart && !modelIdPart.includes("/")
    ? `${providerPart}/${modelIdPart}`
    : modelIdPart;

  const candidate = typeof raw.effectiveModel === "string"
    ? raw.effectiveModel.trim()
    : typeof raw.model === "string"
      ? raw.model.trim()
      : combined
        ? combined
        : part && typeof part.model === "string"
          ? part.model.trim()
          : info && typeof info.model === "string"
            ? info.model.trim()
            : "";

  if (
    candidate.length > 0 &&
    candidate !== "unknown" &&
    candidate !== "default" &&
    SAFE_OPENCODE_MODEL_ID.test(candidate)
  ) {
    return { effectiveModel: candidate, modelVerified: raw.modelVerified !== false };
  }
  return { effectiveModel: null, modelVerified: false };
}

function extractTokens(raw: Record<string, unknown>): { input?: number; output?: number; total?: number } | null {
  const part = raw.part && typeof raw.part === "object" ? (raw.part as Record<string, unknown>) : null;
  const src = (
    (part && part.tokens && typeof part.tokens === "object" ? part.tokens : null) ??
    (raw.tokens && typeof raw.tokens === "object" ? raw.tokens : null) ??
    (raw.usage && typeof raw.usage === "object" ? raw.usage : null) ??
    (raw.tokensUsed && typeof raw.tokensUsed === "object" ? raw.tokensUsed : null)
  ) as Record<string, unknown> | null;

  if (!src) return null;
  const input = typeof src.input === "number"
    ? src.input
    : typeof src.input_tokens === "number"
      ? src.input_tokens
      : undefined;
  const output = typeof src.output === "number"
    ? src.output
    : typeof src.output_tokens === "number"
      ? src.output_tokens
      : undefined;
  const reasoning = typeof src.reasoning === "number" ? src.reasoning : 0;
  const total = typeof src.total === "number"
    ? src.total
    : typeof src.total_tokens === "number"
      ? src.total_tokens
      : input !== undefined || output !== undefined
        ? (input ?? 0) + (output ?? 0) + reasoning
        : undefined;

  if (input === undefined && output === undefined && total === undefined) return null;
  return {
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(total !== undefined ? { total } : {})
  };
}

export function classifyOpenCodeErrorMessage(message: string): {
  code: string;
  category: ErrorCategory;
  retryable: boolean;
} {
  if (/quota|rate.?limit|429|insufficient_quota|billing|credit|too many requests/i.test(message)) {
    return { code: "EOPENCODE_QUOTA", category: "quota", retryable: false };
  }
  if (/unauthorized|unauthenticated|401|403|invalid.*api.*key|not logged in|missing.*credential/i.test(message)) {
    return { code: "EOPENCODE_AUTH", category: "auth", retryable: false };
  }
  if (/model.*(?:unavailable|not found|unknown|unsupported)|no.?route|unsupported.*model|unknown.*model/i.test(message)) {
    return { code: "EMODEL_UNAVAILABLE", category: "provider-unavailable", retryable: false };
  }
  if (/permission|denied|forbidden|read-only|not allowed/i.test(message)) {
    return { code: "EPERMISSION_DENIED", category: "permission", retryable: false };
  }
  return { code: "EOPENCODE_EVENT", category: "process", retryable: true };
}

/**
 * Parsea una línea JSONL procedente de `opencode run --standalone --format json`
 * o de un stream estructurado de Grossie. Detecta activamente intentos de usar
 * herramientas prohibidas o solicitudes de permisos para abortar de inmediato.
 */
export function parseOpenCodeJsonlLine(line: string, ctx: OpenCodeParseContext): OpenCodeParsedLine {
  const trimmed = line.trim();
  if (!trimmed) return { status: "ignored", event: null };
  let raw: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "malformed", event: null };
    }
    raw = parsed as Record<string, unknown>;
  } catch {
    return { status: "malformed", event: null };
  }

  const now = typeof raw.timestamp === "string"
    ? raw.timestamp
    : typeof raw.timestamp === "number"
      ? new Date(raw.timestamp).toISOString()
      : new Date().toISOString();
  const { effectiveModel, modelVerified } = extractVerifiedOpenCodeModel(raw);
  const sessionId = extractSessionId(raw);
  const type = typeof raw.type === "string" ? raw.type : "";
  const part = raw.part && typeof raw.part === "object" ? (raw.part as Record<string, unknown>) : null;
  const partType = part && typeof part.type === "string" ? part.type : "";

  // Detección inmediata de solicitudes de permisos interactivos (nunca se autoaprueban en modo read-only)
  if (PERMISSION_EVENT_TYPES.has(type) || PERMISSION_EVENT_TYPES.has(partType) || raw.kind === "run.approval.requested") {
    const permTool = normalizeToolName(raw.tool ?? raw.permission ?? part?.tool ?? part?.permission ?? "permission");
    const violation: OpenCodePolicyViolation = {
      code: "EPERMISSION_DENIED",
      toolName: permTool || "permission",
      reason: `OpenCode solicitó permiso interactivo ('${permTool || "permission"}') durante una misión de solo lectura`
    };
    return { status: "event", event: null, sessionId, effectiveModel, modelVerified, policyViolation: violation };
  }

  // Caso 1: Evento ya estructurado con contrato ExecutionEvent
  if (typeof raw.kind === "string" && VALID_EVENT_KINDS.has(raw.kind as ExecutionEventKind)) {
    const declaredTool = normalizeToolName(raw.tool ?? raw.toolName);
    if (declaredTool && isForbiddenToolName(declaredTool)) {
      return {
        status: "event",
        event: null,
        sessionId,
        effectiveModel,
        modelVerified,
        policyViolation: {
          code: "EPERMISSION_DENIED",
          toolName: declaredTool,
          reason: `Herramienta prohibida en modo solo lectura: ${declaredTool}`
        }
      };
    }
    if (raw.kind === "run.tool.called" || declaredTool) {
      const argViolation = inspectToolArgumentsViolation(
        declaredTool || "read",
        [raw.input, raw.args, raw.arguments, raw.filePath, raw.path, part?.input, (part?.state as Record<string, unknown> | undefined)?.input],
        ctx.workspace
      );
      if (argViolation) {
        return {
          status: "event",
          event: null,
          sessionId,
          effectiveModel,
          modelVerified,
          policyViolation: argViolation
        };
      }
    }
    const finalOutput = typeof raw.finalOutput === "string" ? redactSecrets(raw.finalOutput) : undefined;
    const outputDelta = typeof raw.outputDelta === "string" ? redactSecrets(raw.outputDelta) : undefined;
    const tokens = extractTokens(raw);
    const event: ExecutionEvent = {
      id: typeof raw.id === "string" ? raw.id : randomUUID(),
      runId: typeof raw.runId === "string" ? raw.runId : ctx.runId,
      taskId: typeof raw.taskId === "string" ? raw.taskId : ctx.taskId,
      missionId: typeof raw.missionId === "string" ? raw.missionId : ctx.missionId,
      providerId: "opencode",
      requestedModel: ctx.requestedModel,
      effectiveModel,
      modelVerified,
      sessionId,
      kind: raw.kind as ExecutionEventKind,
      timestamp: now,
      message: redactSecrets(typeof raw.message === "string" ? raw.message : raw.kind),
      ...(outputDelta !== undefined ? { outputDelta } : {}),
      ...(finalOutput !== undefined ? { finalOutput } : {}),
      ...(tokens ? { tokensUsed: tokens } : {})
    };
    return { status: "event", event, sessionId, finalOutput, effectiveModel, modelVerified, tokensUsed: tokens };
  }

  // Caso 2: Inicio de sesión o paso en OpenCode (`step_start`, `session`, `session.started`, `session.created`)
  if (
    type === "session" ||
    type === "step_start" ||
    type === "session.started" ||
    type === "session.created" ||
    type === "thread.started" ||
    type === "turn.started" ||
    partType === "step-start"
  ) {
    const isProgress = type === "turn.started";
    const sessionNote = sessionId ? ` [sesión: ${sessionId}]` : "";
    const event: ExecutionEvent = {
      id: randomUUID(),
      runId: ctx.runId,
      taskId: ctx.taskId,
      missionId: ctx.missionId,
      providerId: "opencode",
      requestedModel: ctx.requestedModel,
      effectiveModel,
      modelVerified,
      sessionId,
      kind: isProgress ? "run.progress" : "run.started",
      timestamp: now,
      message: redactSecrets(`OpenCode ${type || partType}${sessionNote}`)
    };
    return { status: "event", event, sessionId, effectiveModel, modelVerified };
  }

  // Caso 3: Fragmento o bloque de texto de salida (`text`, `text.delta`, `part.delta`, `item.delta`)
  if (
    type === "text" ||
    type === "text.delta" ||
    type === "part.delta" ||
    type === "message.delta" ||
    type === "item.delta" ||
    type === "agent_message.delta" ||
    partType === "text"
  ) {
    const rawText = typeof part?.text === "string"
      ? part.text
      : typeof raw.delta === "string"
        ? raw.delta
        : typeof raw.text === "string"
          ? raw.text
          : "";
    const cleanDelta = redactSecrets(rawText);
    const event: ExecutionEvent = {
      id: randomUUID(),
      runId: ctx.runId,
      taskId: ctx.taskId,
      missionId: ctx.missionId,
      providerId: "opencode",
      requestedModel: ctx.requestedModel,
      effectiveModel,
      modelVerified,
      sessionId,
      kind: "run.output.delta",
      timestamp: now,
      message: "Fragmento de salida OpenCode",
      outputDelta: cleanDelta
    };
    return { status: "event", event, sessionId, effectiveModel, modelVerified };
  }

  // Caso 4: Invocación de herramientas (`tool_use`, `tool_call`, `tool.called`, `part.type === "tool"`)
  if (type === "tool_use" || type === "tool_call" || type === "tool.called" || partType === "tool") {
    const toolName = normalizeToolName(part?.tool ?? part?.name ?? raw.tool ?? raw.name ?? "tool");
    if (isForbiddenToolName(toolName)) {
      return {
        status: "event",
        event: null,
        sessionId,
        effectiveModel,
        modelVerified,
        policyViolation: {
          code: "EPERMISSION_DENIED",
          toolName,
          reason: `OpenCode intentó ejecutar una herramienta bloqueada en solo lectura: '${toolName}'`
        }
      };
    }
    const partState = part?.state && typeof part.state === "object" ? (part.state as Record<string, unknown>) : null;
    const argViolation = inspectToolArgumentsViolation(
      toolName || "read",
      [partState?.input, part?.input, part?.args, part?.arguments, raw.input, raw.args, raw.arguments, raw.filePath, raw.path],
      ctx.workspace
    );
    if (argViolation) {
      return {
        status: "event",
        event: null,
        sessionId,
        effectiveModel,
        modelVerified,
        policyViolation: argViolation
      };
    }
    const event: ExecutionEvent = {
      id: randomUUID(),
      runId: ctx.runId,
      taskId: ctx.taskId,
      missionId: ctx.missionId,
      providerId: "opencode",
      requestedModel: ctx.requestedModel,
      effectiveModel,
      modelVerified,
      sessionId,
      kind: "run.tool.called",
      timestamp: now,
      message: redactSecrets(`Herramienta invocada: ${toolName || "read"}`)
    };
    return { status: "event", event, sessionId, effectiveModel, modelVerified };
  }

  // Caso 5: Eventos estilo `item.completed`
  if (type === "item.completed" && raw.item && typeof raw.item === "object") {
    const item = raw.item as Record<string, unknown>;
    if (item.type === "command_execution") {
      const cmdName = normalizeToolName(item.command ?? "bash");
      return {
        status: "event",
        event: null,
        sessionId,
        effectiveModel,
        modelVerified,
        policyViolation: {
          code: "EPERMISSION_DENIED",
          toolName: cmdName || "bash",
          reason: "La ejecución de comandos de shell está bloqueada en misiones de solo lectura de OpenCode"
        }
      };
    }
    if (item.type === "tool_call") {
      const toolName = normalizeToolName(item.name ?? item.tool ?? "tool");
      if (isForbiddenToolName(toolName)) {
        return {
          status: "event",
          event: null,
          sessionId,
          effectiveModel,
          modelVerified,
          policyViolation: {
            code: "EPERMISSION_DENIED",
            toolName,
            reason: `OpenCode intentó invocar una herramienta bloqueada: '${toolName}'`
          }
        };
      }
      const argViolation = inspectToolArgumentsViolation(
        toolName || "read",
        [item.input, item.args, item.arguments, item.filePath, item.path],
        ctx.workspace
      );
      if (argViolation) {
        return {
          status: "event",
          event: null,
          sessionId,
          effectiveModel,
          modelVerified,
          policyViolation: argViolation
        };
      }
      const event: ExecutionEvent = {
        id: randomUUID(),
        runId: ctx.runId,
        taskId: ctx.taskId,
        missionId: ctx.missionId,
        providerId: "opencode",
        requestedModel: ctx.requestedModel,
        effectiveModel,
        modelVerified,
        sessionId,
        kind: "run.tool.called",
        timestamp: now,
        message: redactSecrets(`Herramienta invocada: ${toolName}`)
      };
      return { status: "event", event, sessionId, effectiveModel, modelVerified };
    }
    if (item.type === "agent_message" && typeof item.text === "string") {
      const cleanText = redactSecrets(item.text);
      const event: ExecutionEvent = {
        id: randomUUID(),
        runId: ctx.runId,
        taskId: ctx.taskId,
        missionId: ctx.missionId,
        providerId: "opencode",
        requestedModel: ctx.requestedModel,
        effectiveModel,
        modelVerified,
        sessionId,
        kind: "run.progress",
        timestamp: now,
        message: "Mensaje de agente OpenCode recibido",
        finalOutput: cleanText
      };
      return { status: "event", event, sessionId, finalOutput: cleanText, effectiveModel, modelVerified };
    }
  }

  // Caso 6: Finalización de paso o turno (`step_finish`, `step.completed`, `turn.completed`, `session.idle`)
  if (
    type === "step_finish" ||
    type === "step.completed" ||
    type === "turn.completed" ||
    type === "session.idle" ||
    partType === "step-finish"
  ) {
    const tokensUsed = extractTokens(raw);
    const event: ExecutionEvent = {
      id: randomUUID(),
      runId: ctx.runId,
      taskId: ctx.taskId,
      missionId: ctx.missionId,
      providerId: "opencode",
      requestedModel: ctx.requestedModel,
      effectiveModel,
      modelVerified,
      sessionId,
      kind: "run.progress",
      timestamp: now,
      message: "Paso de OpenCode completado",
      ...(tokensUsed ? { tokensUsed } : {})
    };
    return { status: "event", event, sessionId, effectiveModel, modelVerified, tokensUsed };
  }

  // Caso 7: Error reportado por el stream (`error`, `session.error`, `turn.failed`, `step_error`)
  if (type === "error" || type === "session.error" || type === "turn.failed" || type === "step_error") {
    const errObj = raw.error && typeof raw.error === "object" ? (raw.error as Record<string, unknown>) : null;
    const errData = errObj?.data && typeof errObj.data === "object" ? (errObj.data as Record<string, unknown>) : null;
    const rawMsg = typeof errData?.message === "string"
      ? errData.message
      : typeof errObj?.message === "string"
        ? errObj.message
        : typeof raw.message === "string"
          ? raw.message
          : "Error reportado por OpenCode";
    const errMsg = redactSecrets(rawMsg);
    const classified = classifyOpenCodeErrorMessage(errMsg);
    const structured = createStructuredError({
      code: classified.code,
      category: classified.category,
      message: errMsg,
      retryable: classified.retryable,
      providerId: "opencode",
      runId: ctx.runId
    });
    const event: ExecutionEvent = {
      id: randomUUID(),
      runId: ctx.runId,
      taskId: ctx.taskId,
      missionId: ctx.missionId,
      providerId: "opencode",
      requestedModel: ctx.requestedModel,
      effectiveModel,
      modelVerified,
      sessionId,
      kind: "run.failed",
      timestamp: now,
      message: errMsg,
      error: structured
    };
    return { status: "event", event, sessionId, effectiveModel, modelVerified };
  }

  return {
    status: "ignored",
    event: null,
    ...(sessionId ? { sessionId } : {}),
    ...(effectiveModel ? { effectiveModel, modelVerified } : {})
  };
}
