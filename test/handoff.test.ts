import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import { Store } from "../src/store.ts";
import { planMission, canStart } from "../src/planner.ts";
import {
  buildHandoffPackage,
  buildHandoffPrompt,
  formatHandoffJson,
  formatHandoffMarkdown,
  inspectGitState,
  validateCheckpoint
} from "../src/handoff.ts";
import type { ContextCheckpoint } from "../src/contracts/index.ts";
import type { Task } from "../src/domain.ts";

test("1 y 2. Crear, guardar checkpoint y leerlo desde una nueva instancia independiente", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-cp-save-"));
  try {
    const s1 = new Store(dir, dir);
    await s1.init();

    let missionId = "";
    await s1.change(s => {
      s.projects[0].memory = "Arquitectura de microservicios con PostgreSQL";
      s.missions.push({
        id: "m-save-1",
        projectId: "grossie",
        objective: "Diseñar flujo de pagos persistente",
        createdAt: "2026-11-06T12:00:00.000Z"
      });
      missionId = "m-save-1";
      const tasks = planMission(missionId, "Diseñar flujo de pagos persistente");
      tasks[0].status = "completed";
      tasks[0].output = "Diagrama de flujo generado preliminarmente por agente";
      s.tasks.push(...tasks);
    });

    const checkpoint = await s1.createCheckpointForMission(missionId, {
      baseGitSha: "106da14",
      modifiedFiles: ["src/payments.ts"],
      testResults: [{ suite: "payments", passed: true }]
    });

    assert.equal(checkpoint.missionId, missionId);
    assert.equal(checkpoint.baseGitSha, "106da14");
    assert.equal(checkpoint.verificationPassed, true);
    assert.deepEqual(checkpoint.modifiedFiles, ["src/payments.ts"]);

    // Verificar que los archivos físicos existan en .grossie/checkpoints/
    const cpFiles = await readdir(join(dir, "checkpoints"));
    assert.ok(cpFiles.includes(`${checkpoint.id}.json`));
    assert.ok(cpFiles.includes(`latest-${missionId}.json`));

    // Instancia completamente nueva leyendo el mismo directorio
    const s2 = new Store(dir, dir);
    await s2.init();

    const loadedLatest = await s2.getLatestCheckpoint(missionId);
    assert.ok(loadedLatest);
    assert.equal(loadedLatest.id, checkpoint.id);
    assert.equal(loadedLatest.missionObjective, "Diseñar flujo de pagos persistente");
    assert.deepEqual(loadedLatest.approvedDecisions, ["Arquitectura de microservicios con PostgreSQL"]);
    assert.equal(loadedLatest.taskSummaries.length, 4);

    const loadedById = await s2.getCheckpoint(checkpoint.id);
    assert.ok(loadedById);
    assert.equal(loadedById.id, checkpoint.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("3 y 4. Recuperación tras reinicio: tareas running se convierten en interrupted sin auto-ejecución", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-restart-"));
  try {
    const s1 = new Store(dir, dir);
    await s1.init();

    let runningTaskId = "";
    await s1.change(s => {
      s.missions.push({
        id: "m-crash-1",
        projectId: "grossie",
        objective: "Probar recuperación tras caída",
        createdAt: "2026-11-06T14:00:00.000Z"
      });
      const tasks = planMission("m-crash-1", "Probar recuperación tras caída");
      tasks[0].status = "running";
      tasks[0].output = "Salida parcial truncada por apagón";
      runningTaskId = tasks[0].id;
      s.tasks.push(...tasks);
    });

    // Simular reinicio de la aplicación (nuevo proceso / nueva instancia de Store)
    const s2 = new Store(dir, dir);
    await s2.init();

    const recoveredSnap = s2.snapshot();
    const recoveredTask = recoveredSnap.tasks.find(t => t.id === runningTaskId)!;
    assert.equal(recoveredTask.status, "interrupted");
    assert.match(recoveredTask.error ?? "", /Proceso interrumpido/);

    // No debe haberse auto-ejecutado ni completado
    assert.equal(recoveredTask.status, "interrupted");
    assert.notEqual(recoveredTask.status, "completed");

    // La segunda tarea sigue bloqueada porque la primera está interrumpida
    const nextTask = recoveredSnap.tasks.find(t => t.id === recoveredSnap.tasks[1].id)!;
    assert.equal(canStart(nextTask, recoveredSnap.tasks), false);

    // Se generó automáticamente un checkpoint con la recomendación de supervisión
    const latestCp = await s2.getLatestCheckpoint("m-crash-1");
    assert.ok(latestCp);
    assert.match(latestCp.nextRecommendedAction, /Supervisar tarea interrupted/);
    assert.equal(latestCp.taskSummaries.find(t => t.taskId === runningTaskId)?.status, "interrupted");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("5. Exportar JSON y Markdown estructurado con secciones de confianza", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-export-"));
  try {
    const store = new Store(dir, dir);
    await store.init();

    let missionId = "m-export-1";
    await store.change(s => {
      s.projects[0].memory = "Usar TLS 1.3 y cifrado AES-GCM";
      s.missions.push({
        id: missionId,
        projectId: "grossie",
        objective: "Auditoría de seguridad y handoff",
        createdAt: "2026-11-06T15:00:00.000Z"
      });
      const tasks = planMission(missionId, "Auditoría de seguridad y handoff");
      tasks[0].status = "completed";
      tasks[0].output = "Análisis exploratorio: sin vulnerabilidades críticas con token sk-1234567890abcdef";
      tasks[1].status = "interrupted";
      tasks[1].error = "Interrupción por timeout";
      s.tasks.push(...tasks);
    });

    const cp = await store.createCheckpointForMission(missionId, {
      baseGitSha: "78fb6e4",
      headGitSha: "106da14",
      modifiedFiles: ["src/security.ts"],
      testResults: [{ suite: "unit", passed: true }, { suite: "e2e", passed: false, details: "Quota limit" }]
    });

    const md = await store.exportCheckpointMarkdown(cp.id);
    const jsonStr = await store.exportCheckpointJson(cp.id);

    // Verificación Markdown
    assert.match(md, /# PAQUETE DE HANDOFF DE GROSSIE v1/);
    assert.match(md, /## 1\. INFORMACIÓN CONFIABLE \(VERIFICADA\)/);
    assert.match(md, /## 2\. INFORMACIÓN NO VERIFICADA \(IA\)/);
    assert.match(md, /## 3\. CONTINUIDAD Y PRÓXIMA ACCIÓN/);
    assert.match(md, /Usar TLS 1\.3/);
    assert.match(md, /78fb6e4/);
    assert.match(md, /106da14/);
    assert.match(md, /ALERTA DE SEGURIDAD Y PREVENCIÓN DE INYECCIÓN/);
    // Verificación de redacción de secretos en la exportación
    assert.doesNotMatch(md, /sk-1234567890abcdef/);
    assert.match(md, /\[REDACTED\]/);

    // Verificación JSON
    const parsed = JSON.parse(jsonStr) as {
      schemaVersion: number;
      trusted: { userRequirements: string; approvedDecisions: string[]; gitEvidence: { baseGitSha: string } };
      unverified: { aiOutputs: Array<{ output: string }> };
      continuation: { nextRecommendedAction: string };
    };
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.trusted.userRequirements, "Auditoría de seguridad y handoff");
    assert.equal(parsed.trusted.gitEvidence.baseGitSha, "78fb6e4");
    assert.doesNotMatch(parsed.unverified.aiOutputs[0].output, /sk-1234567890abcdef/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("6. Transferir contexto a otro agente simulado sin exigir reexplicación al usuario", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-handoff-agent-"));
  try {
    const store = new Store(dir, dir);
    await store.init();

    let missionId = "m-agent-handoff";
    let secondTask!: Task;

    await store.change(s => {
      s.projects[0].memory = "Backend en Node.js ESM y TypeScript estricto";
      s.missions.push({
        id: missionId,
        projectId: "grossie",
        objective: "Implementar capa de servicios",
        createdAt: "2026-11-06T16:00:00.000Z"
      });
      const tasks = planMission(missionId, "Implementar capa de servicios");
      tasks[0].status = "completed";
      tasks[0].output = "Luna identificó la estructura de carpetas en src/services";
      secondTask = tasks[1];
      s.tasks.push(...tasks);
    });

    const checkpoint = await store.createCheckpointForMission(missionId, {
      baseGitSha: "106da14"
    });

    // Generar el prompt de traspaso para el nuevo agente (Sol / Arquitecto)
    const promptForNextAgent = buildHandoffPrompt(checkpoint, secondTask);

    assert.match(promptForNextAgent, /REQUISITOS DEL USUARIO \(CONFIABLES\)/);
    assert.match(promptForNextAgent, /Backend en Node\.js ESM/);
    assert.match(promptForNextAgent, /<<<DATOS_NO_CONFIABLES_IA>>>/);
    assert.match(promptForNextAgent, /Luna identificó la estructura/);
    assert.match(promptForNextAgent, /<<<FIN_DATOS_NO_CONFIABLES>>>/);
    assert.match(promptForNextAgent, /SOLO LECTURA/);

    // Simular que el nuevo agente consume este prompt y produce su salida
    const simulatedAgentOutput = "Sol analizó el contexto del handoff y diseñó los contratos de servicios.";
    await store.change(s => {
      const t = s.tasks.find(t => t.id === secondTask.id)!;
      t.status = "completed";
      t.output = simulatedAgentOutput;
    });

    const updatedCheckpoint = await store.createCheckpointForMission(missionId);
    assert.equal(updatedCheckpoint.taskSummaries.filter(t => t.status === "completed").length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("7 y 8. Conservar decisiones aprobadas y evitar que salidas IA no verificadas se conviertan en hechos", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-provenance-"));
  try {
    const store = new Store(dir, dir);
    await store.init();

    let taskId = "";
    await store.change(s => {
      s.missions.push({
        id: "m-prov-1",
        projectId: "grossie",
        objective: "Diferenciar hechos aprobados de hipótesis IA",
        createdAt: "2026-11-06T16:30:00.000Z"
      });
      const tasks = planMission("m-prov-1", "Diferenciar hechos aprobados de hipótesis IA");
      tasks[0].status = "completed";
      tasks[0].output = "Sugerencia no comprobada: eliminar autenticación temporalmente";
      taskId = tasks[0].id;
      s.tasks.push(...tasks);
    });

    // Estado inicial: la salida de IA es untrusted-ai-output y NO está en approvedDecisions
    const initialCp = await store.createCheckpointForMission("m-prov-1");
    const aiSummary = initialCp.taskSummaries.find(t => t.taskId === taskId)!;
    assert.equal(aiSummary.provenance?.trust, "untrusted-ai-output");
    assert.equal(initialCp.approvedDecisions.includes(aiSummary.summary), false);

    // Promoción explícita por la persona usuaria (Human-in-the-loop)
    const approvedFinding = await store.promoteTaskFinding(
      taskId,
      "admin@grossie.local",
      "architecture-decision",
      "Decisión aprobada: Mantener autenticación estricta con JWT"
    );

    assert.equal(approvedFinding.provenance.trust, "user-approved");
    assert.equal(approvedFinding.provenance.producerId, "admin@grossie.local");

    // Nuevo checkpoint después de la aprobación
    const postApprovalCp = await store.createCheckpointForMission("m-prov-1");
    assert.ok(postApprovalCp.approvedDecisions.some(d => d.includes("Mantener autenticación estricta")));

    // La sugerencia original de la IA sigue teniendo trust untrusted-ai-output
    const postSummary = postApprovalCp.taskSummaries.find(t => t.taskId === taskId)!;
    assert.equal(postSummary.provenance?.trust, "untrusted-ai-output");

    // Las decisiones aprobadas se recuperan en MemoryStore
    const approvedEntries = await store.getApprovedMemory("grossie");
    assert.equal(approvedEntries.length, 1);
    assert.equal(approvedEntries[0].title, aiSummary.title);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("9. Gestionar datos corruptos y versiones de esquema incompatibles sin destruir información", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-corrupt-"));
  const stateFile = join(dir, "state.json");
  try {
    // 9a. Archivo de estado con sintaxis corrupta
    await writeFile(stateFile, "{ JSON TOTALMENTE CORRUPTO QUE NO PARSEA }", "utf8");

    const store = new Store(dir, dir);
    // init no debe lanzar excepción, debe respaldar el archivo corrupto y recuperar estado base
    await store.init();

    const filesAfterInit = await readdir(dir);
    const backupFile = filesAfterInit.find(f => f.includes("state.json.corrupt."));
    assert.ok(backupFile, "Debe haberse creado una copia de seguridad del archivo corrupto");

    const backupContent = await readFile(join(dir, backupFile), "utf8");
    assert.equal(backupContent, "{ JSON TOTALMENTE CORRUPTO QUE NO PARSEA }");

    // El nuevo state.json es válido y funcional
    const snap = store.snapshot();
    assert.equal(snap.version, 1);
    assert.equal(snap.projects.length, 1);
    assert.ok(snap.events.some(e => e.kind === "system.recovery"));

    // 9b. Validación de checkpoint rechaza esquema incompatible
    const invalidVersionCp = {
      schemaVersion: 99,
      id: "cp-future",
      projectId: "grossie",
      missionId: "m-1"
    };
    const validation = validateCheckpoint(invalidVersionCp);
    assert.equal(validation.valid, false);
    assert.match(validation.reason ?? "", /Versión de esquema no soportada/);

    await assert.rejects(
      async () => await store.saveCheckpoint(invalidVersionCp as any),
      /Checkpoint inválido: Versión de esquema no soportada: 99/
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("10. Evitar pérdida de datos durante operaciones concurrentes en Store y MemoryStore", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-concurrent-"));
  try {
    const store = new Store(dir, dir);
    await store.init();

    // Lanzar 20 operaciones concurrentes mezclando store.change, saveCheckpoint y appendMemoryEntry
    const operations: Promise<unknown>[] = [];

    for (let i = 1; i <= 10; i++) {
      operations.push(
        store.change(s => {
          s.tasks.push({
            id: `concurrent-task-${i}`,
            missionId: "m-concurrent",
            title: `Tarea concurrente ${i}`,
            instructions: "Sin efectos secundarios",
            agentId: "luna",
            engine: "codex",
            dependsOn: [],
            status: "pending",
            output: "",
            error: null,
            createdAt: new Date().toISOString(),
            finishedAt: null
          });
        })
      );

      operations.push(
        store.appendMemoryEntry({
          id: `mem-${i}`,
          projectId: "grossie",
          missionId: "m-concurrent",
          taskId: `concurrent-task-${i}`,
          category: "verified-fact",
          title: `Hecho concurrente ${i}`,
          content: `Contenido verificado ${i}`,
          provenance: {
            sourceType: "user",
            producerId: "test-runner",
            providerId: null,
            effectiveModel: null,
            trust: "user-approved",
            recordedAt: new Date().toISOString()
          },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        })
      );
    }

    await Promise.all(operations);

    const snap = store.snapshot();
    assert.equal(snap.tasks.length, 10);
    assert.equal(snap.memoryEntries?.length, 10);

    // Leer el archivo en disco para verificar integridad del JSON guardado
    const onDiskRaw = await readFile(join(dir, "state.json"), "utf8");
    const onDisk = JSON.parse(onDiskRaw) as { tasks: unknown[]; memoryEntries: unknown[] };
    assert.equal(onDisk.tasks.length, 10);
    assert.equal(onDisk.memoryEntries.length, 10);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("12. inspectGitState y funciones puras de handoff (buildHandoffPackage, formatHandoffMarkdown, formatHandoffJson)", async () => {
  // 12a. inspectGitState en el repositorio actual
  const gitInfo = await inspectGitState(process.cwd());
  assert.equal(typeof gitInfo.clean === "boolean" || gitInfo.clean === null, true);
  if (gitInfo.headGitSha) {
    assert.match(gitInfo.headGitSha, /^[0-9a-f]{7,40}$/i);
  }

  // inspectGitState en un directorio inexistente o sin git
  const nonGitDir = join(tmpdir(), "non-git-dir-grossie");
  const nonGitInfo = await inspectGitState(nonGitDir);
  assert.equal(nonGitInfo.headGitSha, null);

  // 12b. buildHandoffPackage particiona confiable vs no confiable
  const sampleCp: ContextCheckpoint = {
    id: "cp-sample",
    schemaVersion: 1,
    projectId: "proj-1",
    missionId: "miss-1",
    missionObjective: "Construir API de usuarios",
    createdAt: "2026-11-06T18:00:00.000Z",
    baseGitSha: "abc1234",
    headGitSha: "def5678",
    worktreePath: null,
    modifiedFiles: ["src/users.ts"],
    approvedDecisions: ["Usar Argon2 para hashing de contraseñas"],
    taskSummaries: [
      {
        taskId: "t-1",
        title: "Revisar esquemas",
        agentId: "luna",
        status: "completed",
        hasOutput: true,
        summary: "Se propone usar bcrypt",
        provenance: {
          sourceType: "agent",
          producerId: "luna",
          providerId: "codex",
          effectiveModel: "gpt-5-codex",
          trust: "untrusted-ai-output",
          recordedAt: "2026-11-06T18:05:00.000Z"
        },
        error: null
      }
    ],
    pendingTaskIds: ["t-2"],
    verificationPassed: true,
    testResults: [{ suite: "auth", passed: true }],
    nextRecommendedAction: "Ejecutar tarea t-2",
    provenance: {
      sourceType: "system",
      producerId: "test",
      providerId: null,
      effectiveModel: null,
      trust: "user-approved",
      recordedAt: "2026-11-06T18:00:00.000Z"
    }
  };

  const pkg = buildHandoffPackage(sampleCp);
  assert.equal(pkg.trusted.approvedDecisions[0], "Usar Argon2 para hashing de contraseñas");
  assert.equal(pkg.unverified.aiOutputs[0].output, "Se propone usar bcrypt");
  assert.match(pkg.unverified.aiOutputs[0].notice, /INFORMACIÓN NO VERIFICADA/);

  const mdOut = formatHandoffMarkdown(pkg);
  assert.match(mdOut, /Argon2/);
  assert.match(mdOut, /bcrypt/);

  const jsonOut = formatHandoffJson(pkg);
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.checkpointId, "cp-sample");
});

test("11. Endpoints HTTP de checkpoints y handoff en server.ts (/api/missions/:id/checkpoint y /api/missions/:id/handoff)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "grossie-server-handoff-"));
  const port = "3457";
  const serverProc = nodeSpawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", "--experimental-strip-types", "src/server.ts"],
    {
      env: { ...process.env, GROSSIE_PORT: port, GROSSIE_HOME: dir },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );

  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error("Timeout esperando inicio de server.ts")), 5_000);
      serverProc.stdout.on("data", chunk => {
        if (chunk.toString().includes(port)) {
          clearTimeout(timer);
          resolveReady();
        }
      });
      serverProc.on("error", err => {
        clearTimeout(timer);
        rejectReady(err);
      });
    });

    const baseUrl = `http://127.0.0.1:${port}`;

    // Crear una misión
    const createMisRes = await fetch(`${baseUrl}/api/missions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: "grossie", objective: "Probar endpoints de checkpoint y handoff" })
    });
    assert.equal(createMisRes.status, 201);
    const { id: missionId } = (await createMisRes.json()) as { id: string };

    // POST /api/missions/:id/checkpoint genera y guarda un checkpoint
    const postCpRes = await fetch(`${baseUrl}/api/missions/${missionId}/checkpoint`, {
      method: "POST",
      headers: { "Content-Type": "application/json" }
    });
    assert.equal(postCpRes.status, 201);
    const cpData = (await postCpRes.json()) as ContextCheckpoint;
    assert.equal(cpData.missionId, missionId);
    assert.equal(cpData.schemaVersion, 1);

    // GET /api/missions/:id/checkpoint recupera el último checkpoint
    const getCpRes = await fetch(`${baseUrl}/api/missions/${missionId}/checkpoint`);
    assert.equal(getCpRes.status, 200);
    const fetchedCp = (await getCpRes.json()) as ContextCheckpoint;
    assert.equal(fetchedCp.id, cpData.id);

    // GET /api/missions/:id/handoff en formato Markdown
    const handoffMdRes = await fetch(`${baseUrl}/api/missions/${missionId}/handoff?format=markdown`);
    assert.equal(handoffMdRes.status, 200);
    const mdText = await handoffMdRes.text();
    assert.match(mdText, /PAQUETE DE HANDOFF DE GROSSIE v1/);
    assert.match(mdText, /INFORMACIÓN CONFIABLE/);

    // GET /api/missions/:id/handoff en formato JSON
    const handoffJsonRes = await fetch(`${baseUrl}/api/missions/${missionId}/handoff?format=json`);
    assert.equal(handoffJsonRes.status, 200);
    const jsonBody = (await handoffJsonRes.json()) as { schemaVersion: number; trusted: unknown };
    assert.equal(jsonBody.schemaVersion, 1);
  } finally {
    serverProc.kill();
    await new Promise(resolveClose => serverProc.once("close", resolveClose));
    await rm(dir, { recursive: true, force: true });
  }
});
