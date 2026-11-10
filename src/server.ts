import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Store } from "./store.ts";
import { planMission, canStart } from "./planner.ts";
import { cancelTask, executeTask, isRunning } from "./runner.ts";
import { CodexAdapter } from "./adapters/codex.ts";
import { OpenCodeAdapter } from "./adapters/opencode.ts";
import { ProviderRegistry } from "./providers/provider-registry.ts";
import type { OperatorPreferences } from "./router/senior-router.ts";
import { validateProjectWorkspace } from "./adapters/process-utils.ts";
import { isSafeIdentifier } from "./handoff.ts";
import { AuthBoundary } from "./security/index.ts";
import type { MemoryCategory } from "./contracts/index.ts";

const here = fileURLToPath(new URL("..", import.meta.url));
const root = resolve(here);
const port = Number(process.env.GROSSIE_PORT || 3434);
const hostname = "127.0.0.1"; // No exponer el prototipo en la red
const home = resolve(process.env.GROSSIE_HOME || join(root, ".grossie"));
const store = new Store(home, root);
const codexAdapter = new CodexAdapter({ logDir: join(home, "logs") });
const openCodeAdapter = new OpenCodeAdapter({ logDir: join(home, "logs") });
const providerRegistry = new ProviderRegistry({
  codexAdapter,
  openCodeAdapter,
  store
});
const launchInProgress = new Set<string>();
await store.init();

function send(res: ServerResponse, code: number, value: unknown, type = "application/json; charset=utf-8") {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'", "X-Frame-Options": "DENY" });
  res.end(typeof value === "string" ? value : JSON.stringify(value));
}
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new Error("Se requiere Content-Type application/json");
  let text = "";
  for await (const data of req) { text += data.toString(); if (text.length > 16000) throw new Error("Solicitud demasiado grande"); }
  if (!text) return {};
  const result = JSON.parse(text);
  if (!result || Array.isArray(result) || typeof result !== "object") throw new Error("JSON de objeto requerido");
  return result;
}
const route = (path: string, pattern: RegExp) => path.match(pattern);
function requireSafeParam(raw: string): string {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new Error("Identificador de ruta malformado");
  }
  if (decoded !== raw || !isSafeIdentifier(decoded)) {
    throw new Error("Identificador inválido o no permitido");
  }
  return decoded;
}

const server = createServer(async (req, res) => {
  const pathname = new URL(req.url || "/", `http://${hostname}:${port}`).pathname;
  try {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${hostname}:${port}` && origin !== `http://localhost:${port}`) return send(res, 403, { error: "Origen no autorizado" });
    if (req.method === "GET" && pathname === "/api/state") return send(res, 200, store.snapshot());
    if (req.method === "GET" && pathname === "/api/providers") {
      const statuses = await providerRegistry.getAllStatuses();
      return send(res, 200, {
        codex: {
          ...statuses.codex,
          installed: statuses.codex.installed ? (statuses.codex.version || "instalado") : "no_detectado",
          installedBool: statuses.codex.installed,
          quota: statuses.codex.quota.remaining,
          quotaSource: statuses.codex.quota.confidence === "unknown" ? "unavailable" : (statuses.codex.quota.source || "unknown"),
          quotaDisplayText: statuses.codex.quota.displayText
        },
        opencode: {
          ...statuses.opencode,
          installed: statuses.opencode.installed ? (statuses.opencode.version || "instalado") : "no_detectado",
          installedBool: statuses.opencode.installed,
          quota: statuses.opencode.quota.remaining,
          quotaSource: statuses.opencode.quota.confidence === "unknown" ? "unavailable" : (statuses.opencode.quota.source || "unknown"),
          quotaDisplayText: statuses.opencode.quota.displayText
        },
        google: {
          ...statuses["google-gemini"],
          installed: "no_integrado",
          quota: null,
          quotaSource: "unavailable",
          quotaDisplayText: "N/D"
        },
        manual: statuses.manual,
        unified: statuses
      });
    }
    if (req.method === "GET" && pathname === "/api/security/audit") {
      const authResult = AuthBoundary.authenticateRequest(req);
      if (!authResult.authenticated) {
        return send(res, authResult.statusCode, {
          error: authResult.reason || "Acceso denegado: se requiere autenticación de operador humano",
          status: "unauthorized"
        });
      }
      const records = await store.getSecurityAuditRecords();
      const verification = await store.verifySecurityAuditIntegrity();
      return send(res, 200, { verification, recordsCount: records.length, records });
    }
    if (req.method === "POST" && pathname === "/api/projects") {
      const data = await body(req);
      const name = String(data.name || "").trim();
      const rawWorkspace = String(data.workspace || "").trim();
      if (name.length < 2 || name.length > 80 || !rawWorkspace || rawWorkspace.length > 500) throw new Error("Indica nombre y ruta local válida");
      const wsCheck = await validateProjectWorkspace(rawWorkspace);
      if (!wsCheck.valid) throw new Error(wsCheck.reason || "Ruta de workspace no permitida");
      const workspace = wsCheck.resolvedPath;
      const id = randomUUID();
      await store.change(s => { s.projects.push({ id, name, workspace, memory: "", createdAt: new Date().toISOString() }); store.event(s, "project.created", `Proyecto: ${name}`); });
      return send(res, 201, { id });
    }
    const memoryPath = route(pathname, /^\/api\/projects\/([^/]+)\/memory$/);
    if (req.method === "PATCH" && memoryPath) {
      const projectId = requireSafeParam(memoryPath[1]);
      const data = await body(req);
      if (typeof data.memory !== "string" || data.memory.length > 12000) throw new Error("Memoria inválida o demasiado larga");
      await store.change(s => {
        const p = s.projects.find(p => p.id === projectId);
        if (!p) throw new Error("Proyecto inexistente");
        p.memory = String(data.memory);
        store.event(s, "memory.updated", `Memoria actualizada: ${p.name}`);
      });
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && pathname === "/api/missions") {
      const data = await body(req);
      const objective = String(data.objective || "").trim();
      const projectId = String(data.projectId || "");
      if (!isSafeIdentifier(projectId)) throw new Error("Proyecto inexistente");
      if (objective.length < 12 || objective.length > 2000) throw new Error("Objetivo: entre 12 y 2000 caracteres");
      if (!store.snapshot().projects.some(p => p.id === projectId)) throw new Error("Proyecto inexistente");
      const id = randomUUID();
      const preferences = (data.preferences && typeof data.preferences === "object") ? data.preferences as OperatorPreferences : undefined;
      const statuses = await providerRegistry.getAllStatuses();
      const latestCp = await store.getLatestCheckpoint(id).catch(() => null);
      const planned = planMission(id, objective, {
        preferences,
        providerStatuses: statuses,
        checkpoint: latestCp,
        enableOpenCodeExecution: Boolean(preferences?.enableOpenCodeExecution || preferences?.preferredProvider === "opencode" || preferences?.routingStrategy === "prefer-opencode")
      });
      await store.change(s => {
        s.missions.unshift({ id, projectId, objective, createdAt: new Date().toISOString() });
        s.tasks.push(...planned);
        s.approvals = s.approvals || [];
        for (const t of planned) {
          if (t.routingDecision?.requiresApproval) {
            s.approvals.push({
              id: randomUUID(),
              taskId: t.id,
              missionId: id,
              agentId: t.agentId,
              action: t.riskTier === "critical" ? "external-command" : "workspace-write",
              status: "pending",
              summary: `Autorización requerida para tarea de riesgo ${(t.riskTier || "critical").toUpperCase()}: ${t.title}`,
              requestedAt: new Date().toISOString(),
              resolvedAt: null,
              resolvedBy: null,
              reason: t.routingDecision?.fallbackReason || t.selectionReason || null
            });
          }
        }
        store.event(s, "mission.created", `Misión planificada: ${objective.slice(0, 90)}`);
      });
      return send(res, 201, { id, tasksCount: planned.length });
    }
    const verifPath = route(pathname, /^\/api\/missions\/([^/]+)\/verification$/);
    if (req.method === "GET" && verifPath) {
      const missionId = requireSafeParam(verifPath[1]);
      const s = store.snapshot();
      const results = (s.verificationResults ?? []).filter(v => v.missionId === missionId);
      if (results.length === 0) {
        return send(res, 404, { error: "No hay resultados de verificación para esta misión" });
      }
      const latest = results[results.length - 1];
      return send(res, 200, { latest, all: results });
    }
    const checkpointPath = route(pathname, /^\/api\/missions\/([^/]+)\/checkpoint$/);
    if (req.method === "GET" && checkpointPath) {
      const missionId = requireSafeParam(checkpointPath[1]);
      const cp = await store.getLatestCheckpoint(missionId);
      if (!cp) return send(res, 404, { error: "No hay checkpoints para esta misión" });
      return send(res, 200, cp);
    }
    if (req.method === "POST" && checkpointPath) {
      await body(req);
      const missionId = requireSafeParam(checkpointPath[1]);
      const s = store.snapshot();
      if (!s.missions.some(m => m.id === missionId)) throw new Error("Misión inexistente");
      const cp = await store.createCheckpointForMission(missionId);
      return send(res, 201, cp);
    }
    const handoffPath = route(pathname, /^\/api\/missions\/([^/]+)\/handoff$/);
    if (req.method === "GET" && handoffPath) {
      const missionId = requireSafeParam(handoffPath[1]);
      const url = new URL(req.url || "/", `http://${hostname}:${port}`);
      const format = url.searchParams.get("format") || "markdown";
      if (format !== "markdown" && format !== "json") {
        throw new Error("Formato de handoff no soportado; usa markdown o json");
      }
      const cp = await store.getLatestCheckpoint(missionId);
      if (!cp) return send(res, 404, { error: "No hay checkpoints para esta misión" });
      if (format === "json") {
        const json = await store.exportCheckpointJson(cp.id);
        return send(res, 200, json);
      }
      const md = await store.exportCheckpointMarkdown(cp.id);
      return send(res, 200, md, "text/markdown; charset=utf-8");
    }
    const runPath = route(pathname, /^\/api\/tasks\/([^/]+)\/run$/);
    if (req.method === "POST" && runPath) {
      await body(req);
      const taskId = requireSafeParam(runPath[1]);
      const s = store.snapshot();
      const task = s.tasks.find(t => t.id === taskId);
      if (!task) {
        throw new Error("Tarea inexistente");
      }
      if (
        task.status === "awaiting-approval" ||
        (task.routingDecision?.requiresApproval && !((s.approvals ?? []).some(a => a.taskId === taskId && a.status === "approved")))
      ) {
        throw new Error("La tarea requiere aprobación humana explícita del operador antes de ejecutarse");
      }
      if (
        (task.engine !== "codex" && task.engine !== "opencode") ||
        !canStart(task, s.tasks) ||
        isRunning(taskId) ||
        launchInProgress.has(taskId)
      ) {
        throw new Error("La tarea no está disponible para ejecutar");
      }
      launchInProgress.add(taskId);
      const providerLabel = task.engine === "opencode" ? "OpenCode" : "Codex";
      // La ejecución se inicia solo mediante este clic explícito del usuario.
      void executeTask(store, taskId, { codex: codexAdapter, opencode: openCodeAdapter }).catch(async e => {
        await store.change(s => {
          const t = s.tasks.find(t => t.id === taskId);
          if (t && t.status === "running") { t.status = "failed"; t.error = String(e.message || e).slice(0, 700); t.finishedAt = new Date().toISOString(); }
          store.event(s, "task.failed", `Error al iniciar ${providerLabel}: ${String(e.message || e).slice(0, 130)}`, taskId);
        });
      }).finally(() => { launchInProgress.delete(taskId); });
      return send(res, 202, { accepted: true, taskId });
    }
    const cancelPath = route(pathname, /^\/api\/tasks\/([^/]+)\/cancel$/);
    if (req.method === "POST" && cancelPath) {
      await body(req);
      const taskId = requireSafeParam(cancelPath[1]);
      const cancelled = await cancelTask(taskId, "Cancelado por el usuario desde API");
      if (!cancelled) {
        let updated = false;
        await store.change(s => {
          const t = s.tasks.find(t => t.id === taskId);
          if (t && (t.status === "running" || t.status === "awaiting-approval")) {
            t.status = "interrupted";
            t.error = "Cancelado por el usuario";
            t.finishedAt = new Date().toISOString();
            store.event(s, "task.cancelled", `Tarea cancelada: ${t.title}`, t.id);
            updated = true;
          }
        });
        if (!updated) throw new Error("La tarea no está en ejecución");
      }
      return send(res, 200, { ok: true, taskId });
    }
    const manualPath = route(pathname, /^\/api\/tasks\/([^/]+)\/complete-manual$/);
    if (req.method === "POST" && manualPath) {
      const taskId = requireSafeParam(manualPath[1]);
      const data = await body(req);
      const output = String(data.output || "").trim();
      if (output.length < 15 || output.length > 12000) throw new Error("Pega un resultado de 15 a 12000 caracteres");
      await store.change(s => {
        const t = s.tasks.find(t => t.id === taskId);
        if (!t || t.engine !== "manual" || !canStart(t, s.tasks)) throw new Error("Traspaso manual no disponible");
        t.status = "completed";
        t.output = output;
        t.finishedAt = new Date().toISOString();
        store.event(s, "task.completed", `Traspaso manual confirmado: ${t.title}`, t.id);
      });
      return send(res, 200, { ok: true });
    }
    const resolveApprovalPath = route(pathname, /^\/api\/approvals\/([^/]+)\/resolve$/);
    if (req.method === "POST" && resolveApprovalPath) {
      const approvalId = requireSafeParam(resolveApprovalPath[1]);
      const authResult = AuthBoundary.authenticateRequest(req);
      if (!authResult.authenticated) {
        return send(res, authResult.statusCode, {
          error: authResult.reason || "Acceso denegado: se requiere autenticación de operador humano",
          status: "unauthorized"
        });
      }
      const data = await body(req);
      const approved = Boolean(data.approved);
      const reason = typeof data.reason === "string" ? data.reason : undefined;
      const resolved = await store.resolveApproval(approvalId, {
        approved,
        resolvedBy: authResult.identity!,
        reason
      });
      return send(res, 200, resolved);
    }
    const promotePath = route(pathname, /^\/api\/tasks\/([^/]+)\/promote-memory$/);
    if (req.method === "POST" && promotePath) {
      const data = await body(req);
      const taskId = requireSafeParam(promotePath[1]);
      const s = store.snapshot();
      const task = s.tasks.find(t => t.id === taskId);
      if (!task || task.status !== "completed" || !task.output) {
        throw new Error("No hay resultado completado disponible para solicitar promoción a memoria");
      }
      const existingPending = (s.approvals ?? []).find(
        a => a.taskId === taskId && a.action === "memory-promotion" && a.status === "pending"
      );
      const pendingApproval = existingPending ?? await store.requestApproval({
        taskId: task.id,
        missionId: task.missionId,
        agentId: task.agentId,
        action: "memory-promotion",
        summary: typeof data.summary === "string" && data.summary.trim() ? data.summary.trim() : task.title
      });

      // GROS-20: Autenticación del operador y frontera de autorización
      const authResult = AuthBoundary.authenticateRequest(req);
      if (!authResult.authenticated) {
        // Política de fallo seguro (M-3 / dependencia GROS-20): no simular identidad humana ni auto-aprobar en HTTP sin autenticación.
        return send(res, 403, {
          ok: false,
          status: "pending",
          approvalId: pendingApproval.id,
          error: "Promoción bloqueada por política de fallo seguro: se requiere autenticación y aprobación humana verificable (dependencia GROS-20). La solicitud quedó en estado pending."
        });
      }

      // Si el operador está autenticado, comprobar si existe una ApprovalRequest aprobada
      const currentSnap = store.snapshot();
      const approvedReq = (currentSnap.approvals ?? []).find(
        a => a.taskId === taskId && a.action === "memory-promotion" && a.status === "approved"
      );
      if (!approvedReq) {
        return send(res, 403, {
          ok: false,
          status: "pending",
          approvalId: pendingApproval.id,
          error: "La solicitud de aprobación para promoción aún no ha sido aprobada. Resuélvala primero vía POST /api/approvals/:id/resolve."
        });
      }

      const category = (typeof data.category === "string" ? data.category : "architecture-decision") as MemoryCategory;
      const summary = typeof data.summary === "string" && data.summary.trim() ? data.summary.trim() : undefined;
      const promoted = await store.promoteTaskFinding(taskId, approvedReq.resolvedBy!, category, summary, approvedReq.id);
      return send(res, 201, { ok: true, memoryEntry: promoted });
    }
    const retryPath = route(pathname, /^\/api\/tasks\/([^/]+)\/retry$/);
    if (req.method === "POST" && retryPath) {
      await body(req);
      const taskId = requireSafeParam(retryPath[1]);
      let limitExceededMsg: string | null = null;
      let missionId = "mission-none";
      await store.change(s => {
        const t = s.tasks.find(t => t.id === taskId);
        if (!t || !["failed", "interrupted", "cancelled"].includes(t.status)) throw new Error("No es posible reintentar esta tarea");
        missionId = t.missionId;
        const currentAttempt = t.attempt ?? 1;
        const maxAttempts = t.maxAttempts ?? 3;
        if (currentAttempt >= maxAttempts) {
          limitExceededMsg = `Límite de reintentos excedido (${currentAttempt}/${maxAttempts} intentos). Se requiere intervención del operador.`;
          return;
        }
        t.attempt = currentAttempt + 1;
        t.status = "pending";
        t.error = null;
        t.finishedAt = null;
        store.event(s, "task.retry", `Tarea habilitada para reintento (intento ${t.attempt}/${maxAttempts}): ${t.title}`, t.id);
      });
      if (limitExceededMsg) {
        void store.securityAudit.logEvent({
          missionId,
          taskId,
          providerId: "system",
          action: "command.execute",
          policyApplied: "RETRY_LIMIT_GATE",
          decision: "DENY",
          reason: limitExceededMsg,
          details: { taskId }
        });
        return send(res, 400, { error: limitExceededMsg, maxAttemptsExceeded: true });
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET") {
      const files: Record<string, [string, string]> = {
        "/": ["index.html", "text/html; charset=utf-8"],
        "/styles.css": ["styles.css", "text/css; charset=utf-8"],
        "/app.js": ["app.js", "text/javascript; charset=utf-8"]
      };
      const target = files[pathname];
      if (target) return send(res, 200, await readFile(join(root, "public", target[0]), "utf8"), target[1]);
    }
    return send(res, 404, { error: "No encontrado" });
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : "Error desconocido";
    return send(res, message.includes("ENOENT") ? 404 : 400, { error: message });
  }
});
server.listen(port, hostname, () => {
  console.log(`\nGrossie v0.1 - http://${hostname}:${port}`);
  console.log("Modo local, sin ejecución automática de modelos. Ctrl+C para salir.\n");
});
