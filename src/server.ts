import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Store } from "./store.ts";
import { planMission, canStart } from "./planner.ts";
import { cancelTask, executeCodex, isRunning } from "./runner.ts";
import { CodexAdapter } from "./adapters/codex.ts";
import { resolveCliCommand } from "./adapters/command-resolver.ts";
import { buildSafeCodexEnv, terminateProcessTree, validateProjectWorkspace } from "./adapters/process-utils.ts";
import { isSafeIdentifier } from "./handoff.ts";

const here = fileURLToPath(new URL("..", import.meta.url));
const root = resolve(here);
const port = Number(process.env.GROSSIE_PORT || 3434);
const hostname = "127.0.0.1"; // No exponer el prototipo en la red
const home = resolve(process.env.GROSSIE_HOME || join(root, ".grossie"));
const store = new Store(home, root);
const codexAdapter = new CodexAdapter({ logDir: join(home, "logs") });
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

async function probe(cmd: string): Promise<string> {
  const resolved = await resolveCliCommand(cmd, process.env);
  if (resolved.state === "missing") return "no_detectado";
  if (resolved.state !== "executable" || !resolved.command) return "instalado";
  return await new Promise(resolveProbe => {
    const child = spawn(resolved.command as string, [...resolved.prefixArgs, "--version"], {
      windowsHide: true,
      shell: false,
      env: buildSafeCodexEnv(process.env),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let data = "";
    const timer = setTimeout(() => { void terminateProcessTree(child); }, 6000);
    child.stdout.on("data", b => { data += b.toString().slice(0, 200); });
    child.on("error", () => { clearTimeout(timer); resolveProbe("instalado"); });
    child.on("close", code => { clearTimeout(timer); resolveProbe(code === 0 ? data.trim().slice(0, 100) || "instalado" : "instalado"); });
  });
}

const server = createServer(async (req, res) => {
  const pathname = new URL(req.url || "/", `http://${hostname}:${port}`).pathname;
  try {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${hostname}:${port}` && origin !== `http://localhost:${port}`) return send(res, 403, { error: "Origen no autorizado" });
    if (req.method === "GET" && pathname === "/api/state") return send(res, 200, store.snapshot());
    if (req.method === "GET" && pathname === "/api/providers") {
      const [codexHealth, codexQuota, opencodeInstalled] = await Promise.all([
        codexAdapter.health(),
        codexAdapter.quota(),
        probe("opencode")
      ]);
      return send(res, 200, {
        codex: {
          installed: codexHealth.installed ? (codexHealth.version || "instalado") : "no_detectado",
          installedBool: codexHealth.installed,
          cliState: codexHealth.cliState ?? null,
          authenticated: codexHealth.authenticated,
          message: codexHealth.message,
          quota: codexQuota.remaining,
          quotaSource: codexQuota.confidence === "unknown" ? "unavailable" : (codexQuota.source || "unknown")
        },
        opencode: { installed: opencodeInstalled, quota: null, quotaSource: "unavailable" },
        google: { installed: "no_integrado", quota: null, quotaSource: "unavailable" }
      });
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
      await store.change(s => {
        s.missions.unshift({ id, projectId, objective, createdAt: new Date().toISOString() });
        s.tasks.push(...planMission(id, objective));
        store.event(s, "mission.created", `Misión planificada: ${objective.slice(0, 90)}`);
      });
      return send(res, 201, { id });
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
      if (!task || task.engine !== "codex" || !canStart(task, s.tasks) || isRunning(taskId) || launchInProgress.has(taskId)) throw new Error("La tarea no está disponible para ejecutar");
      launchInProgress.add(taskId);
      // La ejecución se inicia solo mediante este clic explícito del usuario.
      void executeCodex(store, taskId, codexAdapter).catch(async e => {
        await store.change(s => {
          const t = s.tasks.find(t => t.id === taskId);
          if (t && t.status === "running") { t.status = "failed"; t.error = String(e.message || e).slice(0, 700); t.finishedAt = new Date().toISOString(); }
          store.event(s, "task.failed", `Error al iniciar Codex: ${String(e.message || e).slice(0, 130)}`, taskId);
        });
      }).finally(() => { launchInProgress.delete(taskId); });
      return send(res, 202, { accepted: true, taskId });
    }
    const cancelPath = route(pathname, /^\/api\/tasks\/([^/]+)\/cancel$/);
    if (req.method === "POST" && cancelPath) {
      await body(req);
      const taskId = requireSafeParam(cancelPath[1]);
      const cancelled = await cancelTask(taskId, "Cancelado por el usuario desde API");
      if (!cancelled) throw new Error("La tarea no está en ejecución");
      return send(res, 200, { ok: true });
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
      // Política de fallo seguro (M-3 / dependencia GROS-20): no simular identidad humana ni auto-aprobar en HTTP.
      return send(res, 403, {
        ok: false,
        status: "pending",
        approvalId: pendingApproval.id,
        error: "Promoción bloqueada por política de fallo seguro: se requiere autenticación y aprobación humana verificable (dependencia GROS-20). La solicitud quedó en estado pending."
      });
    }
    const retryPath = route(pathname, /^\/api\/tasks\/([^/]+)\/retry$/);
    if (req.method === "POST" && retryPath) {
      await body(req);
      const taskId = requireSafeParam(retryPath[1]);
      await store.change(s => {
        const t = s.tasks.find(t => t.id === taskId);
        if (!t || !["failed", "interrupted"].includes(t.status)) throw new Error("No es posible reintentar esta tarea");
        t.status = "pending"; t.error = null; t.finishedAt = null;
        store.event(s, "task.retry", `Tarea habilitada para reintento: ${t.title}`, t.id);
      });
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
