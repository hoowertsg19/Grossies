"use strict";

let state = null;
let selectedProjectId = localStorage.getItem("grossie_project") || "grossie";
let selectedMissionId = localStorage.getItem("grossie_mission") || null;
let selectedAgentId = "astra";
let manualTaskId = null;
let providers = null;
let busy = false;
let currentCheckpoint = null;
let currentVerification = null;

const $ = (selector) => document.querySelector(selector);
const node = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};
const put = (parent, ...children) => children.forEach(c => parent.append(c));

function message(text, error = false) {
  const el = $("#toast");
  el.textContent = text;
  el.className = `toast visible ${error ? "error" : ""}`;
  clearTimeout(message.timer);
  message.timer = setTimeout(() => { el.className = "toast"; }, 4500);
}

async function api(path, method = "GET", data) {
  const res = await fetch(path, {
    method,
    headers: data === undefined ? undefined : { "Content-Type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
    cache: "no-store"
  });
  const obj = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(obj.error || `HTTP ${res.status}`);
  return obj;
}

async function action(fn) {
  if (busy) return;
  busy = true;
  try {
    await fn();
    await refresh();
  } catch (e) {
    message(e.message, true);
  } finally {
    busy = false;
  }
}

function activeProject() {
  return state?.projects.find(p => p.id === selectedProjectId) || state?.projects[0];
}

function missionsForProject() {
  return (state?.missions || []).filter(m => m.projectId === activeProject()?.id);
}

function selectedMission() {
  return missionsForProject().find(m => m.id === selectedMissionId) || null;
}

function agentTask(agent) {
  return state?.tasks.find(t => t.agentId === agent.id && t.status === "running") || null;
}

function figureHtml() {
  return `<div class="mini-figure" aria-hidden="true"><div class="mini-hair"></div><div class="mini-face"></div><div class="mini-neck"></div><div class="mini-arm left"></div><div class="mini-arm right"></div><div class="mini-torso"></div><div class="mini-legs"><i></i><i></i></div></div><div class="desk"><div class="monitor"></div></div>`;
}

const roleNames = {
  director: "Director",
  scout: "Explorador",
  architect: "Arquitecto",
  implementer: "Ejecutor",
  reviewer: "Verificador"
};

const statusLabels = {
  pending: "PENDIENTE",
  "awaiting-approval": "ESPERANDO APROBACIÓN",
  running: "TRABAJANDO",
  completed: "COMPLETADA",
  failed: "FALLÓ",
  interrupted: "INTERRUMPIDA",
  cancelled: "CANCELADA"
};

function renderOffice() {
  const grid = $("#agentGrid");
  grid.replaceChildren();
  for (const a of state.agents) {
    const seat = node("button", `agent-seat ${selectedAgentId === a.id ? "selected" : ""}`);
    seat.type = "button";
    seat.dataset.color = a.visual;
    const run = agentTask(a);
    const dot = node("i", `seat-dot ${run ? "busy" : a.enabled ? "planned" : ""}`);
    seat.innerHTML = figureHtml();
    seat.prepend(dot);
    put(seat, node("div", "seat-name", a.name), node("div", "seat-role", run ? "Trabajando" : roleNames[a.role]));
    seat.setAttribute("aria-label", `Ver agente ${a.name}`);
    seat.onclick = () => { selectedAgentId = a.id; renderOffice(); renderAgent(); };
    grid.append(seat);
  }
}

function renderAgent() {
  const agent = state.agents.find(a => a.id === selectedAgentId) || state.agents[0];
  const target = $("#selectedAgent");
  target.replaceChildren();
  const running = agentTask(agent);

  // Obtener último modelo efectivo observado para este agente
  const completedTask = [...state.tasks].reverse().find(t => t.agentId === agent.id && t.effectiveModel);
  const effectiveInfo = completedTask?.effectiveModel ? `${completedTask.effectiveModel} (verificado en tarea ${completedTask.title.slice(0, 30)})` : "Pendiente de verificación en ejecución";

  put(
    target,
    node("div", "detail-name", agent.name),
    node("div", "detail-label", "ROL OPERATIVO"),
    node("div", "detail-value", roleNames[agent.role]),
    node("div", "detail-label", "MOTOR / PROVEEDOR ASIGNADO"),
    node("div", "detail-value", agent.engine.toUpperCase()),
    node("div", "detail-label", "MODELO PREFERIDO / SOLICITADO"),
    node("div", "detail-value", agent.preferredModel || "Configuración dinámica por Router Senior"),
    node("div", "detail-label", "MODELO EFECTIVO OBSERVADO"),
    node("div", "detail-value", effectiveInfo),
    node("div", "detail-label", "ESTADO"),
    node("div", "detail-value", running ? `Ejecutando: ${running.title}` : agent.enabled ? "Disponible para asignación" : "Próxima integración")
  );

  const note = node(
    "div",
    "detail-note",
    agent.id === "astra"
      ? "Astra es el director previsto. El Router Senior v1 ejecuta selecciones locales deterministas sin consumir cuotas de dirección."
      : agent.id === "copilot"
        ? "Copilot puede operar en OpenCode con aislamiento sandbox o en traspaso manual asistido según la preferencia del operador."
        : "Los nombres representan roles de especialización; el Router Senior audita qué modelo y CLI atienden cada tarea."
  );
  target.append(note);
}

function renderProjects() {
  const project = activeProject();
  if (!project) return;
  const list = $("#projectList");
  list.replaceChildren();
  const select = $("#missionProject");
  select.replaceChildren();

  state.projects.forEach(p => {
    const b = node("button", `project-item ${p.id === project.id ? "active" : ""}`, p.name);
    b.onclick = () => {
      selectedProjectId = p.id;
      localStorage.setItem("grossie_project", p.id);
      selectedMissionId = null;
      localStorage.removeItem("grossie_mission");
      render();
    };
    list.append(b);
    const opt = node("option", "", p.name);
    opt.value = p.id;
    select.append(opt);
  });
  select.value = project.id;

  const missionPicker = $("#missionPicker");
  missionPicker.replaceChildren();
  const missions = missionsForProject();

  if (!selectedMissionId || !missions.some(m => m.id === selectedMissionId)) {
    selectedMissionId = missions[0]?.id || null;
    if (selectedMissionId) localStorage.setItem("grossie_mission", selectedMissionId);
  }

  if (missions.length === 0) {
    const o = node("option", "", "Sin misión");
    missionPicker.append(o);
  }

  missions.forEach(m => {
    const o = node("option", "", m.objective.slice(0, 55));
    o.value = m.id;
    missionPicker.append(o);
  });
  if (selectedMissionId) missionPicker.value = selectedMissionId;
}

function renderMemory() {
  const memory = activeProject()?.memory || "";
  for (const el of [$("#memoryPreview"), $("#memoryPage")]) {
    if (document.activeElement !== el && el.value !== memory) el.value = memory;
  }
}

function renderTasks() {
  const list = $("#taskList");
  list.replaceChildren();
  const mission = selectedMission();
  if (!mission) {
    list.append(node("div", "empty", "Crea una misión para ver su plan de trabajo."));
    return;
  }

  const tasks = state.tasks.filter(t => t.missionId === mission.id);
  if (!tasks.length) {
    list.append(node("div", "empty", "No hay tareas registradas para esta misión."));
    return;
  }

  for (const t of tasks) {
    const wrap = node("div", `task-item task-status-${t.status}`);
    const head = node("div", "task-top");
    const titleBlock = node("div");

    const agent = state.agents.find(a => a.id === t.agentId);
    const agentName = agent ? agent.name : t.agentId;
    const providerLabel = t.engine === "codex" ? "Codex CLI" : t.engine === "opencode" ? "OpenCode CLI" : "Manual";

    put(titleBlock, node("div", "task-title", t.title));

    // Badges de distinción visual estricta (GROS-19)
    const badgeRow = node("div", "badge-row");
    put(
      badgeRow,
      node("span", "badge badge-agent", `Agente: ${agentName}`),
      node("span", `badge badge-provider engine-${t.engine}`, `Motor: ${providerLabel}`),
      node("span", "badge badge-model", t.effectiveModel ? `Efectivo: ${t.effectiveModel}` : t.requestedModel ? `Solicitado: ${t.requestedModel}` : "Modelo CLI"),
      node("span", `badge badge-risk risk-${t.riskTier || "low"}`, `Riesgo: ${(t.riskTier || "low").toUpperCase()}`)
    );
    if (t.attempt && t.attempt > 1) {
      badgeRow.append(node("span", "badge badge-attempt", `Intento ${t.attempt}/${t.maxAttempts || 3}`));
    }
    titleBlock.append(badgeRow);

    const statusBadge = node("span", `state ${t.status}`, statusLabels[t.status] || t.status.toUpperCase());
    put(head, titleBlock, statusBadge);
    wrap.append(head);

    // Justificación del Router Senior (GROS-17 / GROS-19)
    if (t.selectionReason) {
      const rationaleBox = node("div", "task-rationale");
      const icon = node("span", "rationale-icon", "💡");
      const text = node("span", "rationale-text", t.selectionReason);
      put(rationaleBox, icon, text);
      wrap.append(rationaleBox);
    }

    if (t.error) wrap.append(node("div", "task-error", t.error));
    if (t.output) wrap.append(node("div", "task-output", t.output));

    const actions = node("div", "task-actions");
    const available = t.status === "pending" && t.dependsOn.every(id => state.tasks.find(x => x.id === id)?.status === "completed");

    // Botones de ejecución autorizada (requieren clic explícito)
    if (available) {
      if (t.engine === "codex") {
        const b = node("button", "primary-btn", "▶ Ejecutar Codex (solo lectura)");
        b.onclick = () => action(async () => {
          await api(`/api/tasks/${t.id}/run`, "POST", {});
          message("Tarea autorizada y enviada a Codex CLI.");
        });
        actions.append(b);
      } else if (t.engine === "opencode") {
        const b = node("button", "primary-btn", "▶ Ejecutar OpenCode (aislado)");
        b.onclick = () => action(async () => {
          await api(`/api/tasks/${t.id}/run`, "POST", {});
          message("Tarea autorizada y enviada a OpenCode CLI.");
        });
        actions.append(b);
      } else if (t.engine === "manual") {
        const b = node("button", "secondary-btn", "📝 Registrar resultado manual");
        b.onclick = () => {
          manualTaskId = t.id;
          $("#manualModal").classList.remove("hidden");
        };
        actions.append(b);
      }
    }

    // Botón de cancelación inmediata para tareas en ejecución
    if (t.status === "running") {
      const cancelBtn = node("button", "danger-btn", "⏹ Cancelar tarea");
      cancelBtn.onclick = () => action(async () => {
        await api(`/api/tasks/${t.id}/cancel`, "POST", {});
        message("Solicitud de cancelación enviada.");
      });
      actions.append(cancelBtn);
    }

    // Promoción a memoria para resultados completados
    if (t.status === "completed" && t.output) {
      const b = node("button", "secondary-btn", "✓ Aprobar para memoria");
      b.onclick = () => action(async () => {
        await api(`/api/tasks/${t.id}/promote-memory`, "POST", {});
        message("Resultado incorporado a la memoria aprobada.");
      });
      actions.append(b);
    }

    // Tareas que requieren aprobación humana previa
    if (t.status === "awaiting-approval") {
      const approvalPending = (state.approvals || []).find(a => a.taskId === t.id && a.status === "pending");
      const approvalBox = node("div", "task-approval-box");
      put(
        approvalBox,
        node("span", "badge badge-risk risk-critical", "REQUIERE APROBACIÓN HUMANA"),
        node("div", "task-meta", approvalPending ? `Solicitud pendiente: ${approvalPending.summary}` : "Esta tarea fue catalogada como crítica por el Router Senior y requiere autorización explícita.")
      );
      if (approvalPending) {
        const approveBtn = node("button", "secondary-btn", "✓ Resolver Aprobación");
        approveBtn.onclick = () => action(async () => {
          const operatorIdentity = prompt("Identificador de operador humano (ej. operador-seguridad):", "operador-seguridad");
          if (!operatorIdentity) return;
          const token = prompt("Token de operador (GROSSIE_OPERATOR_TOKEN):", "") || "";
          const headers = {
            "Content-Type": "application/json",
            "X-Grossie-Operator-Identity": operatorIdentity,
            ...(token ? { "X-Grossie-Operator-Token": token } : {})
          };
          const res = await fetch(`/api/approvals/${approvalPending.id}/resolve`, {
            method: "POST",
            headers,
            body: JSON.stringify({ approved: true, reason: "Aprobado por el operador desde el panel" })
          });
          const resJson = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(resJson.error || `HTTP ${res.status}`);
          message("Aprobación concedida. La tarea está habilitada para ejecutarse.");
        });
        approvalBox.append(approveBtn);
      }
      wrap.append(approvalBox);
    }

    // Reintento controlado dentro de límites de política
    if (["failed", "interrupted", "cancelled"].includes(t.status)) {
      const currentAttempt = t.attempt || 1;
      const maxAttempts = t.maxAttempts || 3;
      if (currentAttempt < maxAttempts) {
        const b = node("button", "secondary-btn", `↻ Reintentar (${currentAttempt}/${maxAttempts})`);
        b.onclick = () => action(async () => {
          await api(`/api/tasks/${t.id}/retry`, "POST", {});
          message("Tarea habilitada para reintento.");
        });
        actions.append(b);
      } else {
        const note = node("span", "text-muted", `Límite de reintentos alcanzado (${maxAttempts}/${maxAttempts})`);
        actions.append(note);
      }
    }

    if (actions.children.length) {
      wrap.append(actions);
    } else if (t.status === "pending") {
      wrap.append(node("div", "task-meta", "En espera: requiere que las tareas previas finalicen exitosamente."));
    }

    list.append(wrap);
  }
}

function renderEvents() {
  const list = $("#eventList");
  list.replaceChildren();
  const events = [...state.events].reverse();
  if (!events.length) {
    list.append(node("div", "empty", "Todavía no hay eventos registrados."));
    return;
  }
  for (const e of events) {
    const box = node("div", "event-item");
    put(box, node("span", "event-time", new Date(e.at).toLocaleString("es-NI")), node("span", "event-message", `${e.kind}: ${e.message}`));
    list.append(box);
  }
}

function renderProviders() {
  const codex = providers?.codex;
  const opencode = providers?.opencode;
  const unified = providers?.unified;

  // Actualizar indicador general de cuotas honestadas
  const quotaEl = $("#quotaIndicator");
  if (quotaEl) {
    quotaEl.textContent = "N/D";
  }

  // Render en vista resumen (columna derecha de Overview)
  const preview = $("#providerPreview");
  preview.replaceChildren();

  const previewItems = [
    {
      name: "Codex CLI / OpenAI",
      status: codex?.availability || "unknown",
      version: codex?.version || (codex?.installedBool ? "Instalado" : "No detectado"),
      quotaText: codex?.quotaDisplayText || "N/D",
      auth: codex?.authenticated === true ? "Autenticado" : codex?.authenticated === false ? "Sin sesión" : "Desconocido"
    },
    {
      name: "OpenCode CLI",
      status: opencode?.availability || "unknown",
      version: opencode?.version || (opencode?.installedBool ? "Instalado" : "No detectado"),
      quotaText: opencode?.quotaDisplayText || "N/D",
      auth: opencode?.authenticated === true ? "Autenticado" : opencode?.authenticated === false ? "Sin sesión" : "Desconocido"
    },
    {
      name: "Antigravity / Google",
      status: "unavailable",
      version: "No integrado",
      quotaText: "N/D",
      auth: "N/A"
    }
  ];

  for (const item of previewItems) {
    const box = node("div", "provider-item");
    const head = node("div", "provider-name");
    put(head, node("strong", "", item.name), node("span", `status-pill status-${item.status}`, item.status.toUpperCase()));
    put(
      box,
      head,
      node("div", "provider-meta", `Versión: ${item.version} · Auth: ${item.auth}`),
      node("div", "provider-quota", `Cuota oficial: ${item.quotaText} (sin invención)`)
    );
    preview.append(box);
  }

  // Render en vista completa (tab Proveedores)
  const full = $("#providerFull");
  full.replaceChildren();

  const providerList = [
    { id: "codex", label: "Codex CLI (OpenAI)", data: unified?.codex || codex },
    { id: "opencode", label: "OpenCode CLI", data: unified?.opencode || opencode },
    { id: "manual", label: "Canal Manual de Operador", data: unified?.manual || { installed: true, version: "humano", authenticated: true, availability: "available", quota: { displayText: "N/D" }, message: "Canal interactivo humano" } },
    { id: "google", label: "Google Gemini / Antigravity", data: { installed: false, version: null, authenticated: null, availability: "unavailable", quota: { displayText: "N/D" }, message: "Conector previsto para próximas iteraciones" } }
  ];

  for (const p of providerList) {
    const card = node("div", "provider-full-card");
    const header = node("div", "provider-card-header");
    const avail = p.data?.availability || (p.data?.installedBool ? "available" : "unavailable");

    put(
      header,
      node("h3", "", p.label),
      node("span", `status-pill status-${avail}`, avail.toUpperCase())
    );

    const details = node("div", "provider-details");
    put(
      details,
      node("div", "detail-row", `<strong>Herramienta:</strong> ${p.data?.version || (p.data?.installed ? "Detectado" : "No instalado")}`),
      node("div", "detail-row", `<strong>Autenticación:</strong> ${p.data?.authenticated === true ? "✓ Sesión activa confirmada" : p.data?.authenticated === false ? "✗ Sin sesión (ejecuta login)" : "Desconocida / No verificada"}`),
      node("div", "detail-row", `<strong>Métrica de Cuota:</strong> ${p.data?.quota?.displayText || "N/D"} <small class="text-muted">(Solo datos oficiales del CLI; no inventamos porcentajes)</small>`),
      node("div", "detail-row", `<strong>Diagnóstico:</strong> ${p.data?.message || "Sin observaciones"}`)
    );

    if (p.data?.effectiveModelsObserved?.length) {
      details.append(node("div", "detail-row", `<strong>Modelos confirmados observados:</strong> ${p.data.effectiveModelsObserved.join(", ")}`));
    }

    put(card, header, details);
    full.append(card);
  }
}

async function fetchCheckpointData() {
  const mission = selectedMission();
  if (!mission) {
    currentCheckpoint = null;
    currentVerification = null;
    return;
  }
  try {
    currentCheckpoint = await api(`/api/missions/${mission.id}/checkpoint`).catch(() => null);
  } catch {
    currentCheckpoint = null;
  }
  try {
    currentVerification = await api(`/api/missions/${mission.id}/verification`).catch(() => null);
  } catch {
    currentVerification = null;
  }
}

function renderCheckpoints() {
  const cpContainer = $("#checkpointSummary");
  const verifContainer = $("#verificationSummary");
  const mission = selectedMission();

  if (!mission) {
    cpContainer.replaceChildren(node("div", "empty", "Selecciona una misión activa para consultar sus checkpoints."));
    verifContainer.replaceChildren(node("div", "empty", "No hay misión seleccionada."));
    return;
  }

  // Render Checkpoint
  cpContainer.replaceChildren();
  if (!currentCheckpoint) {
    cpContainer.append(node("div", "empty", `Aún no se ha generado ningún checkpoint persistido para la misión '${mission.objective.slice(0, 45)}'. Ejecuta o completa tareas para consolidarlo.`));
  } else {
    const cp = currentCheckpoint;
    const isVerified = cp.verificationPassed === true;
    const header = node("div", "checkpoint-header");

    put(
      header,
      node("div", "cp-id", `Checkpoint: ${cp.id}`),
      node("span", `status-pill ${isVerified ? "status-available" : "status-unknown"}`, isVerified ? "VERIFICADO (PASSED)" : "SIN VERIFICAR")
    );

    const body = node("div", "checkpoint-body");
    put(
      body,
      node("div", "cp-metric", `<strong>Git Base SHA:</strong> <code>${cp.baseGitSha || "N/D"}</code>`),
      node("div", "cp-metric", `<strong>Git Head SHA:</strong> <code>${cp.headGitSha || "N/D"}</code>`),
      node("div", "cp-metric", `<strong>Archivos modificados:</strong> ${(cp.modifiedFiles || []).length} archivos`),
      node("div", "cp-metric", `<strong>Decisiones de arquitectura:</strong> ${(cp.architectureDecisions || []).length} registradas`),
      node("div", "cp-metric", `<strong>Fecha de consolidación:</strong> ${new Date(cp.createdAt).toLocaleString("es-NI")}`)
    );

    if (cp.taskSummaries && cp.taskSummaries.length) {
      const taskSec = node("div", "cp-tasks-list");
      taskSec.append(node("div", "cp-subtitle", "Resumen de tareas en el checkpoint:"));
      for (const t of cp.taskSummaries) {
        const item = node("div", "cp-task-item");
        put(
          item,
          node("span", `status-dot ${t.status === "completed" ? "idle" : "disabled"}`),
          node("span", "cp-task-title", t.title),
          node("span", "text-muted", `[${t.status}]`)
        );
        taskSec.append(item);
      }
      body.append(taskSec);
    }

    put(cpContainer, header, body);
  }

  // Render Verificación Formal QA
  verifContainer.replaceChildren();
  const verif = currentVerification?.latest;
  if (!verif) {
    verifContainer.append(node("div", "empty", "No hay verificaciones formales registradas para esta misión. Las salidas de IA se consideran 'untrusted' hasta que un verificador formal ejecute pruebas deterministas."));
  } else {
    const isPassed = verif.passed === true;
    const vHeader = node("div", "checkpoint-header");
    put(
      vHeader,
      node("div", "cp-id", `Verificación: ${verif.id}`),
      node("span", `status-pill ${isPassed ? "status-available" : "status-unavailable"}`, isPassed ? "QA PASSED (exitCode 0)" : "QA FAILED")
    );

    const vBody = node("div", "checkpoint-body");
    put(
      vBody,
      node("div", "cp-metric", `<strong>Evaluado en:</strong> ${new Date(verif.evaluatedAt).toLocaleString("es-NI")}`),
      node("div", "cp-metric", `<strong>Pruebas ejecutadas:</strong> ${(verif.checks || []).length} suites`)
    );

    if (verif.checks && verif.checks.length) {
      const checksList = node("div", "verification-checks-list");
      for (const check of verif.checks) {
        const checkItem = node("div", `check-row ${check.passed ? "check-pass" : "check-fail"}`);
        put(
          checkItem,
          node("span", "check-badge", check.passed ? "✓ PASS" : "✗ FAIL"),
          node("span", "check-cmd", check.command || check.kind),
          node("span", "check-duration", `${check.durationMs}ms`),
          node("span", "check-summary", check.summary)
        );
        checksList.append(checkItem);
      }
      vBody.append(checksList);
    }

    put(verifContainer, vHeader, vBody);
  }
}

function render() {
  if (!state) return;
  $("#agentCount").textContent = state.agents.length;
  $("#missionCount").textContent = state.missions.length;
  $("#finishedCount").textContent = state.tasks.filter(t => t.status === "completed").length;

  renderProjects();
  renderOffice();
  renderAgent();
  renderTasks();
  renderMemory();
  renderProviders();
  renderEvents();
  renderCheckpoints();
}

async function refresh() {
  try {
    state = await api("/api/state");
    await fetchCheckpointData();
    render();
  } catch (e) {
    message(`No se puede conectar con Grossie: ${e.message}`, true);
  }
}

async function refreshProviders() {
  try {
    providers = await api("/api/providers");
    renderProviders();
    message("Conectores actualizados. Métricas honestadas (N/D sin invención).");
  } catch (e) {
    message(e.message, true);
  }
}

async function saveMemory(source) {
  await action(async () => {
    await api(`/api/projects/${activeProject().id}/memory`, "PATCH", { memory: source.value });
    for (const other of [$("#memoryPage"), $("#memoryPreview")]) {
      if (other !== source) other.value = source.value;
    }
    message("Memoria persistida en disco.");
  });
}

$("#missionForm").addEventListener("submit", ev => {
  ev.preventDefault();
  action(async () => {
    selectedProjectId = $("#missionProject").value;
    localStorage.setItem("grossie_project", selectedProjectId);

    const providerPref = $("#missionProviderPref").value;
    const riskTier = $("#missionRiskTier").value;
    const enableOpenCodeExec = $("#enableOpenCodeExec").checked;

    const preferences = {
      preferredProvider: providerPref === "auto" ? undefined : providerPref,
      routingStrategy: providerPref,
      riskTier,
      enableOpenCodeExecution: enableOpenCodeExec
    };

    const result = await api("/api/missions", "POST", {
      projectId: selectedProjectId,
      objective: $("#objective").value,
      preferences
    });

    selectedMissionId = result.id;
    localStorage.setItem("grossie_mission", result.id);
    $("#objective").value = "";
    message(`Misión planificada con Router Senior v1 (${result.tasksCount} tareas divididas de forma determinista).`);
  });
});

$("#missionProject").addEventListener("change", e => {
  selectedProjectId = e.target.value;
  localStorage.setItem("grossie_project", selectedProjectId);
  selectedMissionId = null;
  localStorage.removeItem("grossie_mission");
  render();
});

$("#missionPicker").addEventListener("change", e => {
  selectedMissionId = e.target.value;
  if (selectedMissionId) {
    localStorage.setItem("grossie_mission", selectedMissionId);
  } else {
    localStorage.removeItem("grossie_mission");
  }
  void fetchCheckpointData().then(() => {
    renderTasks();
    renderCheckpoints();
  });
});

$("#saveMemory").onclick = () => saveMemory($("#memoryPreview"));
$("#saveMemoryPage").onclick = () => saveMemory($("#memoryPage"));
$("#refreshProviders").onclick = refreshProviders;
$("#refreshProvidersFull").onclick = refreshProviders;
$("#refreshCheckpointsBtn").onclick = () => action(async () => {
  await fetchCheckpointData();
  renderCheckpoints();
  message("Checkpoints actualizados desde disco.");
});

$("#newProjectButton").onclick = () => $("#modal").classList.remove("hidden");
$("#cancelModal").onclick = () => $("#modal").classList.add("hidden");
$("#cancelManual").onclick = () => $("#manualModal").classList.add("hidden");

$("#projectForm").onsubmit = ev => {
  ev.preventDefault();
  action(async () => {
    const result = await api("/api/projects", "POST", {
      name: $("#projectName").value,
      workspace: $("#projectWorkspace").value
    });
    selectedProjectId = result.id;
    localStorage.setItem("grossie_project", result.id);
    selectedMissionId = null;
    localStorage.removeItem("grossie_mission");
    $("#modal").classList.add("hidden");
    $("#projectForm").reset();
    message("Proyecto registrado localmente.");
  });
};

$("#manualForm").onsubmit = ev => {
  ev.preventDefault();
  action(async () => {
    await api(`/api/tasks/${manualTaskId}/complete-manual`, "POST", {
      output: $("#manualOutput").value
    });
    $("#manualModal").classList.add("hidden");
    $("#manualOutput").value = "";
    manualTaskId = null;
    message("Traspaso guardado; la siguiente tarea recibe ese contexto.");
  });
};

document.querySelectorAll(".nav").forEach(b => {
  b.onclick = () => {
    document.querySelectorAll(".nav").forEach(x => x.classList.remove("active"));
    document.querySelectorAll(".view").forEach(x => x.classList.remove("active-view"));
    b.classList.add("active");
    const viewEl = document.getElementById(b.dataset.view);
    if (viewEl) viewEl.classList.add("active-view");
  };
});

// Inicialización limpia
void refresh();
void refreshProviders();

// Regla estricta GROS-19: El sondeo automático SOLO lee estado; NUNCA ejecuta modelos ni aprueba acciones.
setInterval(() => {
  if (!busy && !document.hidden) {
    void api("/api/state")
      .then(s => {
        state = s;
        render();
      })
      .catch(() => {});
  }
}, 3000);
