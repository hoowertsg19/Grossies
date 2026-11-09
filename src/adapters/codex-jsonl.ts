import { randomUUID } from "node:crypto";
import { createStructuredError } from "../contracts/validators.ts";
import type { ExecutionEvent, ExecutionEventKind } from "../contracts/provider.ts";
import { redactSecrets } from "./redaction.ts";

export { redactSecrets } from "./redaction.ts";

export interface CodexParseContext {
  runId: string;
  taskId: string;
  missionId: string;
  requestedModel: string | null;
}

export interface CodexParsedLine {
  status: "event" | "ignored" | "malformed";
  event: ExecutionEvent | null;
  sessionId?: string | null;
  finalOutput?: string;
  effectiveModel?: string | null;
  modelVerified?: boolean;
  tokensUsed?: { input?: number; output?: number; total?: number } | null;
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

function extractVerifiedModel(raw: Record<string, unknown>): { effectiveModel: string | null; modelVerified: boolean } {
  const item = raw.item && typeof raw.item === "object" ? (raw.item as Record<string, unknown>) : null;
  const params = raw.params && typeof raw.params === "object" ? (raw.params as Record<string, unknown>) : null;
  const response = raw.response && typeof raw.response === "object" ? (raw.response as Record<string, unknown>) : null;
  const info = raw.info && typeof raw.info === "object" ? (raw.info as Record<string, unknown>) : null;

  const candidate = typeof raw.effectiveModel === "string"
    ? raw.effectiveModel.trim()
    : typeof raw.model === "string"
      ? raw.model.trim()
      : typeof raw.model_name === "string"
        ? raw.model_name.trim()
        : typeof raw.modelName === "string"
          ? raw.modelName.trim()
          : item && typeof item.model === "string"
            ? item.model.trim()
            : params && typeof params.model === "string"
              ? params.model.trim()
              : response && typeof response.model === "string"
                ? response.model.trim()
                : info && typeof info.model === "string"
                  ? info.model.trim()
                  : "";
  if (candidate.length > 0 && candidate !== "unknown" && candidate !== "default") {
    return { effectiveModel: candidate, modelVerified: raw.modelVerified !== false };
  }
  return { effectiveModel: null, modelVerified: false };
}

function extractCodexSessionId(raw: Record<string, unknown>): string | null {
  const thread = raw.thread && typeof raw.thread === "object" ? (raw.thread as Record<string, unknown>) : null;
  const data = raw.data && typeof raw.data === "object" ? (raw.data as Record<string, unknown>) : null;
  const conversation = raw.conversation && typeof raw.conversation === "object" ? (raw.conversation as Record<string, unknown>) : null;
  const item = raw.item && typeof raw.item === "object" ? (raw.item as Record<string, unknown>) : null;

  const candidate = typeof raw.thread_id === "string"
    ? raw.thread_id.trim()
    : typeof raw.threadId === "string"
      ? raw.threadId.trim()
      : typeof raw.session_id === "string"
        ? raw.session_id.trim()
        : typeof raw.sessionId === "string"
          ? raw.sessionId.trim()
          : typeof raw.conversation_id === "string"
            ? raw.conversation_id.trim()
            : typeof raw.conversationId === "string"
              ? raw.conversationId.trim()
              : thread && typeof thread.id === "string"
                ? thread.id.trim()
                : data && typeof data.thread_id === "string"
                  ? data.thread_id.trim()
                  : data && typeof data.session_id === "string"
                    ? data.session_id.trim()
                    : conversation && typeof conversation.id === "string"
                      ? conversation.id.trim()
                      : item && typeof item.thread_id === "string"
                        ? item.thread_id.trim()
                        : "";
  return candidate.length > 0 && candidate.length <= 128 ? candidate : null;
}

/**
 * Parsea una línea JSONL procedente de Codex CLI o de un stream de eventos Grossie.
 * Es tolerante a líneas vacías, texto plano de herramientas externas y JSON truncado.
 */
export function parseCodexJsonlLine(line: string, ctx: CodexParseContext): CodexParsedLine {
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

  const now = typeof raw.timestamp === "string" ? raw.timestamp : new Date().toISOString();
  const { effectiveModel, modelVerified } = extractVerifiedModel(raw);
  const sessionId = extractCodexSessionId(raw);

  // Caso 1: Evento ya estructurado con contrato ExecutionEvent (p. ej. fixtures o adaptador)
  if (typeof raw.kind === "string" && VALID_EVENT_KINDS.has(raw.kind as ExecutionEventKind)) {
    const finalOutput = typeof raw.finalOutput === "string" ? redactSecrets(raw.finalOutput) : undefined;
    const outputDelta = typeof raw.outputDelta === "string" ? redactSecrets(raw.outputDelta) : undefined;
    const tokens = raw.tokensUsed && typeof raw.tokensUsed === "object"
      ? (raw.tokensUsed as { input?: number; output?: number; total?: number })
      : null;
    const event: ExecutionEvent = {
      id: typeof raw.id === "string" ? raw.id : randomUUID(),
      runId: typeof raw.runId === "string" ? raw.runId : ctx.runId,
      taskId: typeof raw.taskId === "string" ? raw.taskId : ctx.taskId,
      missionId: typeof raw.missionId === "string" ? raw.missionId : ctx.missionId,
      providerId: "codex",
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

  // Caso 2: Eventos nativos de `codex exec --json`
  const type = typeof raw.type === "string" ? raw.type : "";
  if (type === "thread.started" || type === "session.started" || type === "turn.started") {
    const event: ExecutionEvent = {
      id: randomUUID(), runId: ctx.runId, taskId: ctx.taskId, missionId: ctx.missionId,
      providerId: "codex", requestedModel: ctx.requestedModel, effectiveModel, modelVerified,
      sessionId,
      kind: type === "turn.started" ? "run.progress" : "run.started",
      timestamp: now, message: `Codex ${type}`
    };
    return { status: "event", event, sessionId, effectiveModel, modelVerified };
  }

  if (type === "item.delta" || type === "agent_message.delta") {
    const delta = redactSecrets(typeof raw.delta === "string" ? raw.delta : "");
    const event: ExecutionEvent = {
      id: randomUUID(), runId: ctx.runId, taskId: ctx.taskId, missionId: ctx.missionId,
      providerId: "codex", requestedModel: ctx.requestedModel, effectiveModel, modelVerified,
      sessionId,
      kind: "run.output.delta", timestamp: now, message: "Fragmento de salida", outputDelta: delta
    };
    return { status: "event", event, sessionId, effectiveModel, modelVerified };
  }

  if (type === "item.completed" && raw.item && typeof raw.item === "object") {
    const item = raw.item as Record<string, unknown>;
    if (item.type === "agent_message" && typeof item.text === "string") {
      const cleanText = redactSecrets(item.text);
      const event: ExecutionEvent = {
        id: randomUUID(), runId: ctx.runId, taskId: ctx.taskId, missionId: ctx.missionId,
        providerId: "codex", requestedModel: ctx.requestedModel, effectiveModel, modelVerified,
        sessionId,
        kind: "run.progress", timestamp: now, message: "Mensaje de agente recibido", finalOutput: cleanText
      };
      return { status: "event", event, sessionId, finalOutput: cleanText, effectiveModel, modelVerified };
    }
    if (item.type === "command_execution" || item.type === "tool_call") {
      const event: ExecutionEvent = {
        id: randomUUID(), runId: ctx.runId, taskId: ctx.taskId, missionId: ctx.missionId,
        providerId: "codex", requestedModel: ctx.requestedModel, effectiveModel, modelVerified,
        sessionId,
        kind: "run.tool.called", timestamp: now, message: redactSecrets(`Herramienta invocada: ${String(item.command || item.name || item.type)}`)
      };
      return { status: "event", event, sessionId, effectiveModel, modelVerified };
    }
  }

  if (type === "turn.completed") {
    const usage = raw.usage && typeof raw.usage === "object" ? (raw.usage as Record<string, unknown>) : null;
    const tokensUsed = usage ? {
      input: typeof usage.input_tokens === "number" ? usage.input_tokens : undefined,
      output: typeof usage.output_tokens === "number" ? usage.output_tokens : undefined,
      total: typeof usage.total_tokens === "number" ? usage.total_tokens : undefined
    } : null;
    const event: ExecutionEvent = {
      id: randomUUID(), runId: ctx.runId, taskId: ctx.taskId, missionId: ctx.missionId,
      providerId: "codex", requestedModel: ctx.requestedModel, effectiveModel, modelVerified,
      sessionId,
      kind: "run.progress", timestamp: now, message: "Turno de Codex completado",
      ...(tokensUsed ? { tokensUsed } : {})
    };
    return { status: "event", event, sessionId, effectiveModel, modelVerified, tokensUsed };
  }

  if (type === "error" || type === "turn.failed") {
    const errMsg = redactSecrets(typeof raw.message === "string" ? raw.message : "Error reportado por Codex");
    const structured = createStructuredError({ code: "ECODEX_EVENT", category: "process", message: errMsg, providerId: "codex", runId: ctx.runId });
    const event: ExecutionEvent = {
      id: randomUUID(), runId: ctx.runId, taskId: ctx.taskId, missionId: ctx.missionId,
      providerId: "codex", requestedModel: ctx.requestedModel, effectiveModel, modelVerified,
      sessionId,
      kind: "run.failed", timestamp: now, message: errMsg, error: structured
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
