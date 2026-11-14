import { apiRequest, grossieStore } from "../bridge/grossie-store-bridge.ts";
import type { GrossieUiSnapshot } from "../types.ts";
import {
  el,
  qs,
  renderAgentInspector,
  renderCheckpointsAndVerification,
  renderFallback2DOffice,
  renderProviders,
  renderTaskList
} from "./dashboard-renderers.ts";

let manualTaskId: string | null = null;

function renderStatsAndProjects(snap: GrossieUiSnapshot): void {
  if (!snap.state) return;

  const agentCount = qs<HTMLElement>("#agentCount");
  const missionCount = qs<HTMLElement>("#missionCount");
  const finishedCount = qs<HTMLElement>("#finishedCount");
  if (agentCount) agentCount.textContent = String(snap.state.agents.length);
  if (missionCount) missionCount.textContent = String(snap.state.missions.length);
  if (finishedCount) {
    finishedCount.textContent = String(
      snap.state.tasks.filter(t => t.status === "completed").length
    );
  }

  const project = grossieStore.activeProject();
  if (!project) return;

  const projectList = qs<HTMLElement>("#projectList");
  const missionProject = qs<HTMLSelectElement>("#missionProject");
  if (projectList && missionProject) {
    projectList.replaceChildren();
    missionProject.replaceChildren();
    for (const p of snap.state.projects) {
      const b = el("button", `project-item ${p.id === project.id ? "active" : ""}`, p.name);
      b.onclick = () => grossieStore.selectProject(p.id);
      projectList.append(b);

      const opt = el("option", "", p.name);
      opt.value = p.id;
      missionProject.append(opt);
    }
    missionProject.value = project.id;
  }

  const missionPicker = qs<HTMLSelectElement>("#missionPicker");
  if (missionPicker) {
    missionPicker.replaceChildren();
    const missions = grossieStore.missionsForProject();
    if (missions.length === 0) {
      const o = el("option", "", "Sin misión");
      o.value = "";
      missionPicker.append(o);
    } else {
      for (const m of missions) {
        const o = el("option", "", m.objective.slice(0, 55));
        o.value = m.id;
        missionPicker.append(o);
      }
      if (snap.selectedMissionId) {
        missionPicker.value = snap.selectedMissionId;
      }
    }
  }

  const memoryText = project.memory || "";
  for (const id of ["#memoryPreview", "#memoryPage"]) {
    const area = qs<HTMLTextAreaElement>(id);
    if (area && document.activeElement !== area && area.value !== memoryText) {
      area.value = memoryText;
    }
  }
}

function renderEvents(snap: GrossieUiSnapshot): void {
  const list = qs<HTMLElement>("#eventList");
  if (!list || !snap.state) return;
  list.replaceChildren();

  const events = [...snap.state.events].reverse();
  if (events.length === 0) {
    list.append(el("div", "empty", "Todavía no hay eventos registrados."));
    return;
  }
  for (const e of events) {
    const box = el("div", "event-item");
    box.append(
      el("span", "event-time", new Date(e.at).toLocaleString("es-NI")),
      el("span", "event-message", `${e.kind}: ${e.message}`)
    );
    list.append(box);
  }
}

function renderToast(snap: GrossieUiSnapshot): void {
  const toastEl = qs<HTMLElement>("#toast");
  if (!toastEl) return;
  if (!snap.toast) {
    toastEl.className = "toast";
    toastEl.textContent = "";
    return;
  }
  toastEl.textContent = snap.toast.text;
  toastEl.className = `toast visible ${snap.toast.isError ? "error" : ""}`;
}

function renderDashboard(snap: GrossieUiSnapshot): void {
  renderToast(snap);
  renderProviders(snap);
  if (!snap.state) return;

  renderStatsAndProjects(snap);
  renderFallback2DOffice(snap);
  renderAgentInspector(snap);
  renderTaskList(snap, taskId => {
    manualTaskId = taskId;
    qs<HTMLElement>("#manualModal")?.classList.remove("hidden");
  });
  renderEvents(snap);
  renderCheckpointsAndVerification(snap);
}

export function initDashboardController(): void {
  grossieStore.subscribe(() => {
    renderDashboard(grossieStore.getSnapshot());
  });

  const missionForm = qs<HTMLFormElement>("#missionForm");
  missionForm?.addEventListener("submit", ev => {
    ev.preventDefault();
    void grossieStore.runAction(async () => {
      const projectSelect = qs<HTMLSelectElement>("#missionProject");
      const objectiveInput = qs<HTMLTextAreaElement>("#objective");
      const prefSelect = qs<HTMLSelectElement>("#missionProviderPref");
      const riskSelect = qs<HTMLSelectElement>("#missionRiskTier");
      const openCodeCheck = qs<HTMLInputElement>("#enableOpenCodeExec");

      const projectId = projectSelect?.value || grossieStore.getSnapshot().selectedProjectId;
      const providerPref = prefSelect?.value || "auto";
      const riskTier = riskSelect?.value || "medium";
      const enableOpenCodeExecution = Boolean(openCodeCheck?.checked);

      const result = await apiRequest<{ id: string; tasksCount: number }>("/api/missions", "POST", {
        projectId,
        objective: objectiveInput?.value || "",
        preferences: {
          preferredProvider: providerPref === "auto" ? undefined : providerPref,
          routingStrategy: providerPref,
          riskTier,
          enableOpenCodeExecution
        }
      });

      grossieStore.selectProject(projectId);
      grossieStore.selectMission(result.id);
      if (objectiveInput) objectiveInput.value = "";
      grossieStore.notifyToast(
        `Misión planificada con Router Senior v1 (${result.tasksCount} tareas divididas de forma determinista).`
      );
    });
  });

  qs<HTMLSelectElement>("#missionProject")?.addEventListener("change", ev => {
    const val = (ev.target as HTMLSelectElement).value;
    grossieStore.selectProject(val);
  });

  qs<HTMLSelectElement>("#missionPicker")?.addEventListener("change", ev => {
    const val = (ev.target as HTMLSelectElement).value;
    grossieStore.selectMission(val || null);
  });

  const saveMemoryFrom = (selector: string) => {
    const area = qs<HTMLTextAreaElement>(selector);
    const active = grossieStore.activeProject();
    if (!area || !active) return;
    void grossieStore.runAction(async () => {
      await apiRequest(`/api/projects/${active.id}/memory`, "PATCH", { memory: area.value });
      grossieStore.notifyToast("Memoria persistida en disco.");
    });
  };

  qs<HTMLButtonElement>("#saveMemory")?.addEventListener("click", () => saveMemoryFrom("#memoryPreview"));
  qs<HTMLButtonElement>("#saveMemoryPage")?.addEventListener("click", () => saveMemoryFrom("#memoryPage"));
  qs<HTMLButtonElement>("#refreshProviders")?.addEventListener("click", () => {
    void grossieStore.refreshProviders(true);
  });
  qs<HTMLButtonElement>("#refreshProvidersFull")?.addEventListener("click", () => {
    void grossieStore.refreshProviders(true);
  });
  qs<HTMLButtonElement>("#refreshCheckpointsBtn")?.addEventListener("click", () => {
    void grossieStore.runAction(async () => {
      await grossieStore.fetchCheckpointData();
      grossieStore.notifyToast("Checkpoints actualizados desde disco.");
    });
  });

  qs<HTMLButtonElement>("#newProjectButton")?.addEventListener("click", () => {
    qs<HTMLElement>("#modal")?.classList.remove("hidden");
  });
  qs<HTMLButtonElement>("#cancelModal")?.addEventListener("click", () => {
    qs<HTMLElement>("#modal")?.classList.add("hidden");
  });
  qs<HTMLButtonElement>("#cancelManual")?.addEventListener("click", () => {
    qs<HTMLElement>("#manualModal")?.classList.add("hidden");
  });

  qs<HTMLFormElement>("#projectForm")?.addEventListener("submit", ev => {
    ev.preventDefault();
    void grossieStore.runAction(async () => {
      const nameInput = qs<HTMLInputElement>("#projectName");
      const wsInput = qs<HTMLInputElement>("#projectWorkspace");
      const res = await apiRequest<{ id: string }>("/api/projects", "POST", {
        name: nameInput?.value || "",
        workspace: wsInput?.value || ""
      });
      grossieStore.selectProject(res.id);
      qs<HTMLElement>("#modal")?.classList.add("hidden");
      qs<HTMLFormElement>("#projectForm")?.reset();
      grossieStore.notifyToast("Proyecto registrado localmente.");
    });
  });

  qs<HTMLFormElement>("#manualForm")?.addEventListener("submit", ev => {
    ev.preventDefault();
    if (!manualTaskId) return;
    const taskId = manualTaskId;
    void grossieStore.runAction(async () => {
      const outputArea = qs<HTMLTextAreaElement>("#manualOutput");
      await apiRequest(`/api/tasks/${taskId}/complete-manual`, "POST", {
        output: outputArea?.value || ""
      });
      qs<HTMLElement>("#manualModal")?.classList.add("hidden");
      if (outputArea) outputArea.value = "";
      manualTaskId = null;
      grossieStore.notifyToast("Traspaso guardado; la siguiente tarea recibe ese contexto.");
    });
  });

  document.querySelectorAll<HTMLButtonElement>(".nav").forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll(".nav").forEach(x => x.classList.remove("active"));
      document.querySelectorAll(".view").forEach(x => x.classList.remove("active-view"));
      btn.classList.add("active");
      const viewName = btn.dataset.view;
      if (viewName) {
        document.getElementById(viewName)?.classList.add("active-view");
      }
    };
  });

  void grossieStore.refresh();
  void grossieStore.refreshProviders(false);
  grossieStore.startPassivePolling();
}
