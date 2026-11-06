"use strict";
let state = null;
let selectedProjectId = "grossie";
let selectedMissionId = null;
let selectedAgentId = "astra";
let manualTaskId = null;
let providers = null;
let busy = false;

const $ = (selector) => document.querySelector(selector);
const node = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};
const put = (parent, ...children) => children.forEach(c => parent.append(c));
function message(text, error = false) {
  const el = $("#toast"); el.textContent = text; el.className = `toast visible ${error ? "error" : ""}`;
  clearTimeout(message.timer); message.timer = setTimeout(() => { el.className = "toast"; }, 4100);
}
async function api(path, method = "GET", data) {
  const res = await fetch(path, { method, headers: data === undefined ? undefined : { "Content-Type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data), cache: "no-store" });
  const obj = await res.json();
  if (!res.ok) throw new Error(obj.error || `HTTP ${res.status}`);
  return obj;
}
async function action(fn) {
  if (busy) return;
  busy = true;
  try { await fn(); await refresh(); } catch (e) { message(e.message, true); } finally { busy = false; }
}
function activeProject() { return state?.projects.find(p => p.id === selectedProjectId) || state?.projects[0]; }
function missionsForProject() { return (state?.missions || []).filter(m => m.projectId === activeProject()?.id); }
function selectedMission() { return missionsForProject().find(m => m.id === selectedMissionId) || null; }
function agentTask(agent) { return state.tasks.find(t => t.agentId === agent.id && t.status === "running") || null; }
function figureHtml() { return `<div class="mini-figure" aria-hidden="true"><div class="mini-hair"></div><div class="mini-face"></div><div class="mini-neck"></div><div class="mini-arm left"></div><div class="mini-arm right"></div><div class="mini-torso"></div><div class="mini-legs"><i></i><i></i></div></div><div class="desk"><div class="monitor"></div></div>`; }
const roleNames = { director: "Director", scout: "Explorador", architect: "Arquitecto", implementer: "Ejecutor", reviewer: "Verificador" };
function renderOffice() {
  const grid = $("#agentGrid"); grid.replaceChildren();
  for (const a of state.agents) {
    const seat = node("button", `agent-seat ${selectedAgentId === a.id ? "selected" : ""}`);
    seat.type = "button";
    seat.dataset.color = a.visual;
    const run = agentTask(a);
    const dot = node("i", `seat-dot ${run ? "busy" : a.enabled ? "planned" : ""}`);
    seat.innerHTML = figureHtml(); // Plantilla estática, sin datos externos.
    seat.prepend(dot);
    put(seat, node("div", "seat-name", a.name), node("div", "seat-role", run ? "Trabajando" : roleNames[a.role]));
    seat.setAttribute("aria-label", `Ver agente ${a.name}`);
    seat.onclick = () => { selectedAgentId = a.id; renderOffice(); renderAgent(); };
    grid.append(seat);
  }
}
function renderAgent() {
  const agent = state.agents.find(a => a.id === selectedAgentId) || state.agents[0];
  const target = $("#selectedAgent"); target.replaceChildren();
  const running = agentTask(agent);
  put(target, node("div", "detail-name", agent.name), node("div", "detail-label", "ROL"), node("div", "detail-value", roleNames[agent.role]), node("div", "detail-label", "PROVEEDOR / MOTOR"), node("div", "detail-value", agent.engine.toUpperCase()), node("div", "detail-label", "MODELO"), node("div", "detail-value", agent.preferredModel || "No fijado: se usa el configurado en el proveedor"), node("div", "detail-label", "ESTADO"), node("div", "detail-value", running ? `Ejecutando: ${running.title}` : agent.enabled ? "Disponible para planificación" : "Próxima integración"));
  const note = node("div", "detail-note", agent.id === "astra" ? "Astra es el director previsto. En v0.1 el router es local y determinista: NO consume cuota de Astra." : agent.id === "argon" ? "Integración con Antigravity pendiente de una vía autorizada. No se reutilizan cookies ni credenciales privadas." : agent.id === "copilot" ? "El traspaso a OpenCode es manual en v0.1. La ejecución automática llega con worktrees y controles de permisos." : "Los nombres representan roles previstos, no verifican el modelo real. En v0.1 Codex usa su modelo predeterminado.");
  target.append(note);
}
function renderProjects() {
  const project = activeProject();
  if (!project) return;
  const list = $("#projectList"); list.replaceChildren();
  const select = $("#missionProject"); select.replaceChildren();
  state.projects.forEach(p => {
    const b = node("button", `project-item ${p.id === project.id ? "active" : ""}`, p.name);
    b.onclick = () => { selectedProjectId = p.id; selectedMissionId = null; render(); };
    list.append(b);
    const opt = node("option", "", p.name); opt.value = p.id; select.append(opt);
  });
  select.value = project.id;
  const missionPicker = $("#missionPicker");
  missionPicker.replaceChildren();
  const missions = missionsForProject();
  if (!selectedMissionId || !missions.some(m => m.id === selectedMissionId)) selectedMissionId = missions[0]?.id || null;
  if (missions.length === 0) { const o = node("option", "", "Sin misión"); missionPicker.append(o); }
  missions.forEach(m => { const o = node("option", "", m.objective.slice(0, 55)); o.value = m.id; missionPicker.append(o); });
  if (selectedMissionId) missionPicker.value = selectedMissionId;
}
function renderMemory() {
  const memory = activeProject()?.memory || "";
  for (const el of [$("#memoryPreview"), $("#memoryPage")]) if (document.activeElement !== el && el.value !== memory) el.value = memory;
}
function renderTasks() {
  const list = $("#taskList"); list.replaceChildren();
  const mission = selectedMission();
  if (!mission) { list.append(node("div", "empty", "Crea una misión para ver su plan de trabajo.")); return; }
  const tasks = state.tasks.filter(t => t.missionId === mission.id);
  for (const t of tasks) {
    const wrap = node("div", "task-item");
    const head = node("div", "task-top");
    const titleBlock = node("div");
    put(titleBlock, node("div", "task-title", t.title), node("div", "task-meta", `${state.agents.find(a => a.id === t.agentId)?.name || t.agentId} · ${t.engine === "codex" ? "Codex (solo lectura)" : "Traspaso manual"}`));
    put(head, titleBlock, node("span", `state ${t.status}`, { pending: "PENDIENTE", running: "TRABAJANDO", completed: "COMPLETADA", failed: "FALLÓ", interrupted: "INTERRUMPIDA" }[t.status]));
    wrap.append(head);
    if (t.error) wrap.append(node("div", "task-error", t.error));
    if (t.output) wrap.append(node("div", "task-output", t.output));
    const actions = node("div", "task-actions");
    const available = t.status === "pending" && t.dependsOn.every(id => state.tasks.find(x => x.id === id)?.status === "completed");
    if (available && t.engine === "codex") {
      const b = node("button", "primary-btn", "Ejecutar Codex · solo lectura");
      b.onclick = () => action(async () => { await api(`/api/tasks/${t.id}/run`, "POST", {}); message("Tarea enviada a Codex. No se habilitan escrituras."); });
      actions.append(b);
    }
    if (available && t.engine === "manual") {
      const b = node("button", "secondary-btn", "Registrar resultado de OpenCode");
      b.onclick = () => { manualTaskId = t.id; $("#manualModal").classList.remove("hidden"); };
      actions.append(b);
    }
    if (t.status === "completed" && t.output) {
      const b = node("button", "secondary-btn", "Aprobar para memoria");
      b.onclick = () => action(async () => { await api(`/api/tasks/${t.id}/promote-memory`, "POST", {}); message("Resultado incorporado a la memoria aprobada."); });
      actions.append(b);
    }
    if (["failed", "interrupted"].includes(t.status)) {
      const b = node("button", "secondary-btn", "Habilitar reintento");
      b.onclick = () => action(async () => { await api(`/api/tasks/${t.id}/retry`, "POST", {}); message("Puedes volver a ejecutar la tarea."); });
      actions.append(b);
    }
    if (actions.children.length) wrap.append(actions);
    else if (t.status === "pending") wrap.append(node("div", "task-meta", "Bloqueada hasta completar las tareas previas."));
    list.append(wrap);
  }
}
function renderEvents() {
  const list = $("#eventList"); list.replaceChildren();
  const events = [...state.events].reverse();
  if (!events.length) list.append(node("div", "empty", "Todavía no hay eventos."));
  for (const e of events) {
    const box = node("div", "event-item");
    put(box, node("span", "event-time", new Date(e.at).toLocaleString("es-NI")), node("span", "event-message", `${e.kind}: ${e.message}`));
    list.append(box);
  }
}
function renderProviders() {
  for (const selector of ["#providerPreview", "#providerFull"]) {
    const target = $(selector); target.replaceChildren();
    const entries = [["Codex / ChatGPT Plus", providers?.codex?.installed || "Sin comprobar"],["OpenCode / Copilot", providers?.opencode?.installed || "Sin comprobar"],["Antigravity / Google", "No integrado"]];
    for (const [name, version] of entries) {
      const box = node("div", "provider-item");
      const head = node("div", "provider-name"); put(head, node("span", "", name), node("span", "", "Cuota: N/D"));
      put(box, head, node("div", "provider-meta", `Herramienta: ${version}`), node("div", "quota-unknown"));
      target.append(box);
    }
  }
}
function render() {
  if (!state) return;
  $("#agentCount").textContent = state.agents.length;
  $("#missionCount").textContent = state.missions.length;
  $("#finishedCount").textContent = state.tasks.filter(t => t.status === "completed").length;
  renderProjects(); renderOffice(); renderAgent(); renderTasks(); renderMemory(); renderProviders(); renderEvents();
}
async function refresh() {
  try { state = await api("/api/state"); render(); } catch (e) { message(`No se puede conectar con Grossie: ${e.message}`, true); }
}
async function refreshProviders() {
  try { providers = await api("/api/providers"); renderProviders(); message("Herramientas comprobadas. Autenticación y cuotas siguen sin verificarse."); } catch (e) { message(e.message, true); }
}
async function saveMemory(source) {
  await action(async () => {
    await api(`/api/projects/${activeProject().id}/memory`, "PATCH", { memory: source.value });
    for (const other of [$("#memoryPage"), $("#memoryPreview")]) if (other !== source) other.value = source.value;
    message("Memoria persistida en disco.");
  });
}
$("#missionForm").addEventListener("submit", ev => {
  ev.preventDefault();
  action(async () => {
    selectedProjectId = $("#missionProject").value;
    const result = await api("/api/missions", "POST", { projectId: selectedProjectId, objective: $("#objective").value });
    selectedMissionId = result.id;
    $("#objective").value = "";
    message("Misión creada y dividida sin consumir tokens.");
  });
});
$("#missionProject").addEventListener("change", e => { selectedProjectId = e.target.value; selectedMissionId = null; render(); });
$("#missionPicker").addEventListener("change", e => { selectedMissionId = e.target.value; renderTasks(); });
$("#saveMemory").onclick = () => saveMemory($("#memoryPreview"));
$("#saveMemoryPage").onclick = () => saveMemory($("#memoryPage"));
$("#refreshProviders").onclick = refreshProviders;
$("#refreshProvidersFull").onclick = refreshProviders;
$("#newProjectButton").onclick = () => $("#modal").classList.remove("hidden");
$("#cancelModal").onclick = () => $("#modal").classList.add("hidden");
$("#cancelManual").onclick = () => $("#manualModal").classList.add("hidden");
$("#projectForm").onsubmit = ev => {
  ev.preventDefault();
  action(async () => {
    const result = await api("/api/projects", "POST", { name: $("#projectName").value, workspace: $("#projectWorkspace").value });
    selectedProjectId = result.id; selectedMissionId = null;
    $("#modal").classList.add("hidden"); $("#projectForm").reset();
    message("Proyecto registrado.");
  });
};
$("#manualForm").onsubmit = ev => {
  ev.preventDefault();
  action(async () => {
    await api(`/api/tasks/${manualTaskId}/complete-manual`, "POST", { output: $("#manualOutput").value });
    $("#manualModal").classList.add("hidden"); $("#manualOutput").value = ""; manualTaskId = null;
    message("Traspaso guardado; la siguiente tarea recibe ese contexto.");
  });
};
document.querySelectorAll(".nav").forEach(b => b.onclick = () => {
  document.querySelectorAll(".nav").forEach(x => x.classList.remove("active"));
  document.querySelectorAll(".view").forEach(x => x.classList.remove("active-view"));
  b.classList.add("active");
  document.getElementById(b.dataset.view).classList.add("active-view");
});
refresh();
refreshProviders();
setInterval(() => { if (!busy && !document.hidden) refresh(); }, 3000);
