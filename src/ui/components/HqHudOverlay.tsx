import { HQ_ZONES, type HqZoneId } from "../../contracts/ui-contracts.ts";
import type { GraphicsPreset, ViewMode } from "../types.ts";

interface HqHudOverlayProps {
  readonly focusedZoneId: HqZoneId | "overview";
  readonly graphicsPreset: GraphicsPreset;
  readonly reducedMotion: boolean;
  readonly viewMode: ViewMode;
  readonly fallbackReason: string | null;
  readonly onFocusZone: (zone: HqZoneId | "overview") => void;
  readonly onChangeGraphics: (preset: GraphicsPreset) => void;
  readonly onToggleReducedMotion: () => void;
  readonly onToggleViewMode: () => void;
}

export function HqHudOverlay({
  focusedZoneId,
  graphicsPreset,
  reducedMotion,
  viewMode,
  fallbackReason,
  onFocusZone,
  onChangeGraphics,
  onToggleReducedMotion,
  onToggleViewMode
}: HqHudOverlayProps) {
  return (
    <div className="hq-hud-bar" role="toolbar" aria-label="Controles de Grossie HQ 3D">
      <div className="hq-zone-pills" role="group" aria-label="Cámaras de zona">
        <button
          type="button"
          className={`hq-pill-btn ${focusedZoneId === "overview" ? "active" : ""}`}
          data-zone="overview"
          onClick={() => onFocusZone("overview")}
        >
          Vista General
        </button>
        {HQ_ZONES.map(zone => (
          <button
            key={zone.id}
            type="button"
            className={`hq-pill-btn ${focusedZoneId === zone.id ? "active" : ""}`}
            data-zone={zone.id}
            onClick={() => onFocusZone(zone.id)}
          >
            {zone.label}
          </button>
        ))}
      </div>

      <div className="hq-controls-right">
        <label className="hq-select-wrap">
          <span>Calidad</span>
          <select
            id="graphicsPresetSelect"
            aria-label="Calidad gráfica 3D"
            value={graphicsPreset}
            onChange={ev => onChangeGraphics(ev.target.value as GraphicsPreset)}
          >
            <option value="low">Bajo</option>
            <option value="medium">Medio</option>
            <option value="high">Alto</option>
          </select>
        </label>

        <button
          type="button"
          id="toggleReducedMotionBtn"
          className={`hq-pill-btn ${reducedMotion ? "active" : ""}`}
          aria-pressed={reducedMotion}
          onClick={onToggleReducedMotion}
        >
          {reducedMotion ? "Movimiento Reducido: ON" : "Movimiento Reducido"}
        </button>

        <button
          type="button"
          id="toggleViewModeBtn"
          className="hq-pill-btn accent"
          aria-pressed={viewMode === "2d"}
          onClick={onToggleViewMode}
        >
          {viewMode === "3d" ? "Cambiar a 2D" : "Volver a 3D"}
        </button>
      </div>

      {fallbackReason ? (
        <div id="webglFallbackBanner" className="hq-fallback-banner" role="status">
          Fallback 2D activo: {fallbackReason}
        </div>
      ) : null}
    </div>
  );
}
