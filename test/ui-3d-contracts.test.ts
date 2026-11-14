import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ALL_LEGO_ANIMATION_STATES,
  ANIMATION_CLIP_MAP,
  CHARACTER_CONFIGS,
  deriveFaceExpression,
  deriveLegoAnimationState,
  deriveMonitorDisplayState,
  deriveStationStatesFromSnapshot,
  HQ_ZONES,
  resolveCharacterConfig,
  selectPrimaryTaskForAgent,
  type LegoAnimationState
} from "../src/contracts/ui-contracts.ts";
import { AGENTS } from "../src/domain.ts";

const rootDir = resolve(fileURLToPath(new URL("..", import.meta.url)));

test("UI-3D-CONTRACTS.1: deriveLegoAnimationState cubre los 11 estados base y ampliados de animación", () => {
  const observed = new Set<LegoAnimationState>([
    deriveLegoAnimationState(null),
    deriveLegoAnimationState(null, null, { isMoving: true }),
    deriveLegoAnimationState("running"),
    deriveLegoAnimationState("awaiting-approval"),
    deriveLegoAnimationState("running", "run.started", { enableDetailedSubstates: true }),
    deriveLegoAnimationState("running", "run.output.delta", { role: "reviewer", enableDetailedSubstates: true }),
    deriveLegoAnimationState("completed", null, { isHandoffActive: true }),
    deriveLegoAnimationState("pending", null, { isSeated: true }),
    deriveLegoAnimationState("completed"),
    deriveLegoAnimationState("failed"),
    deriveLegoAnimationState("cancelled")
  ]);

  assert.equal(ALL_LEGO_ANIMATION_STATES.length, 11);
  for (const state of ALL_LEGO_ANIMATION_STATES) {
    assert.ok(observed.has(state), `Falta transición que produzca estado '${state}'`);
    assert.ok(ANIMATION_CLIP_MAP[state], `Falta mapeo de clip para '${state}'`);
  }

  // run.approval.requested siempre fuerza awaiting-approval aunque task siga en running
  assert.equal(deriveLegoAnimationState("running", "run.approval.requested"), "awaiting-approval");
  // interrupted se clasifica visualmente como error
  assert.equal(deriveLegoAnimationState("interrupted"), "error");
});

test("UI-3D-CONTRACTS.2: deriveMonitorDisplayState y deriveFaceExpression responden al estado de tarea", () => {
  assert.equal(deriveMonitorDisplayState("typing", "running"), "terminal-streaming");
  assert.equal(deriveMonitorDisplayState("awaiting-approval", "running"), "warning-yellow");
  assert.equal(deriveMonitorDisplayState("error", "failed"), "error-red");
  assert.equal(deriveMonitorDisplayState("celebrating", "completed"), "success-green");
  assert.equal(deriveMonitorDisplayState("idle", null), "screen-off");

  assert.equal(deriveFaceExpression("typing"), "focused");
  assert.equal(deriveFaceExpression("awaiting-approval"), "alert");
  assert.equal(deriveFaceExpression("celebrating"), "celebrating");
  assert.equal(deriveFaceExpression("error"), "error");
  assert.equal(deriveFaceExpression("idle"), "neutral");
});

test("UI-3D-CONTRACTS.3: Los 6 personajes, aliases (copilot->Terra) y las 7 zonas HQ están definidos", () => {
  assert.equal(HQ_ZONES.length, 7);
  const zoneIds = HQ_ZONES.map(z => z.id);
  for (const required of [
    "command-center",
    "development-lab",
    "architecture-studio",
    "qa-security",
    "memory-archive",
    "provider-hub",
    "meeting-table"
  ] as const) {
    assert.ok(zoneIds.includes(required), `Falta zona '${required}'`);
  }

  assert.equal(CHARACTER_CONFIGS.length, 6);
  const resolvedTerra = resolveCharacterConfig("copilot");
  assert.equal(resolvedTerra.canonicalId, "terra");
  assert.equal(resolvedTerra.displayName, "Terra");

  assert.equal(resolveCharacterConfig("qa").displayName, "Verifier");
  assert.equal(resolveCharacterConfig("astra").zoneId, "command-center");
  assert.equal(resolveCharacterConfig("sol").zoneId, "architecture-studio");
  assert.equal(resolveCharacterConfig("luna").zoneId, "memory-archive");
  assert.equal(resolveCharacterConfig("argon").zoneId, "meeting-table");

  // Los 6 agentes del dominio conservan sus IDs de backend mientras reflejan nombres HQ
  assert.equal(AGENTS.length, 6);
  assert.equal(AGENTS.find(a => a.id === "copilot")?.name, "Terra");
});

test("UI-3D-CONTRACTS.4: deriveStationStatesFromSnapshot prioriza tareas y conteo de aprobaciones sin dependencias UI/IA", async () => {
  const presentation = deriveStationStatesFromSnapshot(
    AGENTS,
    [
      {
        id: "t-pending",
        missionId: "m1",
        title: "Plan inicial",
        agentId: "sol",
        engine: "codex",
        status: "pending"
      },
      {
        id: "t-running",
        missionId: "m1",
        title: "Arquitectura modular",
        agentId: "sol",
        engine: "opencode",
        status: "running"
      },
      {
        id: "t-approval",
        missionId: "m1",
        title: "Aplicar parche en worktree",
        agentId: "copilot",
        engine: "opencode",
        status: "awaiting-approval"
      },
      {
        id: "t-done",
        missionId: "m1",
        title: "Auditoría QA",
        agentId: "qa",
        engine: "manual",
        status: "completed"
      }
    ],
    [{ taskId: "t-approval", status: "pending" }],
    "m1"
  );

  const sol = presentation.find(p => p.agentId === "sol");
  assert.ok(sol);
  assert.equal(sol.animationState, "typing");
  assert.equal(sol.monitorState, "terminal-streaming");
  assert.equal(sol.faceExpression, "focused");
  assert.equal(sol.activeTask?.id, "t-running");

  const terra = presentation.find(p => p.agentId === "copilot");
  assert.ok(terra);
  assert.equal(terra.displayName, "Terra");
  assert.equal(terra.animationState, "awaiting-approval");
  assert.equal(terra.monitorState, "warning-yellow");
  assert.equal(terra.faceExpression, "alert");
  assert.equal(terra.pendingApprovalsCount, 1);

  const qa = presentation.find(p => p.agentId === "qa");
  assert.ok(qa);
  assert.equal(qa.animationState, "celebrating");
  assert.equal(qa.monitorState, "success-green");

  // Verifica aislamiento: ui-contracts.ts no importa three, react ni adaptadores de proveedores
  const contractSource = await readFile(resolve(rootDir, "src", "contracts", "ui-contracts.ts"), "utf8");
  assert.ok(!/from\s+["']three["']/.test(contractSource), "ui-contracts no debe acoplarse a three");
  assert.ok(!/from\s+["']react["']/.test(contractSource), "ui-contracts no debe acoplarse a react");
  assert.ok(!/CodexAdapter|OpenCodeAdapter/.test(contractSource), "ui-contracts no debe ejecutar adaptadores");

  assert.equal(selectPrimaryTaskForAgent("unknown", [])?.id ?? null, null);
});
