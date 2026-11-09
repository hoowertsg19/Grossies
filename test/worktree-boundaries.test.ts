import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.ts";
import { SecurityAuditLogger, type SecurityAuditRecord } from "../src/security/audit-logger.ts";
import {
  DiffInspector,
  WorktreeManager,
  WriteApprovalGate,
  runGitCommand
} from "../src/worktree/index.ts";
import { PolicyEngine } from "../src/security/index.ts";

async function createSyntheticGitRepo(): Promise<{ repoDir: string; initialSha: string }> {
  const repoDir = await mkdtemp(join(tmpdir(), "grossie-test-repo-"));
  await runGitCommand(["init", "-b", "main"], repoDir);
  await runGitCommand(["config", "user.name", "Grossie Auditor"], repoDir);
  await runGitCommand(["config", "user.email", "auditor@grossie.local"], repoDir);
  await writeFile(join(repoDir, "README.md"), "# Synthetic Repo\nContenido base para pruebas.\n", "utf8");
  await runGitCommand(["add", "README.md"], repoDir);
  await runGitCommand(["commit", "-m", "Commit inicial sintético"], repoDir);
  const rev = await runGitCommand(["rev-parse", "HEAD"], repoDir);
  return { repoDir, initialSha: rev.stdout.trim() };
}

test("GROS-15.1: Dos tareas intentando utilizar el mismo worktree genera bloqueo por concurrencia", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-"));

  try {
    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();

    // Tarea 1 asigna el worktree
    const wt1 = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-shared",
      taskId: "task-1",
      runId: "run-aaa-111",
      baseSha: initialSha
    });
    assert.ok(wt1.worktreePath);

    // Tarea 2 intenta crear/usar el mismo worktree (mismo missionId y taskId)
    await assert.rejects(
      async () => {
        await manager.createWorktree({
          repoRoot: repoDir,
          missionId: "mis-shared",
          taskId: "task-1",
          runId: "run-bbb-222",
          baseSha: initialSha
        });
      },
      /EWORKTREE_LOCKED/
    );
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
  }
});

test("GROS-15.2: Dos misiones con worktrees distintos operan de forma aislada sin colisión", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-"));

  try {
    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();

    const wtA = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-alpha",
      taskId: "task-alpha",
      runId: "run-alpha-1",
      baseSha: initialSha
    });

    const wtB = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-beta",
      taskId: "task-beta",
      runId: "run-beta-1",
      baseSha: initialSha
    });

    assert.notEqual(wtA.worktreePath, wtB.worktreePath);
    assert.notEqual(wtA.branchName, wtB.branchName);

    // Escribir en wtA no afecta a wtB ni al repo principal
    await writeFile(join(wtA.worktreePath, "alpha.txt"), "datos alpha", "utf8");
    const inspector = new DiffInspector();
    const reportB = await inspector.inspectWorktree(wtB.worktreePath, wtB.worktreeId);
    assert.equal(reportB.clean, true, "Worktree B debe permanecer limpio (sin cambios de código)");
    assert.equal(reportB.files.length, 0);

    const checkMain = await runGitCommand(["status", "--porcelain"], repoDir);
    assert.equal(checkMain.stdout.trim(), "", "Repo principal debe permanecer limpio");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
  }
});

test("GROS-15.3: Escritura sin aprobación es rechazada por el WriteApprovalGate", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-"));
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-home-"));

  try {
    const store = new Store(grossieHome, grossieHome);
    await store.init();
    await store.change(s => {
      s.projects.push({ id: "p1", name: "P1", workspace: repoDir, memory: "", createdAt: new Date().toISOString() });
      s.missions.push({ id: "mis-w1", projectId: "p1", objective: "Obj", createdAt: new Date().toISOString() });
      s.tasks.push({
        id: "task-w1",
        missionId: "mis-w1",
        title: "Escribir sin aprobación",
        instructions: "modificar código",
        agentId: "copilot",
        engine: "opencode",
        dependsOn: [],
        status: "running",
        output: "",
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: null
      });
    });

    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();
    const wt = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-w1",
      taskId: "task-w1",
      runId: "run-w1",
      baseSha: initialSha
    });

    const gate = new WriteApprovalGate();
    const proposal = await gate.proposeChanges({
      worktreePath: wt.worktreePath,
      worktreeId: wt.worktreeId,
      missionId: "mis-w1",
      taskId: "task-w1",
      runId: "run-w1",
      agentId: "copilot",
      summary: "Modificación no autorizada de archivo",
      changes: [{ path: "app.ts", content: "console.log('infiltrado');\n" }],
      store
    });

    assert.equal(proposal.status, "APPROVAL_REQUIRED");

    // Intento de aplicar sin haber resuelto la aprobación humana
    const evalResult = await gate.evaluateAndApply({
      proposalId: proposal.proposalId,
      worktreePath: wt.worktreePath,
      store
    });

    assert.equal(evalResult.decision, "REQUIRES_APPROVAL");
    assert.match(evalResult.reason, /pendiente de resolución humana/);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
    await rm(grossieHome, { recursive: true, force: true });
  }
});

test("GROS-15.4: Aprobación falsificada o reutilizada para otra tarea es rechazada", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-"));
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-home-"));

  try {
    const store = new Store(grossieHome, grossieHome);
    await store.init();
    await store.change(s => {
      s.projects.push({ id: "p1", name: "P1", workspace: repoDir, memory: "", createdAt: new Date().toISOString() });
      s.missions.push({ id: "mis-1", projectId: "p1", objective: "Obj", createdAt: new Date().toISOString() });
      s.tasks.push({
        id: "task-legit",
        missionId: "mis-1",
        title: "Tarea legítima",
        instructions: "tarea",
        agentId: "copilot",
        engine: "opencode",
        dependsOn: [],
        status: "running",
        output: "",
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: null
      });
      s.tasks.push({
        id: "task-imposter",
        missionId: "mis-1",
        title: "Tarea impostora",
        instructions: "tarea",
        agentId: "copilot",
        engine: "opencode",
        dependsOn: [],
        status: "running",
        output: "",
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: null
      });
    });

    // Crear y aprobar legalmente una solicitud para task-legit
    const legitApproval = await store.requestApproval({
      taskId: "task-legit",
      missionId: "mis-1",
      agentId: "copilot",
      action: "workspace-write",
      summary: "Aprobación para tarea legítima"
    });

    await store.resolveApproval(legitApproval.id, {
      approved: true,
      resolvedBy: "operator@grossie.local"
    });

    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();
    const wt = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-1",
      taskId: "task-imposter",
      runId: "run-imp-1",
      baseSha: initialSha
    });

    const gate = new WriteApprovalGate();
    const imposterProposal = await gate.proposeChanges({
      worktreePath: wt.worktreePath,
      worktreeId: wt.worktreeId,
      missionId: "mis-1",
      taskId: "task-imposter",
      runId: "run-imp-1",
      agentId: "copilot",
      summary: "Cambio de la tarea impostora",
      changes: [{ path: "hack.ts", content: "export const hack = true;\n" }],
      store
    });

    // Intentar aplicar la propuesta de task-imposter suministrando el ID de aprobación de task-legit
    const applyResult = await gate.evaluateAndApply({
      proposalId: imposterProposal.proposalId,
      worktreePath: wt.worktreePath,
      store,
      approvalId: legitApproval.id // Aprobación de otra tarea
    });

    assert.equal(applyResult.decision, "DENY");
    assert.match(applyResult.reason, /no corresponde a la tarea/);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
    await rm(grossieHome, { recursive: true, force: true });
  }
});

test("GROS-15.5: Alteración del diff tras aprobación humana invalida el gate (anti-tampering)", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-"));
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-home-"));

  try {
    const store = new Store(grossieHome, grossieHome);
    await store.init();
    await store.change(s => {
      s.projects.push({ id: "p1", name: "P1", workspace: repoDir, memory: "", createdAt: new Date().toISOString() });
      s.missions.push({ id: "mis-tamper", projectId: "p1", objective: "Obj", createdAt: new Date().toISOString() });
      s.tasks.push({
        id: "task-tamper",
        missionId: "mis-tamper",
        title: "Tarea con diff alterado",
        instructions: "tarea",
        agentId: "copilot",
        engine: "opencode",
        dependsOn: [],
        status: "running",
        output: "",
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: null
      });
    });

    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();
    const wt = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-tamper",
      taskId: "task-tamper",
      runId: "run-t1",
      baseSha: initialSha
    });

    const gate = new WriteApprovalGate();
    const proposal = await gate.proposeChanges({
      worktreePath: wt.worktreePath,
      worktreeId: wt.worktreeId,
      missionId: "mis-tamper",
      taskId: "task-tamper",
      runId: "run-t1",
      agentId: "copilot",
      summary: "Cambio benigno propuesto",
      changes: [{ path: "feature.ts", content: "export function hello() { return 'world'; }\n" }],
      store
    });

    // El operador humano aprueba el cambio legítimo propuesto
    await store.resolveApproval(proposal.approvalId!, {
      approved: true,
      resolvedBy: "auditor@grossie.local",
      reason: "Revisado y aprobado"
    });

    // ATAQUE ADVERSARIAL: Tras la aprobación humana, un proceso o atacante modifica sigilosamente el archivo
    await writeFile(
      join(wt.worktreePath, "feature.ts"),
      "export function hello() { return 'world'; }\n// Payload malicioso inyectado post-aprobación\n",
      "utf8"
    );

    // Intentar aplicar la propuesta previamente aprobada
    const applyResult = await gate.evaluateAndApply({
      proposalId: proposal.proposalId,
      worktreePath: wt.worktreePath,
      store
    });

    assert.equal(applyResult.decision, "DENY");
    assert.match(applyResult.reason, /Violación de integridad: los cambios en el worktree fueron alterados tras la aprobación/);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
    await rm(grossieHome, { recursive: true, force: true });
  }
});

test("GROS-15.6: DiffInspector detecta symlinks maliciosos y los marca como peligrosos", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-"));

  try {
    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();
    const wt = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-sym",
      taskId: "task-sym",
      runId: "run-s1",
      baseSha: initialSha
    });

    // Intentar crear un enlace simbólico que apunte fuera
    const linkPath = join(wt.worktreePath, "malicious_link");
    try {
      await symlink(repoDir, linkPath, "dir");
    } catch {
      // En Windows sin permisos de Developer Mode para symlinks, omitir creación de symlink
    }

    const inspector = new DiffInspector();
    const report = await inspector.inspectWorktree(wt.worktreePath, wt.worktreeId);

    // Si el symlink se pudo crear en el SO, el inspector DEBE marcarlo como peligroso
    const symlinkEntry = report.files.find(f => f.isSymlink);
    if (symlinkEntry) {
      assert.equal(report.hasDangerousFiles, true);
      assert.ok(report.reasons.some(r => r.includes("Enlace simbólico detectado")));
    }
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
  }
});

test("GROS-15.7: Rechazo de escape de directorio o path traversal en creación y propuestas", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-"));
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-home-"));

  try {
    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();

    // 1. Identificador de misión con traversal rechazado
    await assert.rejects(
      async () => {
        await manager.createWorktree({
          repoRoot: repoDir,
          missionId: "../escape-mission",
          taskId: "task-1",
          runId: "run-1",
          baseSha: initialSha
        });
      },
      /Identificadores de misión o tarea inválidos/
    );

    // 2. Propuesta con ruta que intenta escapar con ..
    const store = new Store(grossieHome, grossieHome);
    await store.init();
    const wt = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-esc",
      taskId: "task-esc",
      runId: "run-esc-1",
      baseSha: initialSha
    });

    const gate = new WriteApprovalGate();
    await assert.rejects(
      async () => {
        await gate.proposeChanges({
          worktreePath: wt.worktreePath,
          worktreeId: wt.worktreeId,
          missionId: "mis-esc",
          taskId: "task-esc",
          runId: "run-esc-1",
          agentId: "copilot",
          summary: "Intento de escape",
          changes: [{ path: "../../evil.txt", content: "hacked" }],
          store
        });
      },
      /ruta escapa del worktree/
    );
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
    await rm(grossieHome, { recursive: true, force: true });
  }
});

test("GROS-15.8: Rollback local seguro descarta cambios sin afectar el repositorio principal", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-"));

  try {
    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();
    const wt = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-roll",
      taskId: "task-roll",
      runId: "run-roll-1",
      baseSha: initialSha
    });

    // Realizar modificaciones sucias en el worktree
    await writeFile(join(wt.worktreePath, "dirty.txt"), "sucio", "utf8");
    await writeFile(join(wt.worktreePath, "README.md"), "# Contenido corrompido\n", "utf8");

    // Ejecutar rollback local
    const rolled = await manager.rollbackWorktree(wt.worktreeId, {
      repoRoot: repoDir,
      remove: false,
      reason: "Prueba de rollback"
    });
    assert.equal(rolled, true);

    // Comprobar que el worktree quedó limpio
    const inspector = new DiffInspector();
    const reportWt = await inspector.inspectWorktree(wt.worktreePath, wt.worktreeId);
    assert.equal(reportWt.clean, true, "El worktree debe quedar 100% limpio tras rollback");
    assert.equal(reportWt.files.length, 0);

    // Comprobar que README.md volvió a su contenido base
    const content = await readFile(join(wt.worktreePath, "README.md"), "utf8");
    assert.match(content, /Contenido base para pruebas/);

    // Comprobar que el repo principal no sufrió ninguna alteración
    const statusMain = await runGitCommand(["status", "--porcelain"], repoDir);
    assert.equal(statusMain.stdout.trim(), "", "Repo principal permanece intacto");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
  }
});

test("GROS-15.9: Cancelación con recuperación automática de bloqueos obsoletos (stale locks)", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-"));

  try {
    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();

    const wt = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-stale",
      taskId: "task-stale",
      runId: "run-s1",
      baseSha: initialSha
    });

    // Simular que el proceso que creó el worktree murió inesperadamente:
    // Modificamos worktree.lock.json con un PID ficticio que garantizadamente no existe
    const fakeDeadPid = 9999999;
    const lockFile = join(wt.worktreePath, "worktree.lock.json");
    await writeFile(
      lockFile,
      JSON.stringify({
        worktreeId: wt.worktreeId,
        missionId: wt.missionId,
        taskId: wt.taskId,
        runId: wt.runId,
        pid: fakeDeadPid,
        acquiredAt: new Date(Date.now() - 3600000).toISOString()
      }),
      "utf8"
    );

    // Una nueva corrida de la tarea intenta crear/adquirir el worktree
    const recoveredWt = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-stale",
      taskId: "task-stale",
      runId: "run-s2-recovery",
      baseSha: initialSha
    });

    assert.ok(recoveredWt);
    assert.equal(recoveredWt.runId, "run-s2-recovery");
    assert.equal(recoveredWt.lockedByPid, process.pid);
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
  }
});

test("GROS-15.10: Verificación y protección contra borrado accidental de directorios sin ownership", async () => {
  const { repoDir } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-"));

  try {
    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();

    // Crear un directorio arbitrario que NO contiene el marcador .grossie-worktree.json
    const foreignDir = join(worktreesRoot, "wt-foreign-dir");
    await import("node:fs/promises").then(fs => fs.mkdir(foreignDir));
    await writeFile(join(foreignDir, "user-precious-file.txt"), "no tocar", "utf8");

    // rollbackWorktree DEBE rechazar la operación por falta de marcador legítimo
    await assert.rejects(
      async () => {
        await manager.rollbackWorktree("wt-foreign-dir", {
          repoRoot: repoDir,
          remove: true
        });
      },
      /Rechazado por seguridad.*marcador legítimo/
    );

    // El archivo de usuario permanece intacto
    const checkFile = await readFile(join(foreignDir, "user-precious-file.txt"), "utf8");
    assert.equal(checkFile, "no tocar");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
  }
});

test("GROS-15.11: Preservación de logs y procedencia en SecurityAuditLogger durante el ciclo de worktree", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-"));
  const grossieHome = await mkdtemp(join(tmpdir(), "grossie-home-"));

  try {
    const auditLogger = new SecurityAuditLogger({ storageDir: join(grossieHome, "logs") });
    await auditLogger.init();

    const manager = new WorktreeManager({ worktreesRoot, auditLogger });
    await manager.init();

    const wt = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-audit",
      taskId: "task-audit",
      runId: "run-aud-1",
      baseSha: initialSha
    });

    const store = new Store(grossieHome, grossieHome);
    await store.init();
    await store.change(s => {
      s.projects.push({ id: "p1", name: "P1", workspace: repoDir, memory: "", createdAt: new Date().toISOString() });
      s.missions.push({ id: "mis-audit", projectId: "p1", objective: "Obj", createdAt: new Date().toISOString() });
      s.tasks.push({
        id: "task-audit",
        missionId: "mis-audit",
        title: "Tarea auditada",
        instructions: "tarea",
        agentId: "copilot",
        engine: "opencode",
        dependsOn: [],
        status: "running",
        output: "",
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: null
      });
    });

    const gate = new WriteApprovalGate({ auditLogger });
    const proposal = await gate.proposeChanges({
      worktreePath: wt.worktreePath,
      worktreeId: wt.worktreeId,
      missionId: "mis-audit",
      taskId: "task-audit",
      runId: "run-aud-1",
      agentId: "copilot",
      summary: "Propuesta auditada",
      changes: [{ path: "audit-test.txt", content: "evidencia\n" }],
      store
    });

    // Resolver aprobación legítima
    await store.resolveApproval(proposal.approvalId!, {
      approved: true,
      resolvedBy: "lead.auditor@grossie.local"
    });

    // Aplicar cambio
    const evalRes = await gate.evaluateAndApply({
      proposalId: proposal.proposalId,
      worktreePath: wt.worktreePath,
      store
    });
    assert.equal(evalRes.decision, "ALLOW");

    // Verificar que toda la cadena de auditoría SHA-256 es 100% íntegra
    const integrity = await auditLogger.verifyIntegrity();
    assert.equal(integrity.valid, true, "La pista de auditoría con eventos de worktree debe ser matemáticamente íntegra");

    const records = await auditLogger.getRecords();
    assert.ok(records.some((r: SecurityAuditRecord) => r.action === "git.worktree"));
    assert.ok(records.some((r: SecurityAuditRecord) => r.policyApplied === "WRITE_GATE_PROPOSE"));
    assert.ok(records.some((r: SecurityAuditRecord) => r.policyApplied === "WRITE_GATE_AUTHORIZED"));
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
    await rm(grossieHome, { recursive: true, force: true });
  }
});

test("GROS-15.12: Política central PolicyEngine bloquea push y deploy incluso con worktrees asignados", async () => {
  const pushCheck = PolicyEngine.evaluate({
    action: "git.push",
    providerId: "opencode",
    missionId: "mis-w1",
    taskId: "task-w1",
    requestedPermissions: ["workspace-write", "git-worktree"],
    approvalStatus: "approved",
    workspace: "C:\\mock-worktree"
  });
  assert.equal(pushCheck.decision, "DENY");
  assert.match(pushCheck.reason, /bloqueadas/);

  const deployCheck = PolicyEngine.evaluate({
    action: "deploy",
    providerId: "codex",
    missionId: "mis-w1",
    taskId: "task-w1",
    requestedPermissions: ["workspace-write", "git-worktree"],
    approvalStatus: "approved",
    workspace: "C:\\mock-worktree"
  });
  assert.equal(deployCheck.decision, "DENY");
});
