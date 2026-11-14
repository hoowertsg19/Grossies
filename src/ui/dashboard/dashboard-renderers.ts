import {
  ALL_LEGO_ANIMATION_STATES,
  HQ_ZONES,
  resolveCharacterConfig,
  type LegoAnimationState
} from "../../contracts/ui-contracts.ts";
import { apiRequest, grossieStore } from "../bridge/grossie-store-bridge.ts";
import type { GrossieUiSnapshot, UiAgentDto, UiTaskDto } from "../types.ts";

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function qs<T extends HTMLElement>(selector: string): T | null {
  return document.querySelector<T>(selector);
}

const ROLE_NAMES: Readonly<Record<string, string>> = {
  director: "Director",
  scout: "Explorador",
  architect: "Arquitecto",
  implementer: "Ejecutor",
  reviewer: "Verificador"
};

const STATUS_LABELS: Readonly<Record<string, string>> = {
  pending: "PENDIENTE",
  "awaiting-approval": "ESPERANDO APROBACIÓN",
  running: "TRABAJANDO",
  completed: "COMPLETADA",
  failed: "FALLÓ",
  interrupted: "INTERRUMPIDA",
  cancelled: "CANCELADA"
};

function appendLabeledRow(parent: HTMLElement, label: string, value: string): void {
  const row = el("div", "detail-row");
  row.append(el("strong", "", `${label}: `), document.createTextNode(value));
  parent.append(row);
}

export function renderFallback2DOffice(snap: GrossieUiSnapshot): void {
  const grid = qs<HTMLElement>("#agentGrid");
  const stage3d = qs<HTMLElement>("#officeStage3D");
  if (!grid) return;

  if (stage3d) {
    stage3d.classList.toggle("is-2d-mode", snap.viewMode === "2d");
  }
  grid.classList.toggle("hidden", snap.viewMode !== "2d");
  if (!snap.state) return;

  grid.replaceChildren();
  for (const agent of snap.state.agents) {
    const cfg = resolveCharacterConfig(agent.id);
    const derived = snap.derivedAgents.find(d => d.agentId === agent.id);
    const isSelected =
      resolveCharacterConfig(snap.selectedAgentId).canonicalId === cfg.canonicalId;

    const seat = el("button", `agent-seat ${isSelected ? "selected" : ""}`);
    seat.type = "button";
    seat.dataset.color = agent.visual;
    seat.setAttribute("aria-label", `Ver agente ${cfg.displayName}`);

    const dotClass =
      derived?.animationState === "typing" || derived?.animationState === "reviewing"
        ? "busy"
        : agent.enabled
          ? "planned"
          : "";
    const dot = el("i", `seat-dot ${dotClass}`);

    const figure = el("div", "mini-figure");
    figure.setAttribute("aria-hidden", "true");
    const legs = el("div", "mini-legs");
    legs.append(el("i"), el("i"));
    figure.append(
      el("div", "mini-hair"),
      el("div", "mini-face"),
      el("div", "mini-neck"),
      el("div", "mini-arm left"),
      el("div", "mini-arm right"),
      el("div", "mini-torso"),
      legs
    );
    const desk = el("div", "desk");
    desk.append(el("div", "monitor"));

    seat.append(
      dot,
      figure,
      desk,
      el("div", "seat-name", cfg.displayName),
      el(
        "div",
        "seat-role",
        derived ? `${ROLE_NAMES[agent.role] || agent.role} · ${derived.animationState}` : ROLE_NAMES[agent.role]
      )
    );
    seat.onclick = () => grossieStore.selectAgent(agent.id, true);
    grid.append(seat);
  }
}

export function renderAgentInspector(snap: GrossieUiSnapshot): void {
  const target = qs<HTMLElement>("#selectedAgent");
  if (!target || !snap.state) return;

  const selectedCfg = resolveCharacterConfig(snap.selectedAgentId);
  const agent: UiAgentDto =
    snap.state.agents.find(
      a => resolveCharacterConfig(a.id).canonicalId === selectedCfg.canonicalId
    ) || snap.state.agents[0];
  if (!agent) return;

  const derived = snap.derivedAgents.find(d => d.agentId === agent.id);
  const zoneDesc = HQ_ZONES.find(z => z.id === selectedCfg.zoneId);
  const running = snap.state.tasks.find(t => t.agentId === agent.id && t.status === "running");
  const completedTask = [...snap.state.tasks]
    .reverse()
    .find(t => t.agentId === agent.id && Boolean(t.effectiveModel));

  const effectiveInfo = completedTask?.effectiveModel
    ? `${completedTask.effectiveModel} (verificado en tarea ${completedTask.title.slice(0, 30)})`
    : "Pendiente de verificación en ejecución";

  const effectiveAnim = snap.animationPreview ?? derived?.animationState ?? "idle";

  let detailsBody = target.querySelector<HTMLElement>(":scope > .inspector-details-body");
  let previewSelect = target.querySelector<HTMLSelectElement>("#agentAnimPreviewSelect");
  let noteEl = target.querySelector<HTMLElement>(":scope > .detail-note");

  if (!detailsBody || !previewSelect || !noteEl) {
    target.replaceChildren();
    detailsBody = el("div", "inspector-details-body");

    // Selector de previsualización de clips de animación 3D (estable entre renders)
    const previewLabel = el("label", "detail-label", "PREVISUALIZAR CLIP DE ANIMACIÓN 3D");
    previewLabel.setAttribute("for", "agentAnimPreviewSelect");
    previewSelect = el("select", "inspector-anim-select");
    previewSelect.id = "agentAnimPreviewSelect";

    const liveOpt = el("option", "", "Sincronizado con estado real de Grossie");
    liveOpt.value = "";
    previewSelect.append(liveOpt);
    for (const animState of ALL_LEGO_ANIMATION_STATES) {
      const opt = el("option", "", `Clip: ${animState}`);
      opt.value = animState;
      previewSelect.append(opt);
    }
    previewSelect.onchange = () => {
      const val = previewSelect!.value;
      grossieStore.setAnimationPreview(val ? (val as LegoAnimationState) : null);
    };

    noteEl = el("div", "detail-note", "");
    target.append(detailsBody, previewLabel, previewSelect, noteEl);
  }

  const quickBar = el("div", "inspector-agent-switcher");
  for (const a of snap.state.agents) {
    const c = resolveCharacterConfig(a.id);
    const b = el(
      "button",
      `inspector-chip ${c.canonicalId === selectedCfg.canonicalId ? "active" : ""}`,
      c.displayName
    );
    b.type = "button";
    b.onclick = () => grossieStore.selectAgent(a.id, true);
    quickBar.append(b);
  }

  detailsBody.replaceChildren(
    quickBar,
    el("div", "detail-name", `${selectedCfg.displayName} — ${selectedCfg.title}`),
    el("div", "detail-label", "ZONA HQ 3D"),
    el("div", "detail-value", zoneDesc ? `${zoneDesc.label} (${zoneDesc.subtitle})` : selectedCfg.zoneId),
    el("div", "detail-label", "ROL OPERATIVO"),
    el("div", "detail-value", ROLE_NAMES[agent.role] || agent.role),
    el("div", "detail-label", "ANIMACIÓN Y MONITOR 3D"),
    el(
      "div",
      "detail-value",
      `${effectiveAnim} (${derived?.clipName || "Idle"}) · Monitor: ${derived?.monitorState || "screen-off"}`
    ),
    el("div", "detail-label", "MOTOR / PROVEEDOR ASIGNADO"),
    el("div", "detail-value", agent.engine.toUpperCase()),
    el("div", "detail-label", "MODELO PREFERIDO / SOLICITADO"),
    el("div", "detail-value", agent.preferredModel || "Configuración dinámica por Router Senior"),
    el("div", "detail-label", "MODELO EFECTIVO OBSERVADO"),
    el("div", "detail-value", effectiveInfo),
    el("div", "detail-label", "ESTADO"),
    el(
      "div",
      "detail-value",
      running
        ? `Ejecutando: ${running.title}`
        : derived?.activeTask
          ? `${derived.activeTask.status.toUpperCase()}: ${derived.activeTask.title}`
          : agent.enabled
            ? "Disponible para asignación"
            : "Próxima integración"
    )
  );

  previewSelect.value = snap.animationPreview ?? "";

  const noteText =
    agent.id === "astra"
      ? "Astra es el director previsto. El Router Senior v1 ejecuta selecciones locales deterministas sin consumir cuotas de dirección."
      : agent.id === "copilot"
        ? "Terra puede operar en OpenCode con aislamiento sandbox o en traspaso manual asistido según la preferencia del operador."
        : "Los nombres representan roles de especialización; el Router Senior audita qué modelo y CLI atienden cada tarea sin vinculación rígida.";
  noteEl.textContent = noteText;
}

export function renderTaskList(
  snap: GrossieUiSnapshot,
  onOpenManualModal: (taskId: string) => void
): void {
  const list = qs<HTMLElement>("#taskList");
  if (!list || !snap.state) return;
  list.replaceChildren();

  const mission = grossieStore.selectedMission();
  if (!mission) {
    list.append(el("div", "empty", "Crea una misión para ver su plan de trabajo."));
    return;
  }

  const tasks = snap.state.tasks.filter(t => t.missionId === mission.id);
  if (tasks.length === 0) {
    list.append(el("div", "empty", "No hay tareas registradas para esta misión."));
    return;
  }

  for (const t of tasks) {
    list.append(buildTaskCard(t, snap, onOpenManualModal));
  }
}

function buildTaskCard(
  t: UiTaskDto,
  snap: GrossieUiSnapshot,
  onOpenManualModal: (taskId: string) => void
): HTMLElement {
  const state = snap.state!;
  const wrap = el("div", `task-item task-status-${t.status}`);
  const head = el("div", "task-top");
  const titleBlock = el("div");

  const cfg = resolveCharacterConfig(t.agentId);
  const providerLabel =
    t.engine === "codex" ? "Codex CLI" : t.engine === "opencode" ? "OpenCode CLI" : "Manual";

  titleBlock.append(el("div", "task-title", t.title));

  const badgeRow = el("div", "badge-row");
  badgeRow.append(
    el("span", "badge badge-agent", `Agente: ${cfg.displayName}`),
    el("span", `badge badge-provider engine-${t.engine}`, `Motor: ${providerLabel}`),
    el(
      "span",
      "badge badge-model",
      t.effectiveModel
        ? `Efectivo: ${t.effectiveModel}`
        : t.requestedModel
          ? `Solicitado: ${t.requestedModel}`
          : "Modelo CLI"
    ),
    el("span", `badge badge-risk risk-${t.riskTier || "low"}`, `Riesgo: ${(t.riskTier || "low").toUpperCase()}`)
  );
  if (t.attempt && t.attempt > 1) {
    badgeRow.append(el("span", "badge badge-attempt", `Intento ${t.attempt}/${t.maxAttempts || 3}`));
  }
  titleBlock.append(badgeRow);

  const statusBadge = el("span", `state ${t.status}`, STATUS_LABELS[t.status] || t.status.toUpperCase());
  head.append(titleBlock, statusBadge);
  wrap.append(head);

  if (t.selectionReason) {
    const rationaleBox = el("div", "task-rationale");
    rationaleBox.append(el("span", "rationale-icon", "💡"), el("span", "rationale-text", t.selectionReason));
    wrap.append(rationaleBox);
  }

  if (t.error) wrap.append(el("div", "task-error", t.error));
  if (t.output) wrap.append(el("div", "task-output", t.output));

  const actions = el("div", "task-actions");
  const available =
    t.status === "pending" &&
    t.dependsOn.every(id => state.tasks.find(x => x.id === id)?.status === "completed");

  if (available) {
    if (t.engine === "codex") {
      const b = el("button", "primary-btn", "▶ Ejecutar Codex (solo lectura)");
      b.onclick = () =>
        void grossieStore.runAction(async () => {
          await apiRequest(`/api/tasks/${t.id}/run`, "POST", {});
          grossieStore.notifyToast("Tarea autorizada y enviada a Codex CLI.");
        });
      actions.append(b);
    } else if (t.engine === "opencode") {
      const b = el("button", "primary-btn", "▶ Ejecutar OpenCode (aislado)");
      b.onclick = () =>
        void grossieStore.runAction(async () => {
          await apiRequest(`/api/tasks/${t.id}/run`, "POST", {});
          grossieStore.notifyToast("Tarea autorizada y enviada a OpenCode CLI.");
        });
      actions.append(b);
    } else if (t.engine === "manual") {
      const b = el("button", "secondary-btn", "📝 Registrar resultado manual");
      b.onclick = () => onOpenManualModal(t.id);
      actions.append(b);
    }
  }

  if (t.status === "running") {
    const cancelBtn = el("button", "danger-btn", "⏹ Cancelar tarea");
    cancelBtn.onclick = () =>
      void grossieStore.runAction(async () => {
        await apiRequest(`/api/tasks/${t.id}/cancel`, "POST", {});
        grossieStore.notifyToast("Solicitud de cancelación enviada.");
      });
    actions.append(cancelBtn);
  }

  if (t.status === "completed" && t.output) {
    const b = el("button", "secondary-btn", "✓ Aprobar para memoria");
    b.onclick = () =>
      void grossieStore.runAction(async () => {
        await apiRequest(`/api/tasks/${t.id}/promote-memory`, "POST", {});
        grossieStore.notifyToast("Resultado incorporado a la memoria aprobada.");
      });
    actions.append(b);
  }

  if (t.status === "awaiting-approval") {
    const approvalPending = (state.approvals || []).find(
      a => a.taskId === t.id && a.status === "pending"
    );
    const approvalBox = el("div", "task-approval-box");
    approvalBox.append(
      el("span", "badge badge-risk risk-critical", "REQUIERE APROBACIÓN HUMANA"),
      el(
        "div",
        "task-meta",
        approvalPending
          ? `Solicitud pendiente: ${approvalPending.summary}`
          : "Esta tarea fue catalogada como crítica por el Router Senior y requiere autorización explícita."
      )
    );
    if (approvalPending) {
      const approveBtn = el("button", "secondary-btn", "✓ Resolver Aprobación");
      approveBtn.onclick = () =>
        void grossieStore.runAction(async () => {
          const operatorIdentity = prompt(
            "Identificador de operador humano (ej. operador-seguridad):",
            "operador-seguridad"
          );
          if (!operatorIdentity) return;
          const token = prompt("Token de operador (GROSSIE_OPERATOR_TOKEN):", "") || "";
          await apiRequest(
            `/api/approvals/${approvalPending.id}/resolve`,
            "POST",
            { approved: true, reason: "Aprobado por el operador desde el panel" },
            {
              "X-Grossie-Operator-Identity": operatorIdentity,
              ...(token ? { "X-Grossie-Operator-Token": token } : {})
            }
          );
          grossieStore.notifyToast("Aprobación concedida. La tarea está habilitada para ejecutarse.");
        });
      approvalBox.append(approveBtn);
    }
    wrap.append(approvalBox);
  }

  if (t.status === "failed" || t.status === "interrupted" || t.status === "cancelled") {
    const currentAttempt = t.attempt || 1;
    const maxAttempts = t.maxAttempts || 3;
    if (currentAttempt < maxAttempts) {
      const b = el("button", "secondary-btn", `↻ Reintentar (${currentAttempt}/${maxAttempts})`);
      b.onclick = () =>
        void grossieStore.runAction(async () => {
          await apiRequest(`/api/tasks/${t.id}/retry`, "POST", {});
          grossieStore.notifyToast("Tarea habilitada para reintento.");
        });
      actions.append(b);
    } else {
      actions.append(
        el("span", "text-muted", `Límite de reintentos alcanzado (${maxAttempts}/${maxAttempts})`)
      );
    }
  }

  if (actions.children.length > 0) {
    wrap.append(actions);
  } else if (t.status === "pending") {
    wrap.append(
      el("div", "task-meta", "En espera: requiere que las tareas previas finalicen exitosamente.")
    );
  }

  return wrap;
}

export function renderProviders(snap: GrossieUiSnapshot): void {
  const quotaEl = qs<HTMLElement>("#quotaIndicator");
  if (quotaEl) quotaEl.textContent = "N/D";

  const providers = snap.providers;
  const codex = providers?.codex;
  const opencode = providers?.opencode;
  const unified = providers?.unified;

  const preview = qs<HTMLElement>("#providerPreview");
  if (preview) {
    preview.replaceChildren();
    const items = [
      {
        name: "Codex CLI / OpenAI",
        status: codex?.availability || "unknown",
        version: codex?.version || (codex?.installedBool ? "Instalado" : "No detectado"),
        quotaText: codex?.quotaDisplayText || "N/D",
        auth:
          codex?.authenticated === true
            ? "Autenticado"
            : codex?.authenticated === false
              ? "Sin sesión"
              : "Desconocido"
      },
      {
        name: "OpenCode CLI",
        status: opencode?.availability || "unknown",
        version: opencode?.version || (opencode?.installedBool ? "Instalado" : "No detectado"),
        quotaText: opencode?.quotaDisplayText || "N/D",
        auth:
          opencode?.authenticated === true
            ? "Autenticado"
            : opencode?.authenticated === false
              ? "Sin sesión"
              : "Desconocido"
      },
      {
        name: "Antigravity / Google",
        status: "unavailable",
        version: "No integrado",
        quotaText: "N/D",
        auth: "N/A"
      }
    ];

    for (const item of items) {
      const box = el("div", "provider-item");
      const head = el("div", "provider-name");
      head.append(
        el("strong", "", item.name),
        el("span", `status-pill status-${item.status}`, item.status.toUpperCase())
      );
      box.append(
        head,
        el("div", "provider-meta", `Versión: ${item.version} · Auth: ${item.auth}`),
        el("div", "provider-quota", `Cuota oficial: ${item.quotaText} (sin invención)`)
      );
      preview.append(box);
    }
  }

  const full = qs<HTMLElement>("#providerFull");
  if (full) {
    full.replaceChildren();
    const list = [
      { label: "Codex CLI (OpenAI)", data: unified?.codex || codex },
      { label: "OpenCode CLI", data: unified?.opencode || opencode },
      {
        label: "Canal Manual de Operador",
        data: unified?.manual || {
          installed: true,
          version: "humano",
          authenticated: true,
          availability: "available" as const,
          quota: { displayText: "N/D" },
          message: "Canal interactivo humano"
        }
      },
      {
        label: "Google Gemini / Antigravity",
        data: {
          installed: false,
          version: null,
          authenticated: null,
          availability: "unavailable" as const,
          quota: { displayText: "N/D" },
          message: "Conector previsto para próximas iteraciones"
        }
      }
    ];

    for (const p of list) {
      const card = el("div", "provider-full-card");
      const header = el("div", "provider-card-header");
      const avail = p.data?.availability || (p.data?.installedBool ? "available" : "unavailable");
      header.append(el("h3", "", p.label), el("span", `status-pill status-${avail}`, avail.toUpperCase()));

      const details = el("div", "provider-details");
      appendLabeledRow(
        details,
        "Herramienta",
        String(p.data?.version || (p.data?.installed ? "Detectado" : "No instalado"))
      );
      appendLabeledRow(
        details,
        "Autenticación",
        p.data?.authenticated === true
          ? "✓ Sesión activa confirmada"
          : p.data?.authenticated === false
            ? "✗ Sin sesión (ejecuta login)"
            : "Desconocida / No verificada"
      );
      const quotaObj = typeof p.data?.quota === "object" && p.data?.quota ? p.data.quota : null;
      appendLabeledRow(
        details,
        "Métrica de Cuota",
        `${quotaObj?.displayText || "N/D"} (Solo datos oficiales del CLI; no inventamos porcentajes)`
      );
      appendLabeledRow(details, "Diagnóstico", p.data?.message || "Sin observaciones");
      if (p.data?.effectiveModelsObserved?.length) {
        appendLabeledRow(details, "Modelos confirmados observados", p.data.effectiveModelsObserved.join(", "));
      }

      card.append(header, details);
      full.append(card);
    }
  }
}

export function renderCheckpointsAndVerification(snap: GrossieUiSnapshot): void {
  const cpContainer = qs<HTMLElement>("#checkpointSummary");
  const verifContainer = qs<HTMLElement>("#verificationSummary");
  if (!cpContainer || !verifContainer) return;

  const mission = grossieStore.selectedMission();
  if (!mission) {
    cpContainer.replaceChildren(
      el("div", "empty", "Selecciona una misión activa para consultar sus checkpoints.")
    );
    verifContainer.replaceChildren(el("div", "empty", "No hay misión seleccionada."));
    return;
  }

  cpContainer.replaceChildren();
  const cp = snap.currentCheckpoint;
  if (!cp) {
    cpContainer.append(
      el(
        "div",
        "empty",
        `Aún no se ha generado ningún checkpoint persistido para la misión '${mission.objective.slice(0, 45)}'.`
      )
    );
  } else {
    const isVerified = cp.verificationPassed === true;
    const header = el("div", "checkpoint-header");
    header.append(
      el("div", "cp-id", `Checkpoint: ${cp.id}`),
      el(
        "span",
        `status-pill ${isVerified ? "status-available" : "status-unknown"}`,
        isVerified ? "VERIFICADO (PASSED)" : "SIN VERIFICAR"
      )
    );

    const body = el("div", "checkpoint-body");
    appendLabeledRow(body, "Git Base SHA", cp.baseGitSha || "N/D");
    appendLabeledRow(body, "Git Head SHA", cp.headGitSha || "N/D");
    appendLabeledRow(body, "Archivos modificados", `${(cp.modifiedFiles || []).length} archivos`);
    appendLabeledRow(
      body,
      "Decisiones de arquitectura",
      `${(cp.approvedDecisions || []).length} registradas`
    );
    appendLabeledRow(
      body,
      "Fecha de consolidación",
      new Date(cp.createdAt).toLocaleString("es-NI")
    );

    if (cp.taskSummaries?.length) {
      const taskSec = el("div", "cp-tasks-list");
      taskSec.append(el("div", "cp-subtitle", "Resumen de tareas en el checkpoint:"));
      for (const ts of cp.taskSummaries) {
        const item = el("div", "cp-task-item");
        item.append(
          el("span", `status-dot ${ts.status === "completed" ? "idle" : "disabled"}`),
          el("span", "cp-task-title", ts.title),
          el("span", "text-muted", `[${ts.status}]`)
        );
        taskSec.append(item);
      }
      body.append(taskSec);
    }

    cpContainer.append(header, body);
  }

  verifContainer.replaceChildren();
  const verif = snap.currentVerification?.latest;
  if (!verif) {
    verifContainer.append(
      el(
        "div",
        "empty",
        "No hay verificaciones formales registradas para esta misión. Las salidas de IA se consideran 'untrusted' hasta que un verificador formal ejecute pruebas deterministas."
      )
    );
    return;
  }

  const isPassed = verif.passed === true;
  const vHeader = el("div", "checkpoint-header");
  vHeader.append(
    el("div", "cp-id", `Verificación: ${verif.id}`),
    el(
      "span",
      `status-pill ${isPassed ? "status-available" : "status-unavailable"}`,
      isPassed ? "QA PASSED (exitCode 0)" : "QA FAILED"
    )
  );

  const vBody = el("div", "checkpoint-body");
  appendLabeledRow(vBody, "Evaluado en", new Date(verif.evaluatedAt).toLocaleString("es-NI"));
  appendLabeledRow(vBody, "Pruebas ejecutadas", `${(verif.checks || []).length} suites`);

  if (verif.checks?.length) {
    const checksList = el("div", "verification-checks-list");
    for (const check of verif.checks) {
      const checkItem = el("div", `check-row ${check.passed ? "check-pass" : "check-fail"}`);
      checkItem.append(
        el("span", "check-badge", check.passed ? "✓ PASS" : "✗ FAIL"),
        el("span", "check-cmd", check.command || check.kind),
        el("span", "check-duration", `${check.durationMs}ms`),
        el("span", "check-summary", check.summary)
      );
      checksList.append(checkItem);
    }
    vBody.append(checksList);
  }

  verifContainer.append(vHeader, vBody);
}
