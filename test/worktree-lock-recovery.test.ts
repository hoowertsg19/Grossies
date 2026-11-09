import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeManager, runGitCommand } from "../src/worktree/index.ts";

async function createSyntheticGitRepo(): Promise<{ repoDir: string; initialSha: string }> {
  const repoDir = await mkdtemp(join(tmpdir(), "grossie-lock-repo-"));
  await runGitCommand(["init", "-b", "main"], repoDir);
  await runGitCommand(["config", "user.name", "Lock Tester"], repoDir);
  await runGitCommand(["config", "user.email", "locktester@grossie.local"], repoDir);
  await writeFile(join(repoDir, "README.md"), "# Lock Test Fixture\n", "utf8");
  await runGitCommand(["add", "README.md"], repoDir);
  await runGitCommand(["commit", "-m", "Commit inicial"], repoDir);
  const rev = await runGitCommand(["rev-parse", "HEAD"], repoDir);
  return { repoDir, initialSha: rev.stdout.trim() };
}

test("GROS-16-LOCK.1: Un proceso vivo y legítimo conserva su lock aunque supere el TTL (no hay eliminación)", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-ttl-"));

  try {
    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();

    const wt = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-live-ttl",
      taskId: "task-live",
      runId: "run-orig-1",
      baseSha: initialSha
    });

    // Simular que el lock tiene 5 horas de antigüedad (superando con creces cualquier TTL),
    // pero el proceso propietario sigue siendo process.pid (vivo y legítimo).
    const lockFile = join(wt.worktreePath, "worktree.lock.json");
    const fiveHoursAgo = new Date(Date.now() - 5 * 3600_000).toISOString();
    await writeFile(
      lockFile,
      JSON.stringify({
        worktreeId: wt.worktreeId,
        missionId: wt.missionId,
        taskId: wt.taskId,
        runId: wt.runId,
        pid: process.pid,
        acquiredAt: fiveHoursAgo,
        processStartTime: Date.now() - Math.floor(process.uptime() * 1000)
      }),
      "utf8"
    );

    // Escribir un archivo de trabajo en el worktree
    const sentinelFile = join(wt.worktreePath, "in-progress-work.txt");
    await writeFile(sentinelFile, "trabajo en curso activo", "utf8");

    // Otra tarea intenta adquirir o reclamar el worktree
    await assert.rejects(
      async () => {
        await manager.createWorktree({
          repoRoot: repoDir,
          missionId: "mis-live-ttl",
          taskId: "task-live",
          runId: "run-challenger-2",
          baseSha: initialSha
        });
      },
      /EWORKTREE_LOCKED/,
      "Debe rechazar la adquisición mientras el proceso propietario siga vivo, sin importar el TTL"
    );

    // El archivo de trabajo del proceso activo NO debe haber sido eliminado ni reseteado
    const sentinelContent = await readFile(sentinelFile, "utf8");
    assert.equal(sentinelContent, "trabajo en curso activo");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
  }
});

test("GROS-16-LOCK.2: Bloqueo con PID muerto permite recuperación segura tras verificar ownership", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-dead-"));

  try {
    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();

    const wt = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-dead-pid",
      taskId: "task-dead",
      runId: "run-dead-1",
      baseSha: initialSha
    });

    // Simular que el proceso murió con PID inactivo
    const deadPid = 9999991;
    const lockFile = join(wt.worktreePath, "worktree.lock.json");
    await writeFile(
      lockFile,
      JSON.stringify({
        worktreeId: wt.worktreeId,
        missionId: wt.missionId,
        taskId: wt.taskId,
        runId: wt.runId,
        pid: deadPid,
        acquiredAt: new Date(Date.now() - 3600_000).toISOString()
      }),
      "utf8"
    );

    // El nuevo proceso puede recuperar el worktree porque el propietario ya no controla el recurso
    const recovered = await manager.createWorktree({
      repoRoot: repoDir,
      missionId: "mis-dead-pid",
      taskId: "task-dead",
      runId: "run-recovery-2",
      baseSha: initialSha
    });

    assert.ok(recovered);
    assert.equal(recovered.runId, "run-recovery-2");
    assert.equal(recovered.lockedByPid, process.pid);

    // El nuevo lock debe reflejar el PID vivo actual
    const updatedLock = JSON.parse(await readFile(lockFile, "utf8"));
    assert.equal(updatedLock.pid, process.pid);
    assert.equal(updatedLock.runId, "run-recovery-2");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
  }
});

test("GROS-16-LOCK.3: Adquisiciones concurrentes atómicas resuelven exclusión mutua sin corrupción", async () => {
  const { repoDir, initialSha } = await createSyntheticGitRepo();
  const worktreesRoot = await mkdtemp(join(tmpdir(), "grossie-worktrees-race-"));

  try {
    const manager = new WorktreeManager({ worktreesRoot });
    await manager.init();

    // Lanzar dos llamadas simultáneas a createWorktree para el mismo worktreeId
    const results = await Promise.allSettled([
      manager.createWorktree({
        repoRoot: repoDir,
        missionId: "mis-race",
        taskId: "task-race",
        runId: "run-racer-A",
        baseSha: initialSha
      }),
      manager.createWorktree({
        repoRoot: repoDir,
        missionId: "mis-race",
        taskId: "task-race",
        runId: "run-racer-B",
        baseSha: initialSha
      })
    ]);

    const fulfilled = results.filter(r => r.status === "fulfilled");
    const rejected = results.filter(r => r.status === "rejected");

    // Exactamente una debe ganar y la otra debe ser rechazada con EWORKTREE_LOCKED
    assert.equal(fulfilled.length, 1, "Exactamente una adquisición debe tener éxito");
    assert.equal(rejected.length, 1, "La adquisición concurrente perdedora debe ser rechazada");
    assert.match(
      (rejected[0] as PromiseRejectedResult).reason.message,
      /EWORKTREE_LOCKED/
    );

    // Comprobar que el lock file resultante es válido y coherente
    const candidatePath = join(worktreesRoot, "wt-mis-race-task-race", "worktree.lock.json");
    const lockRaw = await readFile(candidatePath, "utf8");
    const parsedLock = JSON.parse(lockRaw);
    assert.equal(parsedLock.pid, process.pid);
    assert.ok(parsedLock.runId === "run-racer-A" || parsedLock.runId === "run-racer-B");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreesRoot, { recursive: true, force: true });
  }
});
