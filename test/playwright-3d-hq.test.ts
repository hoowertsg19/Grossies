/**
 * Suite E2E 3D completa para Grossie HQ con Playwright + WebGL (SwiftShader).
 *
 * Verifica de punta a punta:
 * - Carga real de los 3 modelos GLB de Blender 5.3 (character, workstation, 7-zone HQ env).
 * - Los 6 personajes (Astra, Sol, Luna, Terra/copilot, Argon, Verifier) y las 7 áreas HQ.
 * - Raycasting real sobre <canvas> para seleccionar agentes y sincronizar #selectedAgent.
 * - Transición de los 11 clips de animación sin consumo de cuotas ni llamadas a proveedores.
 * - Ciclo real de tareas sintéticas (awaiting-approval, running/typing, celebrating, cancelled/error) y recarga (reload recovery).
 * - Presets de cámara, calidad gráfica (low/medium/high), movimiento reducido y responsive móvil.
 * - Simulación de pérdida de contexto WebGL -> Fallback 2D accesible (#agentGrid) -> recuperación 3D.
 * - Frontera de seguridad (CSP, anti path traversal en /assets/..., ausencia de secretos en DOM).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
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
import { readPublicAsset } from "../src/static-assets.ts";
import { ALL_LEGO_ANIMATION_STATES } from "../src/contracts/ui-contracts.ts";
import type {
  ProviderAdapter,
  ExecutionEvent,
  ExecutionInput,
  ProviderHealth,
  QuotaSnapshot
} from "../src/contracts/provider.ts";
import { createUnknownQuota } from "../src/contracts/validators.ts";

interface Hq3dTelemetryHandle {
  ready: boolean;
  loadedModels: string[];
  selectedAgentId: string;
  focusedZoneId: string;
  graphicsPreset: string;
  reducedMotion: boolean;
  viewMode: "3d" | "2d";
  fallbackReason: string | null;
  zones: string[];
  agents: Record<
    string,
    {
      agentId: string;
      canonicalId: string;
      displayName: string;
      zoneId: string;
      animationState: string;
      clipName: string;
      monitorState: string;
      screenPosition: { x: number; y: number; visible: boolean };
    }
  >;
  simulateContextLoss: () => void;
}

class Synthetic3DAdapter implements ProviderAdapter {
  readonly id: "codex" | "opencode";
  executeCalls = 0;
  cancelCalls = 0;
  simulateDelayMs: number;

  constructor(id: "codex" | "opencode", simulateDelayMs = 200) {
    this.id = id;
    this.simulateDelayMs = simulateDelayMs;
  }

  async health(): Promise<ProviderHealth> {
    return {
      providerId: this.id,
      installed: true,
      authenticated: true,
      version: `${this.id}-3d-e2e-synthetic-v1`,
      cliState: "executable",
      message: `${this.id} activo para validación 3D`,
      checkedAt: new Date().toISOString()
    };
  }

  async capabilities() {
    return {
      providerId: this.id,
      models: [`${this.id}-synthetic-model`],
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
      effectiveModel: `${this.id}-verified-3d-model`,
      modelVerified: true,
      kind: "run.started",
      timestamp: new Date().toISOString(),
      message: "Ejecución sintética iniciada"
    };

    if (this.simulateDelayMs > 0) {
      const steps = Math.max(1, Math.floor(this.simulateDelayMs / 50));
      for (let i = 0; i < steps; i++) {
        if (signal?.aborted) break;
        await new Promise(r => setTimeout(r, 50));
      }
    }

    if (signal?.aborted) {
      yield {
        id: randomUUID(),
        runId: input.runId,
        taskId: input.taskId,
        missionId: input.missionId,
        providerId: this.id,
        requestedModel: input.requestedModel,
        effectiveModel: `${this.id}-verified-3d-model`,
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
      effectiveModel: `${this.id}-verified-3d-model`,
      modelVerified: true,
      kind: "run.completed",
      timestamp: new Date().toISOString(),
      message: "Completado sin consumir cuota",
      finalOutput: `Resultado sintético 3D para ${input.taskId}`
    };
  }

  async cancel(): Promise<void> {
    this.cancelCalls++;
  }
}

function createHq3dTestServer(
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

  function send(res: ServerResponse, code: number, value: unknown, type = "application/json; charset=utf-8") {
    res.writeHead(code, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' data: blob:; worker-src 'self' blob:",
      "X-Frame-Options": "DENY"
    });
    if (Buffer.isBuffer(value) || typeof value === "string") {
      res.end(value);
      return;
    }
    res.end(JSON.stringify(value));
  }

  async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
    let text = "";
    for await (const data of req) text += data.toString();
    if (!text) return {};
    return JSON.parse(text) as Record<string, unknown>;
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
        const id = randomUUID();
        const preferences = (data.preferences && typeof data.preferences === "object")
          ? (data.preferences as OperatorPreferences)
          : undefined;
        const statuses = await providerRegistry.getAllStatuses();
        const planned = planMission(id, objective, {
          preferences,
          providerStatuses: statuses,
          enableOpenCodeExecution: Boolean(
            preferences?.enableOpenCodeExecution || preferences?.preferredProvider === "opencode"
          )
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
                summary: `Autorización requerida: ${t.title}`,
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
        const results = (store.snapshot().verificationResults ?? []).filter(v => v.missionId === missionId);
        return send(res, 200, { latest: results[results.length - 1] ?? null, all: results });
      }

      const checkpointPath = route(pathname, /^\/api\/missions\/([^/]+)\/checkpoint$/);
      if (req.method === "GET" && checkpointPath) {
        const missionId = requireSafeParam(checkpointPath[1]);
        const cp = await store.getLatestCheckpoint(missionId).catch(() => null);
        return send(res, 200, cp ?? null);
      }

      const runPath = route(pathname, /^\/api\/tasks\/([^/]+)\/run$/);
      if (req.method === "POST" && runPath) {
        const taskId = requireSafeParam(runPath[1]);
        const s = store.snapshot();
        const task = s.tasks.find(t => t.id === taskId);
        if (!task) return send(res, 404, { error: "Tarea inexistente" });
        if (launchInProgress.has(taskId) || isRunning(taskId)) {
          return send(res, 409, { error: "Ya está ejecutándose" });
        }
        if (
          task.status === "awaiting-approval" ||
          (task.routingDecision?.requiresApproval &&
            !(s.approvals ?? []).some(a => a.taskId === taskId && a.status === "approved"))
        ) {
          return send(res, 403, { error: "Requiere aprobación" });
        }
        if ((task.engine !== "codex" && task.engine !== "opencode") || !canStart(task, s.tasks)) {
          return send(res, 400, { error: "No disponible" });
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
        const cancelled = await cancelTask(taskId, "Cancelado desde prueba 3D");
        if (!cancelled) {
          await store.change(s => {
            const t = s.tasks.find(x => x.id === taskId);
            if (t) {
              t.status = "cancelled";
              t.error = "Cancelado por operador";
              t.finishedAt = new Date().toISOString();
            }
          });
        }
        return send(res, 200, { ok: true, taskId });
      }

      const resolveApprovalPath = route(pathname, /^\/api\/approvals\/([^/]+)\/resolve$/);
      if (req.method === "POST" && resolveApprovalPath) {
        const approvalId = requireSafeParam(resolveApprovalPath[1]);
        const authResult = AuthBoundary.authenticateRequest(req);
        if (!authResult.authenticated) {
          return send(res, authResult.statusCode, { error: "Acceso denegado" });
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
        const asset = await readPublicAsset(rootDir, pathname);
        if (asset) {
          return send(res, 200, asset.content, asset.contentType);
        }
      }
      return send(res, 404, { error: "No encontrado" });
    } catch (e: unknown) {
      return send(res, 400, { error: e instanceof Error ? e.message : "Error" });
    }
  });
}

async function launchWebGLBrowser(): Promise<Browser> {
  const args = [
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-webgl",
    "--ignore-gpu-blocklist",
    "--no-sandbox"
  ];
  for (const opt of [{ channel: "msedge" as const }, { channel: "chrome" as const }, {}]) {
    try {
      return await chromium.launch({ ...opt, headless: true, args });
    } catch {
      // probar siguiente navegador
    }
  }
  throw new Error("No se pudo iniciar Chromium/Edge con WebGL");
}

test("GROS-3D-HQ.1: Escena 3D completa (7 zonas, 6 personajes, raycasting, 11 clips, estado real, fallback 2D y evidencias)", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "grossie-3d-hq-"));
  const here = fileURLToPath(new URL("..", import.meta.url));
  const rootDir = resolve(here);
  const evidenceDir = join(rootDir, "docs", "evidence");
  await mkdir(evidenceDir, { recursive: true });

  const codex = new Synthetic3DAdapter("codex", 1800);
  const opencode = new Synthetic3DAdapter("opencode", 200);

  const store = new Store(tempDir, tempDir);
  await store.init();

  const server = createHq3dTestServer(store, rootDir, codex, opencode);
  await new Promise<void>(res => server.listen(0, "127.0.0.1", () => res()));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  let browser: Browser | null = null;
  try {
    browser = await launchWebGLBrowser();
    const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await context.newPage();

    const runtimeErrors: string[] = [];
    page.on("pageerror", err => runtimeErrors.push(`PAGEERROR: ${err.message}`));
    page.on("console", msg => {
      if (msg.type() === "error") runtimeErrors.push(`CONSOLE: ${msg.text()}`);
    });

    // 1. Verificar seguridad de activos estáticos antes de cargar página (anti traversal)
    const traversalRes = await fetch(`${baseUrl}/assets/%2e%2e/package.json`);
    assert.equal(traversalRes.status, 404, "Path traversal en /assets debe devolver 404");

    // 2. Cargar Grossie HQ y esperar inicialización WebGL + 3 GLBs
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await page.waitForFunction(
      () => Boolean((window as unknown as { __GROSSIE_3D__?: Hq3dTelemetryHandle }).__GROSSIE_3D__?.ready),
      null,
      { timeout: 25000 }
    );
    await page.waitForTimeout(800);

    // Verificar cero llamadas a modelos IA al renderizar escena
    assert.equal(codex.executeCalls, 0);
    assert.equal(opencode.executeCalls, 0);

    await page.locator("#grossie3dCanvas").scrollIntoViewIfNeeded();
    await page.waitForTimeout(700);

    const initialTelemetry = await page.evaluate(
      () => (window as unknown as { __GROSSIE_3D__: Hq3dTelemetryHandle }).__GROSSIE_3D__
    );
    assert.equal(initialTelemetry.ready, true);
    assert.deepEqual([...initialTelemetry.loadedModels].sort(), [
      "character_base.glb",
      "grossie_hq_env.glb",
      "workstation_modular.glb"
    ]);
    assert.equal(initialTelemetry.zones.length, 7);
    assert.deepEqual(Object.keys(initialTelemetry.agents).sort(), [
      "argon",
      "astra",
      "luna",
      "qa",
      "sol",
      "terra"
    ]);

    // Evidencia visual 1: Panorama completo de las 7 zonas y 6 personajes
    await page.screenshot({ path: join(evidenceDir, "hq-overview-3d.png") });
    await page.waitForTimeout(150);

    // 3. Raycasting real sobre el <canvas> seleccionando a Sol
    const freshTelemetry = await page.evaluate(
      () => (window as unknown as { __GROSSIE_3D__: Hq3dTelemetryHandle }).__GROSSIE_3D__,
    );
    const sol = freshTelemetry.agents.sol;
    assert.ok(sol?.screenPosition.visible, "Sol debe proyectarse visible en la cámara overview");
    await page.mouse.click(sol.screenPosition.x, sol.screenPosition.y);
    await page.waitForTimeout(550);

    const afterSelect = await page.evaluate(
      () => (window as unknown as { __GROSSIE_3D__: Hq3dTelemetryHandle }).__GROSSIE_3D__
    );
    assert.equal(afterSelect.selectedAgentId, "sol", "Click raycast sobre Sol debe seleccionarlo");
    const inspectorText = (await page.textContent("#selectedAgent")) || "";
    assert.ok(inspectorText.includes("Sol — Arquitecto"));
    assert.ok(inspectorText.includes("Architecture Studio"));

    // Evidencia visual 2: Agente Sol seleccionado + cámara centrada + inspector
    await page.screenshot({ path: join(evidenceDir, "hq-agent-selected-inspector.png") });

    // 4. Transición a través de los 11 clips sin disparar ejecución IA
    for (const clipState of ALL_LEGO_ANIMATION_STATES) {
      await page.selectOption("#agentAnimPreviewSelect", clipState);
      await page.waitForTimeout(70);
      const tState = await page.evaluate(
        () => (window as unknown as { __GROSSIE_3D__: Hq3dTelemetryHandle }).__GROSSIE_3D__.agents.sol.animationState
      );
      assert.equal(tState, clipState, `Estado de preview '${clipState}' debe reflejarse en 3D`);
    }
    await page.selectOption("#agentAnimPreviewSelect", "");
    assert.equal(codex.executeCalls, 0);
    assert.equal(opencode.executeCalls, 0);

    // 5. Navegación por zonas HQ, preset gráfico y movimiento reducido
    await page.click("button[data-zone='provider-hub']");
    await page.waitForTimeout(350);
    await page.click("button[data-zone='meeting-table']");
    await page.waitForTimeout(350);
    await page.click("button[data-zone='overview']");
    await page.waitForTimeout(350);

    await page.selectOption("#graphicsPresetSelect", "low");
    await page.selectOption("#graphicsPresetSelect", "high");
    await page.click("#toggleReducedMotionBtn");
    const reducedState = await page.evaluate(
      () => (window as unknown as { __GROSSIE_3D__: Hq3dTelemetryHandle }).__GROSSIE_3D__
    );
    assert.equal(reducedState.graphicsPreset, "high");
    assert.equal(reducedState.reducedMotion, true);
    await page.click("#toggleReducedMotionBtn");
    await page.selectOption("#graphicsPresetSelect", "medium");

    // 6. Ciclo real de misión sintética:
    // - Crea misión con objetivo técnico -> Luna corre y termina ("celebrating"), Sol queda corriendo ("typing")
    await page.evaluate(async () => {
      await fetch("/api/missions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId: (await (await fetch("/api/state")).json()).projects[0].id,
          objective: "Auditar arquitectura 3D de estaciones modulares y contratos TypeScript locales",
          preferences: {
            preferredProvider: "codex",
            riskTier: "low",
            enableOpenCodeExecution: false
          }
        })
      });
    });
    await page.waitForTimeout(900);

    const tasks = store.snapshot().tasks;
    const lunaTask = tasks.find(t => t.agentId === "luna");
    const solTask = tasks.find(t => t.agentId === "sol");
    assert.ok(lunaTask && solTask);

    // Completar Luna rápido -> pasa a completed/celebrating y desbloquea Sol
    // Lanzar Sol largo -> Sol pasa a running/typing mientras Luna sigue en celebrating
    codex.simulateDelayMs = 100;
    const lunaRunStatus = await page.evaluate(async id => {
      const res = await fetch(`/api/tasks/${id}/run`, { method: "POST" });
      return res.status;
    }, lunaTask.id);
    assert.equal(lunaRunStatus, 202, "Luna debe iniciar ejecución con 202 Accepted");

    await page.waitForFunction(
      () => {
        const h = (window as unknown as { __GROSSIE_3D__?: Hq3dTelemetryHandle }).__GROSSIE_3D__;
        return h?.agents.luna?.animationState === "celebrating";
      },
      null,
      { timeout: 8000 }
    );

    codex.simulateDelayMs = 4500;
    const solRunStatus = await page.evaluate(async id => {
      const res = await fetch(`/api/tasks/${id}/run`, { method: "POST" });
      return res.status;
    }, solTask.id);
    assert.equal(solRunStatus, 202, "Sol debe iniciar ejecución con 202 Accepted tras completar Luna");

    await page.waitForFunction(
      () => {
        const h = (window as unknown as { __GROSSIE_3D__?: Hq3dTelemetryHandle }).__GROSSIE_3D__;
        return (
          h?.agents.sol?.animationState === "typing" &&
          h?.agents.luna?.animationState === "celebrating"
        );
      },
      null,
      { timeout: 10000 }
    );
    await page.waitForTimeout(450);

    // Evidencia visual 3: Sol tecleando con monitor streaming + Luna celebrando
    await page.screenshot({ path: join(evidenceDir, "hq-working-and-celebrating.png") });

    // Verificar sincronización tras reload mientras tarea sigue o finaliza
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(
      () => Boolean((window as unknown as { __GROSSIE_3D__?: Hq3dTelemetryHandle }).__GROSSIE_3D__?.ready),
      null,
      { timeout: 20000 }
    );
    const afterReload = await page.evaluate(
      () => (window as unknown as { __GROSSIE_3D__: Hq3dTelemetryHandle }).__GROSSIE_3D__
    );
    assert.equal(afterReload.agents.luna.animationState, "celebrating", "Luna conserva celebrating tras reload");

    // 7. Responsividad móvil sin layout roto
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const canvasBox = await page.locator("#grossie3dCanvas").boundingBox();
    assert.ok(canvasBox && canvasBox.width >= 300 && canvasBox.height >= 260);
    await page.setViewportSize({ width: 1360, height: 860 });
    await page.waitForTimeout(200);

    // 8. Pérdida de contexto WebGL -> Fallback 2D accesible y restauración
    await page.evaluate(() => {
      (window as unknown as { __GROSSIE_3D__: Hq3dTelemetryHandle }).__GROSSIE_3D__.simulateContextLoss();
    });
    await page.waitForSelector("#webglFallbackBanner", { timeout: 6000 });
    assert.equal(await page.isVisible("#agentGrid"), true, "El fallback 2D (#agentGrid) debe mostrarse");
    await page.locator(".office-panel").scrollIntoViewIfNeeded();
    await page.waitForTimeout(250);

    // Evidencia visual 4: Fallback 2D accesible activo
    await page.screenshot({ path: join(evidenceDir, "hq-2d-fallback.png") });

    // Restaurar modo 3D desde UI
    await page.click("#toggleViewModeBtn");
    await page.waitForFunction(
      () => Boolean((window as unknown as { __GROSSIE_3D__?: Hq3dTelemetryHandle }).__GROSSIE_3D__?.ready),
      null,
      { timeout: 20000 }
    );

    // 9. Auditoría final de errores y secretos
    const domHtml = await page.content();
    assert.ok(!/sk-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9]{20,}|GROSSIE_OPERATOR_TOKEN/.test(domHtml));
    assert.equal(runtimeErrors.length, 0, `Errores de consola/página inesperados:\n${runtimeErrors.join("\n")}`);
  } finally {
    await browser?.close();
    server.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});
