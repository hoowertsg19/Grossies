import {
  deriveStationStatesFromSnapshot,
  resolveCharacterConfig,
  type HqZoneId,
  type LegoAnimationState
} from "../../contracts/ui-contracts.ts";
import type { ContextCheckpoint } from "../../contracts/index.ts";
import type {
  GraphicsPreset,
  GrossieStateDto,
  GrossieUiSnapshot,
  ProvidersResponseDto,
  VerificationResponseDto,
  ViewMode
} from "../types.ts";

type Listener = () => void;

function readInitialReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function readStoredString(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeStoredString(key: string, value: string | null): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (value === null) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, value);
    }
  } catch {
    // ignore storage restriction
  }
}

export async function apiRequest<T>(
  path: string,
  method: "GET" | "POST" | "PATCH" = "GET",
  data?: unknown,
  extraHeaders?: Record<string, string>
): Promise<T> {
  const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
  if (data !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const res = await fetch(path, {
    method,
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: data === undefined ? undefined : JSON.stringify(data),
    cache: "no-store"
  });
  const parsed = (await res.json().catch(() => ({}))) as { error?: string } & T;
  if (!res.ok) {
    throw new Error(parsed.error || `HTTP ${res.status}`);
  }
  return parsed;
}

class GrossieStoreBridge {
  private listeners = new Set<Listener>();
  private toastSeq = 0;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastStateJson = "";

  private snap: GrossieUiSnapshot = {
    state: null,
    providers: null,
    selectedProjectId: readStoredString("grossie_project") || "grossie",
    selectedMissionId: readStoredString("grossie_mission"),
    selectedAgentId: "astra",
    focusedZoneId: "overview",
    graphicsPreset: (readStoredString("grossie_gfx") as GraphicsPreset) || "medium",
    reducedMotion: readInitialReducedMotion(),
    viewMode: (readStoredString("grossie_view_mode") as ViewMode) || "3d",
    webglFallbackReason: null,
    animationPreview: null,
    currentCheckpoint: null,
    currentVerification: null,
    busy: false,
    toast: null,
    derivedAgents: []
  };

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): GrossieUiSnapshot => this.snap;

  private update(patch: Partial<GrossieUiSnapshot>): void {
    const merged: GrossieUiSnapshot = {
      ...this.snap,
      ...patch
    };
    const nextDerived = merged.state
      ? deriveStationStatesFromSnapshot(
          merged.state.agents,
          merged.state.tasks,
          merged.state.approvals ?? [],
          merged.selectedMissionId
        )
      : [];
    this.snap = {
      ...merged,
      derivedAgents: nextDerived
    };
    for (const listener of this.listeners) {
      listener();
    }
  }

  notifyToast(text: string, isError = false): void {
    this.toastSeq += 1;
    const id = this.toastSeq;
    this.update({ toast: { text, isError, id } });
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      if (this.snap.toast?.id === id) {
        this.update({ toast: null });
      }
    }, 4500);
  }

  activeProject() {
    const s = this.snap.state;
    if (!s) return null;
    return s.projects.find(p => p.id === this.snap.selectedProjectId) || s.projects[0] || null;
  }

  missionsForProject() {
    const proj = this.activeProject();
    if (!this.snap.state || !proj) return [];
    return this.snap.state.missions.filter(m => m.projectId === proj.id);
  }

  selectedMission() {
    const missions = this.missionsForProject();
    return missions.find(m => m.id === this.snap.selectedMissionId) || null;
  }

  selectProject(projectId: string): void {
    writeStoredString("grossie_project", projectId);
    writeStoredString("grossie_mission", null);
    this.update({
      selectedProjectId: projectId,
      selectedMissionId: null,
      currentCheckpoint: null,
      currentVerification: null
    });
    void this.fetchCheckpointData();
  }

  selectMission(missionId: string | null): void {
    const clean = missionId && missionId.trim() ? missionId : null;
    writeStoredString("grossie_mission", clean);
    this.update({ selectedMissionId: clean });
    void this.fetchCheckpointData();
  }

  selectAgent(agentId: string, focusZone = false): void {
    const cfg = resolveCharacterConfig(agentId);
    this.update({
      selectedAgentId: agentId,
      animationPreview: null,
      ...(focusZone ? { focusedZoneId: cfg.zoneId } : {})
    });
  }

  focusZone(zoneId: HqZoneId | "overview"): void {
    this.update({ focusedZoneId: zoneId });
  }

  setGraphicsPreset(preset: GraphicsPreset): void {
    writeStoredString("grossie_gfx", preset);
    this.update({ graphicsPreset: preset });
  }

  setReducedMotion(enabled: boolean): void {
    this.update({ reducedMotion: enabled });
  }

  setViewMode(mode: ViewMode, fallbackReason: string | null = null): void {
    writeStoredString("grossie_view_mode", mode);
    this.update({ viewMode: mode, webglFallbackReason: fallbackReason });
  }

  triggerWebglFallback(reason: string): void {
    this.update({ viewMode: "2d", webglFallbackReason: reason });
  }

  setAnimationPreview(anim: LegoAnimationState | null): void {
    this.update({ animationPreview: anim });
  }

  async runAction(fn: () => Promise<void>): Promise<void> {
    if (this.snap.busy) return;
    this.update({ busy: true });
    try {
      await fn();
      await this.refresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.notifyToast(msg, true);
    } finally {
      this.update({ busy: false });
    }
  }

  async refresh(): Promise<void> {
    try {
      const state = await apiRequest<GrossieStateDto>("/api/state");
      this.lastStateJson = JSON.stringify(state);
      let nextProjectId = this.snap.selectedProjectId;
      if (!state.projects.some(p => p.id === nextProjectId)) {
        nextProjectId = state.projects[0]?.id || "grossie";
        writeStoredString("grossie_project", nextProjectId);
      }
      const projectMissions = state.missions.filter(m => m.projectId === nextProjectId);
      let nextMissionId = this.snap.selectedMissionId;
      if (!nextMissionId || !projectMissions.some(m => m.id === nextMissionId)) {
        nextMissionId = projectMissions[0]?.id || null;
        writeStoredString("grossie_mission", nextMissionId);
      }
      this.update({
        state,
        selectedProjectId: nextProjectId,
        selectedMissionId: nextMissionId
      });
      await this.fetchCheckpointData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.notifyToast(`No se puede conectar con Grossie: ${msg}`, true);
    }
  }

  async refreshProviders(showToast = false): Promise<void> {
    try {
      const providers = await apiRequest<ProvidersResponseDto>("/api/providers");
      this.update({ providers });
      if (showToast) {
        this.notifyToast("Conectores actualizados. Métricas honestadas (N/D sin invención).");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (showToast) this.notifyToast(msg, true);
    }
  }

  async fetchCheckpointData(): Promise<void> {
    const mission = this.selectedMission();
    if (!mission) {
      this.update({ currentCheckpoint: null, currentVerification: null });
      return;
    }
    const [cp, verif] = await Promise.all([
      apiRequest<ContextCheckpoint>(`/api/missions/${mission.id}/checkpoint`).catch(() => null),
      apiRequest<VerificationResponseDto>(`/api/missions/${mission.id}/verification`).catch(() => null)
    ]);
    this.update({ currentCheckpoint: cp, currentVerification: verif });
  }

  startPassivePolling(): void {
    if (this.pollTimer !== null) return;
    // Regla estricta GROS-19: El sondeo automático SOLO lee estado; NUNCA ejecuta modelos ni aprueba acciones.
    this.pollTimer = setInterval(() => {
      if (!this.snap.busy && typeof document !== "undefined" && !document.hidden) {
        void apiRequest<GrossieStateDto>("/api/state")
          .then(state => {
            const nextJson = JSON.stringify(state);
            if (nextJson !== this.lastStateJson) {
              this.lastStateJson = nextJson;
              this.update({ state });
            }
          })
          .catch(() => {
            // silent retry on next poll tick
          });
      }
    }, 1000);
  }
}

export const grossieStore = new GrossieStoreBridge();
