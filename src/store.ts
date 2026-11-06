import { promises as fs } from "node:fs";
import { resolve, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { GrossieState, EventLog } from "./domain.ts";
import { AGENTS } from "./domain.ts";

export class Store {
  private file: string;
  readonly home: string;
  private workspace: string;
  private data: GrossieState | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(home: string, workspace: string) { this.home = home; this.workspace = workspace; this.file = join(home, "state.json"); }
  async init() {
    await fs.mkdir(this.home, { recursive: true });
    try {
      this.data = JSON.parse(await fs.readFile(this.file, "utf8")) as GrossieState;
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      this.data = { version: 1, agents: AGENTS, projects: [{ id: "grossie", name: "Grossie (demo local)", workspace: resolve(this.workspace), memory: "Grossie es un coordinador de agentes. Priorizar seguridad, verificación y contexto persistente.", createdAt: new Date().toISOString() }], missions: [], tasks: [], events: [] };
      await this.save();
    }
    // Una caída o reinicio no puede dejar una tarea marcada como en ejecución eternamente.
    let recovered = false;
    for (const t of this.data!.tasks) if (t.status === "running") { t.status = "interrupted"; t.error = "Proceso interrumpido; revisar antes de reintentar."; recovered = true; }
    if (recovered) await this.save();
  }
  snapshot(): GrossieState { return structuredClone(this.data!); }
  async change(fn: (s: GrossieState) => void | Promise<void>): Promise<GrossieState> {
    const p = this.queue.then(async () => {
      await fn(this.data!);
      this.data!.events = this.data!.events.slice(-150);
      await this.save();
      return this.snapshot();
    });
    this.queue = p.catch(() => {});
    return p;
  }
  private async save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(this.data, null, 2), "utf8");
    await fs.rename(tmp, this.file);
  }
  event(s: GrossieState, kind: string, message: string, taskId?: string): EventLog {
    const ev: EventLog = { id: randomUUID(), at: new Date().toISOString(), kind, message, ...(taskId ? { taskId } : {}) };
    s.events.push(ev);
    return ev;
  }
}
