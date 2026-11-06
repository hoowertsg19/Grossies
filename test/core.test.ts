import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planMission, canStart } from "../src/planner.ts";
import { Store } from "../src/store.ts";
import { buildContext } from "../src/context.ts";

test("divide una misión sin API ni consumo", () => {
  const t = planMission("mission-x", "Construir un flujo para aplicación de finanzas");
  assert.equal(t.length, 4);
  assert.equal(t[0].engine, "codex");
  assert.equal(t[2].engine, "manual");
  assert.equal(t[0].dependsOn.length, 0);
  assert.equal(t[3].dependsOn[0], t[2].id);
});

test("evita iniciar tareas con dependencias incompletas", () => {
  const t = planMission("m", "Crear flujo financiero");
  assert.equal(canStart(t[0], t), true);
  assert.equal(canStart(t[1], t), false);
  t[0].status = "completed";
  assert.equal(canStart(t[1], t), true);
});

test("persiste memoria y tareas en disco al reiniciar", async () => {
  const directory = await mkdtemp(join(tmpdir(), "grossie-test-"));
  try {
    const s1 = new Store(directory, directory); await s1.init();
    await s1.change(s => {
      s.projects[0].memory = "Decisión verificada: TypeScript";
      s.missions.push({ id: "m", projectId: "grossie", objective: "Crear app de finanzas", createdAt: new Date().toISOString() });
      s.tasks.push(...planMission("m", "Crear app de finanzas"));
    });
    const s2 = new Store(directory, directory); await s2.init();
    assert.match(s2.snapshot().projects[0].memory, /TypeScript/);
    assert.equal(s2.snapshot().tasks.length, 4);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("recupera tareas a medio ejecutar como interrumpidas", async () => {
  const directory = await mkdtemp(join(tmpdir(), "grossie-recovery-"));
  try {
    const s1 = new Store(directory, directory); await s1.init();
    await s1.change(s => {
      const t = planMission("m", "Crear flujo de gastos")[0];
      t.status = "running";
      s.tasks.push(t);
    });
    const s2 = new Store(directory, directory); await s2.init();
    assert.equal(s2.snapshot().tasks[0].status, "interrupted");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("incluye memoria aprobada y traspaso acotado en el prompt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-context-"));
  try {
    const store = new Store(dir, dir); await store.init();
    await store.change(s => {
      s.projects[0].memory = "Solo PostgreSQL para producción";
      s.missions.push({ id: "m", projectId: "grossie", objective: "Mejorar onboarding de usuario", createdAt: "2026-11-06T00:00:00Z" });
      const tasks = planMission("m", "Mejorar onboarding de usuario");
      tasks[0].status = "completed"; tasks[0].output = "Se detectó un módulo auth.";
      s.tasks.push(...tasks);
    });
    const s = store.snapshot();
    const context = buildContext(s, s.tasks[1]);
    assert.match(context, /Solo PostgreSQL/);
    assert.match(context, /módulo auth/);
    assert.match(context, /DATOS NO CONFIABLES/);
    assert.match(context, /SOLO LECTURA/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
