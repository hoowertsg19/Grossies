import { randomUUID } from "node:crypto";
import type { Task } from "./domain.ts";

/** Router inicial: reglas locales sin consumir cuota. NO afirma ejecutar modelos. */
export function planMission(missionId: string, objective: string): Task[] {
  const now = new Date().toISOString();
  const make = (title: string, instructions: string, agentId: string, engine: Task["engine"], dependsOn: string[] = []): Task => ({
    id: randomUUID(), missionId, title, instructions, agentId, engine, dependsOn,
    status: "pending", output: "", error: null, createdAt: now, finishedAt: null
  });
  const scout = make("Explorar el proyecto", `Identifica módulos, rutas, dependencias, arquitectura existente y posibles riesgos relacionados con: ${objective}. Solo analiza; no modifiques archivos.`, "luna", "codex");
  const architect = make("Diseñar la solución", `Propón un diseño mínimo, contratos, fases y criterios verificables para: ${objective}. No edites archivos.`, "sol", "codex", [scout.id]);
  const implementer = make("Preparar implementación con OpenCode", `A partir del análisis y arquitectura, prepara la propuesta de implementación para: ${objective}. En la versión 0.1 este paso es traspaso MANUAL; no se ejecuta ninguna IA por detrás.`, "copilot", "manual", [architect.id]);
  const qa = make("Verificar el plan y los riesgos", `Revisa la propuesta de implementación de: ${objective}. Busca vacíos, riesgos, casos de prueba y contradicciones. Solo lectura, sin cambios de código.`, "qa", "codex", [implementer.id]);
  return [scout, architect, implementer, qa];
}

export function canStart(task: Task, tasks: Task[]): boolean {
  return task.status === "pending" && task.dependsOn.every(id => tasks.find(t => t.id === id)?.status === "completed");
}

export function taskRoute(task: Task): string {
  return task.engine === "codex" ? "Codex CLI (solo lectura)" : task.engine === "manual" ? "Traspaso manual" : "OpenCode";
}
