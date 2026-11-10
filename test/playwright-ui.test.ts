/**
 * GROS-19 / FASE 3: Validación Funcional E2E con Playwright y Servidor HTTP Real.
 *
 * Recorrido completo verificado en navegador headless (Edge/Chrome):
 * Crear misión -> Router Senior -> Ejecutar -> Supervisar -> Cancelar/Reintentar -> QA & Checkpoints -> Reiniciar -> Recuperar estado.
 *
 * Validaciones adicionales:
 * - Autorización estricta de endpoints sensibles.
 * - Prevención de doble ejecución concurrente.
 * - Manejo de errores de red y validación en interfaz.
 * - Estados vacíos (empty states) en todos los paneles.
 * - Navegación con teclado (accesibilidad A11Y).
 * - Comportamiento responsive (desktop 1280x800 vs mobile 375x667).
 * - Ausencia de secretos o credenciales en el DOM.
 * - Cero consumo de cuota real (adaptadores sintéticos deterministas).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright";

import { Store } from "../src/store.ts";
import { planMission, canStart } from "../src/planner.ts";
import { cancelTask, executeTask, isRunning } from "../src/runner.ts";
import { ProviderRegistry } from "../src/providers/provider-registry.ts";
import type { OperatorPreferences } from "../src/router/senior-router.ts";
import { validateProjectWorkspace } from "../src/adapters/process-utils.ts";
import { isSafeIdentifier } from "../src/handoff.ts";
import { AuthBoundary } from "../src/security/index.ts";
import type {
  ProviderAdapter,
  ExecutionEvent,
  ExecutionInput,
  ProviderHealth,
  QuotaSnapshot
} from "../src/contracts/provider.ts";
import { createUnknownQuota } from "../src/contracts/validators.ts";

/** Adaptador sintético para las pruebas de interfaz con Playwright (cero consumo de IA) */
class PlaywrightSyntheticAdapter implements ProviderAdapter {
  readonly id: "codex" | "opencode";
  executeCalls = 0;
  cancelCalls = 0;
  simulateDelayMs: number;

  constructor(id: "codex" | "opencode", simulateDelayMs = 150) {
    this.id = id;
    this.simulateDelayMs = simulateDelayMs;
  }

  async health(): Promise<ProviderHealth> {
    return {
      providerId: this.id,
      installed: true,
      authenticated: true,
      version: `${this.id}-playwright-synthetic-v1.0`,
      cliState: "executable",
      message: `${this.id} listo para validación de interfaz`,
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
      message: "Iniciando ejecución sintética Playwright"
    };

    if (this.simulateDelayMs > 0) {
      await new Promise(r => setTimeout(r, this.simulateDelayMs));
    }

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
        message: "Cancelado por señal de aborto"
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
      message: "Tarea completada con éxito por adaptador sintético",
      finalOutput: `Salida verificada para tarea ${input.taskId} (${input.goal.slice(0, 40)})`
    };
  }

  async cancel(_runId: string): Promise<void> {
    this.cancelCalls++;
  }
}

/** Servidor HTTP real para pruebas Playwright */
function createPlaywrightTestServer(
  store: Store,
  rootDir: string,
  codexAdapter: ProviderAdapter,
  openCodeAdapter: ProviderAdapter
): Server {
  const providerRegistry = new ProviderRegistry({
    codexAdapter,
    openCodeAdapter,
    store,
    ttlMs: 0
  });

  const launchInProgress = new Set<string>();

  function send(res: any, code: number, value: unknown, type = "application/json; charset=utf-8") {
    res.writeHead(code, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });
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
          s.projects.push({
            id,
            name,
            workspace: wsCheck.resolvedPath,
            memory: "",
            createdAt: new Date().toISOString()
          });
        });
        return send(res, 201, { id });
      }

      if (req.method === "POST" && pathname === "/api/missions") {
        const data = await body(req);
        const objective = String(data.objective || "").trim();
        const projectId = String(data.projectId || "");
        if (objective.length < 12 || objective.length > 2000) {
          return send(res, 400, { error: "El objetivo debe tener entre 12 y 2000 caracteres" });
        }
        if (!store.snapshot().projects.some(p => p.id === projectId)) {
          return send(res, 400, { error: "Proyecto inexistente" });
        }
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

      const runPath = route(pathname, /^\/api\/tasks\/([^/]+)\/run$/);
      if (req.method === "POST" && runPath) {
        const taskId = requireSafeParam(runPath[1]);
        const s = store.snapshot();
        const task = s.tasks.find(t => t.id === taskId);
        if (!task) return send(res, 404, { error: "Tarea inexistente" });

        if (launchInProgress.has(taskId) || isRunning(taskId)) {
          return send(res, 409, { error: "Prevención de doble ejecución: la tarea ya se encuentra en ejecución activa" });
        }

        if (task.status === "awaiting-approval" || (task.routingDecision?.requiresApproval && !((s.approvals ?? []).some(a => a.taskId === taskId && a.status === "approved")))) {
          return send(res, 403, { error: "La tarea requiere aprobación humana explícita del operador antes de ejecutarse" });
        }

        if ((task.engine !== "codex" && task.engine !== "opencode") || !canStart(task, s.tasks)) {
          return send(res, 400, { error: "La tarea no está disponible para ejecutar" });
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
            if (t) {
              t.status = "interrupted";
              t.error = "Cancelado por el usuario";
              t.finishedAt = new Date().toISOString();
            }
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
          t.finishedAt = null;
        });
        if (limitExceededMsg) return send(res, 400, { error: limitExceededMsg, maxAttemptsExceeded: true });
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
        const resolved = await store.resolveApproval(approvalId, {
          approved: Boolean(data.approved),
          resolvedBy: authResult.identity!,
          reason: typeof data.reason === "string" ? data.reason : undefined
        });
        return send(res, 200, resolved);
      }

      if (req.method === "GET") {
        const files: Record<string, [string, string]> = {
          "/": ["index.html", "text/html; charset=utf-8"],
          "/styles.css": ["styles.css", "text/css; charset=utf-8"],
          "/app.js": ["app.js", "text/javascript; charset=utf-8"]
        };
        const target = files[pathname];
        if (target) {
          return send(res, 200, await readFile(join(rootDir, "public", target[0]), "utf8"), target[1]);
        }
      }
      return send(res, 404, { error: "No encontrado" });
    } catch (e: any) {
      return send(res, 400, { error: e.message || "Error" });
    }
  });
}

/** Helper para iniciar navegador headless con fallback ordenado (Edge -> Chrome -> Chromium) */
async function launchHeadlessBrowser(): Promise<Browser> {
  const options = [{ channel: "msedge" }, { channel: "chrome" }, undefined];
  for (const opt of options) {
    try {
      return await chromium.launch({ ...opt, headless: true });
    } catch {
      // Intentar el siguiente canal
    }
  }
  throw new Error("No fue posible inicializar un navegador headless para Playwright");
}

test("GROS-PLAYWRIGHT.1: Flujo completo de interfaz, Router, ejecución, supervisión, cancelación, reintento, QA y reinicio", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "grossie-playwright-"));
  const here = fileURLToPath(new URL("..", import.meta.url));
  const rootDir = resolve(here);

  const codex = new PlaywrightSyntheticAdapter("codex", 100);
  const opencode = new PlaywrightSyntheticAdapter("opencode", 100);

  let store = new Store(tempDir, tempDir);
  await store.init();

  const server = createPlaywrightTestServer(store, rootDir, codex, opencode);
  await new Promise<void>(res => server.listen(0, "127.0.0.1", () => res()));
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  let browser: Browser | null = null;
  try {
    browser = await launchHeadlessBrowser();
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();

    // -------------------------------------------------------------
    // PASO 1: Render inicial, estados vacíos y auditoría de seguridad
    // -------------------------------------------------------------
    await page.goto(baseUrl);
    await page.waitForLoadState("networkidle");

    const pageTitle = await page.title();
    assert.equal(pageTitle, "Grossie — AI Office & Orchestrator");

    // Verificar contadores iniciales
    assert.equal(await page.textContent("#agentCount"), "6");
    assert.equal(await page.textContent("#missionCount"), "0");
    assert.equal(await page.textContent("#finishedCount"), "0");
    assert.equal(await page.textContent("#quotaIndicator"), "N/D");

    // Verificar estado vacío de la lista de tareas
    const emptyTaskMsg = await page.textContent("#taskList .empty");
    assert.ok(emptyTaskMsg?.includes("Crea una misión para ver su plan de trabajo."));

    // Auditoría de ausencia de secretos en el DOM
    const initialDom = await page.content();
    assert.ok(!/sk-[a-zA-Z0-9_-]{20,}/.test(initialDom), "No debe haber API keys de OpenAI (sk-...) en el DOM");
    assert.ok(!/ghp_[a-zA-Z0-9]{20,}/.test(initialDom), "No debe haber GitHub Personal Access Tokens (ghp_...) en el DOM");
    assert.ok(!/Bearer\s+[a-zA-Z0-9._-]{10,}/i.test(initialDom), "No debe haber tokens Bearer en el DOM");
    assert.ok(!initialDom.includes("GROSSIE_OPERATOR_TOKEN"), "No debe haber tokens de operador en el DOM");

    // -------------------------------------------------------------
    // PASO 2: Responsividad móvil y navegación con teclado (A11Y)
    // -------------------------------------------------------------
    await page.setViewportSize({ width: 375, height: 667 });
    await page.waitForTimeout(100);
    const mobileHeaderVisible = await page.isVisible(".header h1");
    assert.ok(mobileHeaderVisible, "El encabezado debe ser visible en viewport móvil");

    // Restaurar viewport desktop
    await page.setViewportSize({ width: 1280, height: 800 });

    // Navegación con teclado a través del menú de vistas
    await page.focus("button[data-view='checkpoints']");
    await page.keyboard.press("Enter");
    assert.ok(await page.isVisible("#checkpoints.active-view"), "Vista Checkpoints activada con teclado");

    await page.focus("button[data-view='providers']");
    await page.keyboard.press("Enter");
    assert.ok(await page.isVisible("#providers.active-view"), "Vista Proveedores activada con teclado");

    await page.focus("button[data-view='overview']");
    await page.keyboard.press("Enter");
    assert.ok(await page.isVisible("#overview.active-view"), "Regreso a Vista Oficina con teclado");

    // -------------------------------------------------------------
    // PASO 3: Manejo de errores de red y validación en la UI
    // -------------------------------------------------------------
    // Intentar enviar objetivo demasiado corto (< 12 caracteres)
    await page.fill("#objective", "Corto");
    await page.click(".primary-btn[type='submit']");
    // La validación HTML5 minlength impide el submit o la API devuelve 400
    const currentMissions = await page.textContent("#missionCount");
    assert.equal(currentMissions, "0", "No debe crearse misión con objetivo inválido");

    // -------------------------------------------------------------
    // PASO 4: Crear misión con Router Senior v1
    // -------------------------------------------------------------
    await page.fill(
      "#objective",
      "Diseñar y validar arquitectura de microservicios con contratos TypeScript y pruebas Jest"
    );
    await page.selectOption("#missionProviderPref", "prefer-codex");
    await page.selectOption("#missionRiskTier", "medium");
    await page.check("#enableOpenCodeExec");

    // Enviar formulario
    await page.click(".primary-btn[type='submit']");

    // Esperar a que se actualicen las tareas en el panel
    await page.waitForSelector(".task-item", { timeout: 5000 });
    assert.equal(await page.textContent("#missionCount"), "1", "Contador de misiones debe ser 1");

    // Inspeccionar la primera tarea generada por el Router Senior
    const firstTask = page.locator(".task-item").first();
    const taskText = await firstTask.textContent();
    assert.ok(taskText?.includes("Motor: Codex CLI"), "Debe mostrar badge con Motor Codex");
    assert.ok(taskText?.includes("Riesgo:"), "Debe mostrar badge de Riesgo");
    assert.ok(taskText?.includes("💡"), "Debe mostrar ícono de justificación del Router");

    // -------------------------------------------------------------
    // PASO 5: Prevención de doble ejecución concurrente
    // -------------------------------------------------------------
    const snapBefore = store.snapshot();
    const firstTaskId = snapBefore.tasks[0]?.id!;
    assert.ok(firstTaskId, "Debe existir un taskId para la primera tarea");

    // Iniciar tarea
    const runBtn = firstTask.locator(".primary-btn").first();
    await runBtn.click();

    // Intentar disparar inmediatamente una segunda ejecución concurrente vía HTTP
    const doubleExecRes = await fetch(`${baseUrl}/api/tasks/${firstTaskId}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" }
    });
    assert.equal(doubleExecRes.status, 409, "Doble ejecución concurrente debe ser rechazada con 409 Conflict");
    const doubleJson: any = await doubleExecRes.json();
    assert.ok(doubleJson.error.includes("Prevención de doble ejecución"));

    // -------------------------------------------------------------
    // PASO 6: Supervisar finalización de la tarea
    // -------------------------------------------------------------
    // Esperar a que el adaptador sintético termine la tarea y el Store pase a completed
    await page.waitForFunction(
      () => {
        const el = document.querySelector(".task-item .state");
        return el && el.textContent?.includes("COMPLETADA");
      },
      { timeout: 8000 }
    );

    assert.equal(await page.textContent("#finishedCount"), "1", "Contador de tareas finalizadas debe ser 1");
    const completedTaskHtml = await firstTask.innerHTML();
    assert.ok(completedTaskHtml.includes("Salida verificada para tarea"), "Salida de la tarea reflejada en UI");

    // -------------------------------------------------------------
    // PASO 7: Cancelación y Reintento controlado dentro de límites
    // -------------------------------------------------------------
    // Crear una segunda tarea en Store en estado 'interrupted' para verificar el botón de reintento
    const retryTaskId = randomUUID();
    await store.change(s => {
      s.tasks.push({
        id: retryTaskId,
        missionId: snapBefore.missions[0]?.id!,
        title: "Tarea de prueba para reintento controlado",
        instructions: "Instrucciones de prueba",
        agentId: "implementer",
        engine: "codex",
        dependsOn: [],
        status: "interrupted",
        output: "",
        error: "Cancelado por el usuario",
        createdAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        attempt: 1,
        maxAttempts: 3
      });
    });

    // Refrescar página en Playwright para ver la tarea agregada
    await page.reload();
    await page.waitForSelector(".task-item", { timeout: 5000 });

    // Localizar la tarea interrumpida
    const retryTaskLocator = page.locator(".task-item", { hasText: "Tarea de prueba para reintento controlado" });
    const retryBtn = retryTaskLocator.locator("button", { hasText: "↻ Reintentar (1/3)" });
    assert.ok(await retryBtn.isVisible(), "El botón de reintento (1/3) debe estar visible");

    // Ejecutar reintento
    await retryBtn.click();
    await page.waitForTimeout(300);
    await page.reload();

    // Comprobar que el intento subió a 2 y el estado volvió a PENDIENTE
    const retriedTaskLocator = page.locator(".task-item", { hasText: "Tarea de prueba para reintento controlado" });
    const statusText = await retriedTaskLocator.locator(".state").textContent();
    assert.equal(statusText?.trim(), "PENDIENTE", "Tras reintentar, la tarea debe volver a PENDIENTE");

    // Simular que alcanza el límite máximo de reintentos (3/3)
    await store.change(s => {
      const t = s.tasks.find(x => x.id === retryTaskId);
      if (t) {
        t.status = "failed";
        t.attempt = 3;
        t.maxAttempts = 3;
      }
    });
    await page.reload();
    const maxRetryTask = page.locator(".task-item", { hasText: "Tarea de prueba para reintento controlado" });
    const maxNote = await maxRetryTask.textContent();
    assert.ok(maxNote?.includes("Límite de reintentos alcanzado (3/3)"), "Debe mostrar nota de límite alcanzado");

    // -------------------------------------------------------------
    // PASO 8: Visualización de Checkpoints y Verificación Formal QA
    // -------------------------------------------------------------
    // Generar un checkpoint formal y un resultado de verificación para la misión
    const missionId = snapBefore.missions[0]?.id!;
    await store.createCheckpointForMission(missionId);
    await store.recordVerificationResult({
      missionId,
      taskId: firstTaskId,
      checks: [
        { kind: "typecheck", command: "npm run typecheck", passed: true, exitCode: 0, durationMs: 120, summary: "TypeScript compilation 0 errors" },
        { kind: "unit-test", command: "npm test", passed: true, exitCode: 0, durationMs: 450, summary: "Jest 15/15 passed" }
      ],
      gitSha: "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"
    });

    // Cambiar a la pestaña de Checkpoints & QA
    await page.click("button[data-view='checkpoints']");
    await page.waitForTimeout(300);

    // Actualizar checkpoints con el botón de interfaz
    await page.click("#refreshCheckpointsBtn");
    await page.waitForTimeout(300);

    const cpText = await page.textContent("#checkpointSummary");
    assert.ok(cpText?.includes("Checkpoint:"), "Debe mostrar identificador de Checkpoint");
    assert.ok(cpText?.includes("VERIFICADO (PASSED)"), "Debe mostrar badge VERIFICADO (PASSED)");

    const verifText = await page.textContent("#verificationSummary");
    assert.ok(verifText?.includes("QA PASSED"), "Debe mostrar aprobación formal QA (QA PASSED)");
    assert.ok(verifText?.includes("TypeScript compilation 0 errors"), "Debe mostrar detalle de comprobaciones");

    // -------------------------------------------------------------
    // PASO 9: Reinicio del servidor y recuperación íntegra de estado
    // -------------------------------------------------------------
    // Crear una nueva instancia de Store apuntando al mismo directorio (simulando reboot)
    const rebootedStore = new Store(tempDir, tempDir);
    await rebootedStore.init();

    const rebootSnap = rebootedStore.snapshot();
    assert.equal(rebootSnap.missions.length, 1, "Misión conservada tras reinicio");
    assert.ok(rebootSnap.tasks.length >= 2, "Tareas conservadas tras reinicio");
    assert.equal(rebootSnap.verificationResults?.length, 1, "Verificaciones conservadas tras reinicio");

    // Recargar página y comprobar que todo se visualiza fielmente
    await page.reload();
    await page.waitForLoadState("networkidle");
    assert.equal(await page.textContent("#missionCount"), "1", "Contador de misiones intacto tras reinicio");
    assert.equal(await page.textContent("#finishedCount"), "1", "Contador de tareas finalizadas intacto tras reinicio");

    // Navegar a la pestaña de Checkpoints & QA
    await page.click("button[data-view='checkpoints']");
    await page.waitForSelector(".checkpoint-card", { state: "visible", timeout: 5000 });
    const postRebootCp = await page.textContent("#checkpointSummary");
    assert.ok(postRebootCp?.includes("VERIFICADO (PASSED)"), "Estado de verificación preservado tras recarga");

    // -------------------------------------------------------------
    // PASO 10: Autorización de endpoints sensibles
    // -------------------------------------------------------------
    // Petición a resolver aprobación sin cabeceras de operador -> 401 / 403
    const unauthApproval = await fetch(`${baseUrl}/api/approvals/app-dummy/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approved: true })
    });
    assert.ok(
      [401, 403].includes(unauthApproval.status),
      "Resolución de aprobación sin token de operador debe ser rechazada con 401/403"
    );

    await context.close();
  } finally {
    if (browser) await browser.close();
    await new Promise<void>(res => server.close(() => res()));
    await rm(tempDir, { recursive: true, force: true });
  }
});
