import { randomUUID } from "node:crypto";
import { createStructuredError } from "../contracts/validators.ts";
import type { ExecutionEvent, ExecutionEventKind } from "../contracts/provider.ts";

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\brk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /((?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|authorization)\s*["']?\s*[:=]\s*["']?)([^\s"',}]+)/gi
];

/** Redacta claves API, tokens Bearer y secretos antes de persistir logs o emitir eventos. */
export function redactSecrets(input: string): string {
  if (!input) return "";
  let out = input;
  for (let i = 0; i < SECRET_PATTERNS.length - 1; i++) {
    out = out.replace(SECRET_PATTERNS[i], "[REDACTED]");
  }
  out = out.replace(SECRET_PATTERNS[SECRET_PATTERNS.length - 1], "$1[REDACTED]");
  return out;
}

export interface CodexParseContext {
  runId: string;
  taskId: string;
  missionId: string;
  requestedModel: string | null;
}

export interface CodexParsedLine {
  status: "event" | "ignored" | "malformed";
  event: ExecutionEvent | null;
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
  const candidate = typeof raw.effectiveModel === "string"
    ? raw.effectiveModel.trim()
    : typeof raw.model === "string"
      ? raw.model.trim()
      : "";
  if (candidate.length > 0 && candidate !== "unknown" && candidate !== "default") {
    return { effectiveModel: candidate, modelVerified: raw.modelVerified !== false };
  }
  return { effectiveModel: null, modelVerified: false };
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
      kind: raw.kind as ExecutionEventKind,
      timestamp: now,
      message: redactSecrets(typeof raw.message === "string" ? raw.message : raw.kind),
      ...(outputDelta !== undefined ? { outputDelta } : {}),
      ...(finalOutput !== undefined ? { finalOutput } : {}),
      ...(tokens ? { tokensUsed: tokens } : {})
    };
    return { status: "event", event, finalOutput, effectiveModel, modelVerified, tokensUsed: tokens };
  }

  // Caso 2: Eventos nativos de `codex exec --json`
  const type = typeof raw.type === "string" ? raw.type : "";
  if (type === "thread.started" || type === "session.started" || type === "turn.started") {
    const event: ExecutionEvent = {
      id: randomUUID(), runId: ctx.runId, taskId: ctx.taskId, missionId: ctx.missionId,
      providerId: "codex", requestedModel: ctx.requestedModel, effectiveModel, modelVerified,
      kind: type === "turn.started" ? "run.progress" : "run.started",
      timestamp: now, message: `Codex ${type}`
    };
    return { status: "event", event, effectiveModel, modelVerified };
  }

  if (type === "item.delta" || type === "agent_message.delta") {
    const delta = redactSecrets(typeof raw.delta === "string" ? raw.delta : "");
    const event: ExecutionEvent = {
      id: randomUUID(), runId: ctx.runId, taskId: ctx.taskId, missionId: ctx.missionId,
      providerId: "codex", requestedModel: ctx.requestedModel, effectiveModel, modelVerified,
      kind: "run.output.delta", timestamp: now, message: "Fragmento de salida", outputDelta: delta
    };
    return { status: "event", event, effectiveModel, modelVerified };
  }

  if (type === "item.completed" && raw.item && typeof raw.item === "object") {
    const item = raw.item as Record<string, unknown>;
    if (item.type === "agent_message" && typeof item.text === "string") {
      const cleanText = redactSecrets(item.text);
      const event: ExecutionEvent = {
        id: randomUUID(), runId: ctx.runId, taskId: ctx.taskId, missionId: ctx.missionId,
        providerId: "codex", requestedModel: ctx.requestedModel, effectiveModel, modelVerified,
        kind: "run.progress", timestamp: now, message: "Mensaje de agente recibido", finalOutput: cleanText
      };
      return { status: "event", event, finalOutput: cleanText, effectiveModel, modelVerified };
    }
    if (item.type === "command_execution" || item.type === "tool_call") {
      const event: ExecutionEvent = {
        id: randomUUID(), runId: ctx.runId, taskId: ctx.taskId, missionId: ctx.missionId,
        providerId: "codex", requestedModel: ctx.requestedModel, effectiveModel, modelVerified,
        kind: "run.tool.called", timestamp: now, message: redactSecrets(`Herramienta invocada: ${String(item.command || item.name || item.type)}`)
      };
      return { status: "event", event, effectiveModel, modelVerified };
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
      kind: "run.progress", timestamp: now, message: "Turno de Codex completado",
      ...(tokensUsed ? { tokensUsed } : {})
    };
    return { status: "event", event, effectiveModel, modelVerified, tokensUsed };
  }

  if (type === "error" || type === "turn.failed") {
    const errMsg = redactSecrets(typeof raw.message === "string" ? raw.message : "Error reportado por Codex");
    const structured = createStructuredError({ code: "ECODEX_EVENT", category: "process", message: errMsg, providerId: "codex", runId: ctx.runId });
    const event: ExecutionEvent = {
      id: randomUUID(), runId: ctx.runId, taskId: ctx.taskId, missionId: ctx.missionId,
      providerId: "codex", requestedModel: ctx.requestedModel, effectiveModel, modelVerified,
      kind: "run.failed", timestamp: now, message: errMsg, error: structured
    };
    return { status: "event", event, effectiveModel, modelVerified };
  }

  return { status: "ignored", event: null };
}
