import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useRef } from "react";
import * as THREE from "three";
import {
  HQ_ZONES,
  resolveCharacterConfig,
  type DerivedAgentPresentation
} from "../../contracts/ui-contracts.ts";
import type {
  AgentScreenTelemetry,
  GraphicsPreset,
  Grossie3dGlobalTelemetry,
  ViewMode
} from "../types.ts";

declare global {
  interface Window {
    __GROSSIE_3D__?: Grossie3dGlobalTelemetry;
  }
}

interface SceneTelemetryExporterProps {
  readonly derivedAgents: readonly DerivedAgentPresentation[];
  readonly selectedAgentId: string;
  readonly focusedZoneId: string;
  readonly graphicsPreset: GraphicsPreset;
  readonly reducedMotion: boolean;
  readonly viewMode: ViewMode;
  readonly fallbackReason: string | null;
  readonly loadedModels: readonly string[];
  readonly agentRefs: React.MutableRefObject<Map<string, THREE.Group>>;
  readonly onSimulateContextLoss: () => void;
}

export function SceneTelemetryExporter({
  derivedAgents,
  selectedAgentId,
  focusedZoneId,
  graphicsPreset,
  reducedMotion,
  viewMode,
  fallbackReason,
  loadedModels,
  agentRefs,
  onSimulateContextLoss
}: SceneTelemetryExporterProps) {
  const { camera, gl } = useThree();
  const projected = useRef(new THREE.Vector3());

  const publish = () => {
    camera.updateMatrixWorld();
    const rect = gl.domElement.getBoundingClientRect();
    const agentsMap: Record<string, AgentScreenTelemetry> = {};

    for (const item of derivedAgents) {
      const cfg = resolveCharacterConfig(item.agentId);
      const grp = agentRefs.current.get(item.agentId);
      let screenX = rect.left + rect.width * 0.5;
      let screenY = rect.top + rect.height * 0.5;
      let visible = false;

      if (grp) {
        grp.updateWorldMatrix(true, false);
        grp.getWorldPosition(projected.current);
        projected.current.y += 1.15;
        projected.current.project(camera);
        visible =
          projected.current.z >= -1 &&
          projected.current.z <= 1 &&
          projected.current.x >= -1 &&
          projected.current.x <= 1 &&
          projected.current.y >= -1 &&
          projected.current.y <= 1;
        screenX = rect.left + (projected.current.x * 0.5 + 0.5) * rect.width;
        screenY = rect.top + (-projected.current.y * 0.5 + 0.5) * rect.height;
      }

      agentsMap[cfg.canonicalId] = {
        agentId: item.agentId,
        canonicalId: cfg.canonicalId,
        displayName: item.displayName,
        zoneId: item.zoneId,
        animationState: item.animationState,
        clipName: item.clipName,
        monitorState: item.monitorState,
        screenPosition: {
          x: Math.round(screenX),
          y: Math.round(screenY),
          visible
        }
      };
    }

    const isReady = derivedAgents.length > 0 && agentRefs.current.size >= derivedAgents.length;
    window.__GROSSIE_3D__ = {
      ready: isReady,
      loadedModels,
      selectedAgentId,
      focusedZoneId,
      graphicsPreset,
      reducedMotion,
      viewMode,
      fallbackReason,
      zones: HQ_ZONES.map(z => z.id),
      agents: agentsMap,
      simulateContextLoss: onSimulateContextLoss
    };
  };

  useEffect(() => {
    publish();
    const onScrollOrResize = () => publish();
    window.addEventListener("scroll", onScrollOrResize, { passive: true });
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScrollOrResize);
      window.removeEventListener("resize", onScrollOrResize);
    };
  });

  useFrame(() => {
    publish();
  });

  return null;
}
