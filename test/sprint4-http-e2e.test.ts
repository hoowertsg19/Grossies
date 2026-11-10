import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { Store } from "../src/store.ts";
import { planMission, canStart } from "../src/planner.ts";
import { cancelTask, executeTask, isRunning } from "../src/runner.ts";
import { ProviderRegistry } from "../src/providers/provider-registry.ts";
import type { OperatorPreferences } from "../src/router/senior-router.ts";
import { validateProjectWorkspace } from "../src/adapters/process-utils.ts";
import { isSafeIdentifier } from "../src/handoff.ts";
import type { ProviderAdapter, ExecutionEvent, ExecutionInput, ProviderHealth, QuotaSnapshot } from "../src/contracts/provider.ts";
import { createUnknownQuota } from "../src/contracts/validators.ts";

/** Adaptador sintético para el servidor HTTP de pruebas */
class HttpTestAdapter implements ProviderAdapter {
  readonly id: "codex" | "opencode";
  executeCalls = 0;
  cancelCalls = 0;

  constructor(id: "codex" | "opencode") {
    this.id = id;
  }

  async health(): Promise<ProviderHealth> {
    return {
      providerId: this.id,
      installed: true,
      authenticated: true,
      version: `${this.id}-sprint4-test`,
      cliState: "executable",
      message: `${this.id} listo para pruebas E2E`,
      checkedAt: new Date().toISOString()
    };
  }

  async capabilities() {
    return {
      providerId: this.id,
      models: [`${this.id}-model`],
      readOnlyByDefault: true,
      supportsSandbox: true,
      supportsStreaming: true,
      supportsCancellation: true,
      supportsWorktreeIsolation: true
    };
  }

  async quota(): Promise<QuotaSnapshot> {
    return createUnknownQuota(this.id);
  }

  async *execute(input: ExecutionInput, signal?: AbortSignal): AsyncIterable<ExecutionEvent> {
    this.executeCalls++;
    yield {
      id: randomUUID(),
      runId: input.runId,
      taskId: input.taskId,
      missionId: input.missionId,
      providerId: this.id,
      requestedModel: input.requestedModel,
      effectiveModel: `${this.id}-verified-model`,
      modelVerified: true,
      kind: "run.started",
      timestamp: new Date().toISOString(),
      message: "Iniciando ejecución sintética"
    };

    if (signal?.aborted) {
      yield {
        id: randomUUID(),
        runId: input.runId,
        taskId: input.taskId,
        missionId: input.missionId,
        providerId: this.id,
        requestedModel: input.requestedModel,
        effectiveModel: `${this.id}-verified-model`,
        modelVerified: true,
        kind: "run.cancelled",
        timestamp: new Date().toISOString(),
        message: "Cancelado"
      };
      return;
    }

    yield {
      id: randomUUID(),
      runId: input.runId,
      taskId: input.taskId,
      missionId: input.missionId,
      providerId: this.id,
      requestedModel: input.requestedModel,
      effectiveModel: `${this.id}-verified-model`,
      modelVerified: true,
      kind: "run.completed",
      timestamp: new Date().toISOString(),
      message: "Finalizado con éxito",
      finalOutput: `Salida generada para ${input.goal}`
    };
  }

  async cancel(_runId: string): Promise<void> {
    this.cancelCalls++;
  }
}

/** Construye una instancia del servidor HTTP Grossie conectada al Store de pruebas */
function createTestServer(store: Store, rootDir: string, codexAdapter: ProviderAdapter, openCodeAdapter: ProviderAdapter): Server {
  const providerRegistry = new ProviderRegistry({
    codexAdapter,
    openCodeAdapter,
    store,
    ttlMs: 0
  });

  const launchInProgress = new Set<string>();

  function send(res: any, code: number, value: unknown, type = "application/json; charset=utf-8") {
    res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(typeof value === "string" ? value : JSON.stringify(value));
  }

  async function body(req: any): Promise<Record<string, unknown>> {
    let text = "";
    for await (const data of req) text += data.toString();
    if (!text) return {};
    return JSON.parse(text);
  }

  const route = (path: string, pattern: RegExp) => path.match(pattern);
  function requireSafeParam(raw: string): string {
    const decoded = decodeURIComponent(raw);
    if (!isSafeIdentifier(decoded)) throw new Error("Identificador inválido");
    return decoded;
  }

  return createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://127.0.0.1:3434").pathname;
    try {
      if (req.method === "GET" && pathname === "/api/state") {
        return send(res, 200, store.snapshot());
      }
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
      if (req.method === "POST" && pathname === "/api/projects") {
        const data = await body(req);
        const name = String(data.name || "").trim();
        const rawWorkspace = String(data.workspace || "").trim();
        const wsCheck = await validateProjectWorkspace(rawWorkspace);
        if (!wsCheck.valid) throw new Error(wsCheck.reason || "Workspace inválido");
        const id = randomUUID();
        await store.change(s => {
          s.projects.push({ id, name, workspace: wsCheck.resolvedPath, memory: "", createdAt: new Date().toISOString() });
        });
        return send(res, 201, { id });
      }
      if (req.method === "POST" && pathname === "/api/missions") {
        const data = await body(req);
        const objective = String(data.objective || "").trim();
        const projectId = String(data.projectId || "");
        if (!store.snapshot().projects.some(p => p.id === projectId)) throw new Error("Proyecto inexistente");
        const id = randomUUID();
        const preferences = (data.preferences && typeof data.preferences === "object") ? data.preferences as OperatorPreferences : undefined;
        const statuses = await providerRegistry.getAllStatuses();
        const planned = planMission(id, objective, {
          preferences,
          providerStatuses: statuses,
          enableOpenCodeExecution: Boolean(preferences?.enableOpenCodeExecution || preferences?.preferredProvider === "opencode")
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
        });
        return send(res, 201, { id, tasksCount: planned.length });
      }
      const verifPath = route(pathname, /^\/api\/missions\/([^/]+)\/verification$/);
      if (req.method === "GET" && verifPath) {
        const missionId = requireSafeParam(verifPath[1]);
        const s = store.snapshot();
        const results = (s.verificationResults ?? []).filter(v => v.missionId === missionId);
        if (results.length === 0) return send(res, 404, { error: "No hay resultados de verificación" });
        return send(res, 200, { latest: results[results.length - 1], all: results });
      }
      const checkpointPath = route(pathname, /^\/api\/missions\/([^/]+)\/checkpoint$/);
      if (req.method === "GET" && checkpointPath) {
        const missionId = requireSafeParam(checkpointPath[1]);
        const cp = await store.getLatestCheckpoint(missionId);
        if (!cp) return send(res, 404, { error: "No hay checkpoint" });
        return send(res, 200, cp);
      }
      if (req.method === "POST" && checkpointPath) {
        const missionId = requireSafeParam(checkpointPath[1]);
        const cp = await store.createCheckpointForMission(missionId);
        return send(res, 201, cp);
      }
      const handoffPath = route(pathname, /^\/api\/missions\/([^/]+)\/handoff$/);
      if (req.method === "GET" && handoffPath) {
        const missionId = requireSafeParam(handoffPath[1]);
        const cp = await store.getLatestCheckpoint(missionId);
        if (!cp) return send(res, 404, { error: "No hay checkpoints" });
        const md = await store.exportCheckpointMarkdown(cp.id);
        return send(res, 200, md, "text/markdown; charset=utf-8");
      }
      const runPath = route(pathname, /^\/api\/tasks\/([^/]+)\/run$/);
      if (req.method === "POST" && runPath) {
        const taskId = requireSafeParam(runPath[1]);
        const s = store.snapshot();
        const task = s.tasks.find(t => t.id === taskId);
        if (!task) throw new Error("Tarea inexistente");
        if (task.status === "awaiting-approval" || (task.routingDecision?.requiresApproval && !((s.approvals ?? []).some(a => a.taskId === taskId && a.status === "approved")))) {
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
        void executeTask(store, taskId, { codex: codexAdapter, opencode: openCodeAdapter }).finally(() => {
          launchInProgress.delete(taskId);
        });
        return send(res, 202, { accepted: true, taskId });
      }
      const cancelPath = route(pathname, /^\/api\/tasks\/([^/]+)\/cancel$/);
      if (req.method === "POST" && cancelPath) {
        const taskId = requireSafeParam(cancelPath[1]);
        const cancelled = await cancelTask(taskId, "Cancelado");
        if (!cancelled) {
          await store.change(s => {
            const t = s.tasks.find(x => x.id === taskId);
            if (t) t.status = "interrupted";
          });
        }
        return send(res, 200, { ok: true, taskId });
      }
      const retryPath = route(pathname, /^\/api\/tasks\/([^/]+)\/retry$/);
      if (req.method === "POST" && retryPath) {
        const taskId = requireSafeParam(retryPath[1]);
        let limitExceededMsg: string | null = null;
        await store.change(s => {
          const t = s.tasks.find(x => x.id === taskId);
          if (!t || !["failed", "interrupted", "cancelled"].includes(t.status)) throw new Error("No es posible reintentar");
          const current = t.attempt ?? 1;
          const max = t.maxAttempts ?? 3;
          if (current >= max) {
            limitExceededMsg = `Límite de reintentos excedido (${current}/${max})`;
            return;
          }
          t.attempt = current + 1;
          t.status = "pending";
          t.error = null;
        });
        if (limitExceededMsg) return send(res, 400, { error: limitExceededMsg, maxAttemptsExceeded: true });
        return send(res, 200, { ok: true });
      }
      if (req.method === "GET") {
        const files: Record<string, [string, string]> = {
          "/": ["index.html", "text/html; charset=utf-8"],
          "/styles.css": ["styles.css", "text/css; charset=utf-8"],
          "/app.js": ["app.js", "text/javascript; charset=utf-8"]
        };
        const target = files[pathname];
        if (target) return send(res, 200, await readFile(join(rootDir, "public", target[0]), "utf8"), target[1]);
      }
      return send(res, 404, { error: "No encontrado" });
    } catch (e: any) {
      return send(res, 400, { error: e.message || "Error" });
    }
  });
}

test("GROS-HTTP.1: Flujo E2E completo vía HTTP (crear misión con Router, auditar, ejecutar, cancelar, reintentar, verificar y persistir)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-http-e2e-"));
  const here = fileURLToPath(new URL("..", import.meta.url));
  const rootDir = resolve(here);

  const codex = new HttpTestAdapter("codex");
  const opencode = new HttpTestAdapter("opencode");

  const store = new Store(dir, dir);
  await store.init();

  const server = createTestServer(store, rootDir, codex, opencode);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Validar entrega de HTML de la UI con todos los elementos requeridos por GROS-19
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("ROUTER SENIOR V1"), "El formulario de misión con Router debe estar en el HTML");
    assert.ok(html.includes("Checkpoints & QA"), "La pestaña de Checkpoints & QA debe estar en el HTML");
    assert.ok(html.includes("missionProviderPref"), "Selector de preferencia de proveedor presente");
    assert.ok(html.includes("missionRiskTier"), "Selector de nivel de riesgo presente");
    assert.ok(html.includes("enableOpenCodeExec"), "Checkbox de ejecución en OpenCode presente");

    // 2. Validar CSS y JS entregados
    const cssRes = await fetch(`${baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);
    const css = await cssRes.text();
    assert.ok(css.includes(".badge-agent"), "Estilos de badges para Agentes presentes");
    assert.ok(css.includes(".badge-provider"), "Estilos de badges para Motores presentes");
    assert.ok(css.includes(".task-rationale"), "Estilos de explicación de decisión del Router presentes");

    // 3. Consultar /api/providers y confirmar cuotas N/D sin invención
    const provRes = await fetch(`${baseUrl}/api/providers`);
    assert.equal(provRes.status, 200);
    const provData: any = await provRes.json();
    assert.equal(provData.codex.quotaDisplayText, "N/D", "Cuota de Codex debe reportar N/D");
    assert.equal(provData.opencode.quotaDisplayText, "N/D", "Cuota de OpenCode debe reportar N/D");
    assert.equal(provData.google.quotaDisplayText, "N/D", "Cuota de Google debe reportar N/D");

    // 4. Crear misión con preferencias específicas del operador (preferir OpenCode, riesgo medio)
    const missionRes = await fetch(`${baseUrl}/api/missions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId: "grossie",
        objective: "Desarrollar módulo de autenticación con TypeScript y pruebas",
        preferences: {
          preferredProvider: "opencode",
          riskTier: "medium",
          enableOpenCodeExecution: true
        }
      })
    });
    assert.equal(missionRes.status, 201);
    const missionData: any = await missionRes.json();
    assert.ok(missionData.id);
    assert.equal(missionData.tasksCount, 4);

    // 5. Consultar /api/state y verificar decisiones deterministas del Router Senior
    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const state: any = await stateRes.json();
    const plannedTasks = state.tasks.filter((t: any) => t.missionId === missionData.id);
    assert.equal(plannedTasks.length, 4);

    const implementer = plannedTasks.find((t: any) => t.agentId === "copilot");
    assert.ok(implementer);
    assert.equal(implementer.engine, "opencode", "La preferencia y habilitación de OpenCode debe aplicarse al implementador");
    assert.ok(implementer.routingDecision, "Debe incluir routingDecision");
    assert.ok(implementer.selectionReason.includes("OPENCODE"), "La justificación debe explicar la selección de OpenCode");

    // 6. Probar ejecución de la primera tarea habilitada (Scout)
    const scout = plannedTasks[0];
    const runRes = await fetch(`${baseUrl}/api/tasks/${scout.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    assert.equal(runRes.status, 202);

    // Esperar a que la ejecución sintética finalice
    await new Promise(r => setTimeout(r, 60));
    const postRunState: any = await (await fetch(`${baseUrl}/api/state`)).json();
    const finishedScout = postRunState.tasks.find((t: any) => t.id === scout.id);
    assert.equal(finishedScout.status, "completed");
    assert.ok(finishedScout.output.includes("Salida generada"));

    // 7. Probar misión con riesgo crítico y verificación de bloqueo de ejecución
    const critMissionRes = await fetch(`${baseUrl}/api/missions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        projectId: "grossie",
        objective: "Eliminar registros y formatear particiones de datos obsoletos",
        preferences: { riskTier: "critical" }
      })
    });
    assert.equal(critMissionRes.status, 201);
    const critMission: any = await critMissionRes.json();

    const critState: any = await (await fetch(`${baseUrl}/api/state`)).json();
    const critTasks = critState.tasks.filter((t: any) => t.missionId === critMission.id);
    const firstCritTask = critTasks[0];
    assert.equal(firstCritTask.status, "awaiting-approval", "Una tarea clasificada como crítica debe nacer en awaiting-approval");

    // Intento de ejecución no autorizada debe ser rechazado
    const blockedRunRes = await fetch(`${baseUrl}/api/tasks/${firstCritTask.id}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    assert.equal(blockedRunRes.status, 400);
    const blockedError: any = await blockedRunRes.json();
    assert.match(blockedError.error, /requiere aprobación humana/);

    // 8. Probar cancelación inmediata
    // Habilitar la tarea manualmente para probar cancelación
    await store.change(s => {
      const t = s.tasks.find(x => x.id === firstCritTask.id)!;
      t.status = "running";
    });
    const cancelRes = await fetch(`${baseUrl}/api/tasks/${firstCritTask.id}/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    assert.equal(cancelRes.status, 200);
    const cancelState: any = await (await fetch(`${baseUrl}/api/state`)).json();
    assert.equal(cancelState.tasks.find((t: any) => t.id === firstCritTask.id).status, "interrupted");

    // 9. Probar reintentos y límite máximo de reintentos
    const retry1 = await fetch(`${baseUrl}/api/tasks/${firstCritTask.id}/retry`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(retry1.status, 200); // Intento 2

    // Marcar como failed para simular reintento adicional
    await store.change(s => { s.tasks.find(x => x.id === firstCritTask.id)!.status = "failed"; });
    const retry2 = await fetch(`${baseUrl}/api/tasks/${firstCritTask.id}/retry`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(retry2.status, 200); // Intento 3

    // Tercer reintento excede el límite
    await store.change(s => { s.tasks.find(x => x.id === firstCritTask.id)!.status = "failed"; });
    const retryExceeded = await fetch(`${baseUrl}/api/tasks/${firstCritTask.id}/retry`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(retryExceeded.status, 400);
    const retryErr: any = await retryExceeded.json();
    assert.equal(retryErr.maxAttemptsExceeded, true);

    // 10. Probar consulta de verificación formal
    const verif404 = await fetch(`${baseUrl}/api/missions/${missionData.id}/verification`);
    assert.equal(verif404.status, 404);

    // Registrar verificación y consultar
    await store.recordVerificationResult({
      missionId: missionData.id,
      taskId: scout.id,
      runId: randomUUID(),
      checks: [{
        kind: "unit-test",
        command: "node --test",
        passed: true,
        exitCode: 0,
        durationMs: 120,
        summary: "10 tests PASS"
      }]
    });

    const verif200 = await fetch(`${baseUrl}/api/missions/${missionData.id}/verification`);
    assert.equal(verif200.status, 200);
    const verifData: any = await verif200.json();
    assert.equal(verifData.latest.passed, true);
    assert.equal(verifData.latest.checks[0].exitCode, 0);

    // 11. Probar generación y exportación de Checkpoint
    const cpCreateRes = await fetch(`${baseUrl}/api/missions/${missionData.id}/checkpoint`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    assert.equal(cpCreateRes.status, 201);
    const cpData: any = await cpCreateRes.json();
    assert.ok(cpData.id);

    const cpGetRes = await fetch(`${baseUrl}/api/missions/${missionData.id}/checkpoint`);
    assert.equal(cpGetRes.status, 200);

    const handoffRes = await fetch(`${baseUrl}/api/missions/${missionData.id}/handoff?format=markdown`);
    assert.equal(handoffRes.status, 200);
    const md = await handoffRes.text();
    assert.ok(md.includes(missionData.id));

    // 12. Validar que el sondeo no altera el estado ni dispara llamadas de modelos
    const codexCallsBefore = codex.executeCalls;
    const openCodeCallsBefore = opencode.executeCalls;
    for (let i = 0; i < 15; i++) {
      await fetch(`${baseUrl}/api/state`);
      await fetch(`${baseUrl}/api/providers`);
    }
    assert.equal(codex.executeCalls, codexCallsBefore, "El sondeo pasivo nunca debe llamar a execute() de Codex");
    assert.equal(opencode.executeCalls, openCodeCallsBefore, "El sondeo pasivo nunca debe llamar a execute() de OpenCode");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
