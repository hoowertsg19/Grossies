import { spawn } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Task } from "./domain.ts";
import { Store } from "./store.ts";
import { buildContext } from "./context.ts";
import { canStart } from "./planner.ts";

const live = new Map<string, ReturnType<typeof spawn>>();
const MAX_RUNTIME_MS = 5 * 60 * 1000;
const OUTPUT_CAP = 15_000;

export function isRunning(taskId: string) { return live.has(taskId); }

export async function executeCodex(store: Store, taskId: string) {
  let task!: Task;
  let prompt = "";
  let workspace = "";
  await store.change(s => {
    const found = s.tasks.find(t => t.id === taskId);
    if (!found || found.engine !== "codex" || !canStart(found, s.tasks)) throw new Error("Tarea no habilitada para ejecución en Codex");
    const mission = s.missions.find(m => m.id === found.missionId)!;
    const project = s.projects.find(p => p.id === mission.projectId)!;
    task = structuredClone(found);
    workspace = project.workspace;
    prompt = buildContext(s, found);
    found.status = "running";
    found.error = null;
    store.event(s, "task.started", `Codex inició análisis en solo lectura: ${found.title}`, found.id);
  });
  await mkdir(join(store.home, "logs"), { recursive: true });
  const logFile = join(store.home, "logs", `${task.id}.jsonl`);
  const command = process.platform === "win32" ? "codex.cmd" : "codex";
  const args = ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--json", "-"];
  const child = spawn(command, args, {
    cwd: workspace,
    shell: process.platform === "win32", // comando y parámetros fijos; prompt por stdin
    windowsHide: true,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"]
  });
  live.set(taskId, child);
  const timer = setTimeout(() => child.kill(), MAX_RUNTIME_MS);
  let stdoutBuf = "";
  let finalText = "";
  let stderr = "";
  let logSize = 0;
  const absorb = (line: string) => {
    logSize += Buffer.byteLength(line);
    if (logSize < 3_000_000) void appendFile(logFile, `${line}\n`).catch(() => {});
    try {
      const event = JSON.parse(line);
      if (event.type === "item.completed" && event.item?.type === "agent_message" && typeof event.item?.text === "string") finalText = event.item.text;
      if (event.type === "turn.completed" && event.usage) {
        // Uso de tokens no se presenta como porcentaje de cuota.
      }
    } catch { /* línea de evento no JSON: se conserva en el log */ }
  };
  child.stdout.on("data", chunk => {
    stdoutBuf += chunk.toString();
    let end;
    while ((end = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, end);
      stdoutBuf = stdoutBuf.slice(end + 1);
      absorb(line);
    }
  });
  child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-3000); });
  child.stdin.on("error", () => {});
  child.stdin.end(prompt);
  child.on("error", error => { stderr = `${stderr}\n${error.message}`; });
  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.on("close", (code, signal) => resolve({ code, signal })));
  clearTimeout(timer);
  live.delete(taskId);
  if (stdoutBuf.trim()) absorb(stdoutBuf.trim());
  await store.change(s => {
    const current = s.tasks.find(t => t.id === taskId)!;
    current.finishedAt = new Date().toISOString();
    current.output = finalText.slice(0, OUTPUT_CAP);
    current.status = outcome.code === 0 ? "completed" : "failed";
    current.error = outcome.code === 0 ? null : (stderr || `Proceso finalizó con código ${outcome.code ?? "desconocido"}`).slice(-1000);
    store.event(s, current.status === "completed" ? "task.completed" : "task.failed", `${current.title}: ${current.status}`, current.id);
  });
}
