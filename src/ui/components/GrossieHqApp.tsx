import { useEffect, useSyncExternalStore } from "react";
import { grossieStore } from "../bridge/grossie-store-bridge.ts";
import { GrossieHqCanvas } from "../scene/GrossieHqCanvas.tsx";
import { HqHudOverlay } from "./HqHudOverlay.tsx";

export function GrossieHqApp() {
  const snap = useSyncExternalStore(grossieStore.subscribe, grossieStore.getSnapshot);

  // Sync window.__GROSSIE_3D__ metadata even when 2D fallback mode is active
  useEffect(() => {
    if (snap.viewMode === "2d") {
      window.__GROSSIE_3D__ = {
        ready: false,
        loadedModels: window.__GROSSIE_3D__?.loadedModels ?? [],
        selectedAgentId: snap.selectedAgentId,
        focusedZoneId: snap.focusedZoneId,
        graphicsPreset: snap.graphicsPreset,
        reducedMotion: snap.reducedMotion,
        viewMode: "2d",
        fallbackReason: snap.webglFallbackReason,
        zones: window.__GROSSIE_3D__?.zones ?? [],
        agents: window.__GROSSIE_3D__?.agents ?? {}
      };
    }
  }, [snap.viewMode, snap.selectedAgentId, snap.focusedZoneId, snap.graphicsPreset, snap.reducedMotion, snap.webglFallbackReason]);

  return (
    <div className="hq-3d-wrapper">
      <HqHudOverlay
        focusedZoneId={snap.focusedZoneId}
        graphicsPreset={snap.graphicsPreset}
        reducedMotion={snap.reducedMotion}
        viewMode={snap.viewMode}
        fallbackReason={snap.webglFallbackReason}
        onFocusZone={zone => grossieStore.focusZone(zone)}
        onChangeGraphics={preset => grossieStore.setGraphicsPreset(preset)}
        onToggleReducedMotion={() => grossieStore.setReducedMotion(!snap.reducedMotion)}
        onToggleViewMode={() =>
          grossieStore.setViewMode(snap.viewMode === "3d" ? "2d" : "3d", null)
        }
      />

      {snap.viewMode === "3d" ? (
        <GrossieHqCanvas
          derivedAgents={snap.derivedAgents}
          providers={snap.providers}
          selectedAgentId={snap.selectedAgentId}
          focusedZoneId={snap.focusedZoneId}
          graphicsPreset={snap.graphicsPreset}
          reducedMotion={snap.reducedMotion}
          viewMode={snap.viewMode}
          fallbackReason={snap.webglFallbackReason}
          animationPreview={snap.animationPreview}
          onSelectAgent={id => grossieStore.selectAgent(id, true)}
          onFocusZone={zone => grossieStore.focusZone(zone)}
          onFallbackTo2D={reason => grossieStore.triggerWebglFallback(reason)}
        />
      ) : null}
    </div>
  );
}
