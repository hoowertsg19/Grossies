import { randomUUID } from "node:crypto";
import type { ErrorCategory } from "../contracts/common.ts";
import { createStructuredError } from "../contracts/validators.ts";
import type { ExecutionEvent, ExecutionEventKind } from "../contracts/provider.ts";
import { redactSecrets } from "./redaction.ts";

export { redactSecrets } from "./redaction.ts";

/**
 * Permite identificadores de modelo válidos en OpenCode (`provider/model` o `model-id`)
 * y bloquea cualquier valor que empiece por `-`, contenga `..`, espacios o metacaracteres.
 */
export const SAFE_OPENCODE_MODEL_ID = /^(?!.*\.\.)[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;

/**
 * Herramientas de escritura, edición, ejecución de comandos, subagentes o red
 * estrictamente prohibidas en modo de solo lectura de Grossie (GROS-14 Fase C).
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
  "apply_patch",
  "create_file",
  "delete_file",
  "rm",
  "mv",
  "task",
  "subagent",
  "external_directory",
  "webfetch"
]);

export interface OpenCodeParseContext {
  runId: string;
  taskId: string;
  missionId: string;
  requestedModel: string | null;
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
  const base = normalized.split(/[/:.]/).pop() ?? normalized;
  return FORBIDDEN_OPENCODE_TOOLS.has(base);
}

function extractSessionId(raw: Record<string, unknown>): string | null {
  const part = raw.part && typeof raw.part === "object" ? (raw.part as Record<string, unknown>) : null;
  const candidate = typeof raw.sessionID === "string"
    ? raw.sessionID.trim()
    : typeof raw.sessionId === "string"
      ? raw.sessionId.trim()
      : part && typeof part.sessionID === "string"
        ? part.sessionID.trim()
        : "";
  return candidate.length > 0 && candidate.length <= 128 ? candidate : null;
}

function extractVerifiedOpenCodeModel(raw: Record<string, unknown>): { effectiveModel: string | null; modelVerified: boolean } {
  const part = raw.part && typeof raw.part === "object" ? (raw.part as Record<string, unknown>) : null;
  const info = raw.info && typeof raw.info === "object" ? (raw.info as Record<string, unknown>) : null;

  const providerPart = typeof raw.providerID === "string"
    ? raw.providerID.trim()
    : part && typeof part.providerID === "string"
      ? part.providerID.trim()
      : info && typeof info.providerID === "string"
        ? info.providerID.trim()
        : "";
  const modelIdPart = typeof raw.modelID === "string"
    ? raw.modelID.trim()
    : part && typeof part.modelID === "string"
      ? part.modelID.trim()
      : info && typeof info.modelID === "string"
        ? info.modelID.trim()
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
      kind: raw.kind as ExecutionEventKind,
      timestamp: now,
      message: redactSecrets(typeof raw.message === "string" ? raw.message : raw.kind),
      ...(outputDelta !== undefined ? { outputDelta } : {}),
      ...(finalOutput !== undefined ? { finalOutput } : {}),
      ...(tokens ? { tokensUsed: tokens } : {})
    };
    return { status: "event", event, sessionId, finalOutput, effectiveModel, modelVerified, tokensUsed: tokens };
  }

  // Caso 2: Inicio de sesión o paso en OpenCode (`step_start`, `session.started`, `session.created`)
  if (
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
      kind: "run.output.delta",
      timestamp: now,
      message: "Fragmento de salida OpenCode",
      outputDelta: cleanDelta
    };
    return { status: "event", event, sessionId, effectiveModel, modelVerified };
  }

  // Caso 4: Invocación de herramientas (`tool_use`, `tool_call`, `part.type === "tool"`)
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
    const event: ExecutionEvent = {
      id: randomUUID(),
      runId: ctx.runId,
      taskId: ctx.taskId,
      missionId: ctx.missionId,
      providerId: "opencode",
      requestedModel: ctx.requestedModel,
      effectiveModel,
      modelVerified,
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
      const event: ExecutionEvent = {
        id: randomUUID(),
        runId: ctx.runId,
        taskId: ctx.taskId,
        missionId: ctx.missionId,
        providerId: "opencode",
        requestedModel: ctx.requestedModel,
        effectiveModel,
        modelVerified,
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
      kind: "run.failed",
      timestamp: now,
      message: errMsg,
      error: structured
    };
    return { status: "event", event, sessionId, effectiveModel, modelVerified };
  }

  return { status: "ignored", event: null };
}
