import { Canvas, useThree } from "@react-three/fiber";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import {
  ANIMATION_CLIP_MAP,
  resolveCharacterConfig,
  type DerivedAgentPresentation,
  type HqZoneId,
  type LegoAnimationState
} from "../../contracts/ui-contracts.ts";
import type { GraphicsPreset, ProvidersResponseDto, ViewMode } from "../types.ts";
import { AgentCharacter3D } from "./AgentCharacter3D.tsx";
import { CameraRig } from "./CameraRig.tsx";
import { HqEnvironment3D } from "./HqEnvironment3D.tsx";
import { InstancedStudBaseplate } from "./InstancedStudBaseplate.tsx";
import { createLocalStudioEnvironment } from "./procedural-textures.ts";
import { SceneTelemetryExporter } from "./SceneTelemetryExporter.tsx";
import { WebGLErrorBoundary } from "./WebGLErrorBoundary.tsx";
import { Workstation3D } from "./Workstation3D.tsx";

interface StudioEnvironmentRigProps {
  readonly onContextLost: (reason: string) => void;
  readonly registerSimulateLoss: (fn: () => void) => void;
}

function StudioEnvironmentRig({
  onContextLost,
  registerSimulateLoss
}: StudioEnvironmentRigProps) {
  const { gl, scene } = useThree();

  useEffect(() => {
    const envTex = createLocalStudioEnvironment(gl);
    scene.environment = envTex;

    const canvas = gl.domElement;
    const handleLost = (ev: Event) => {
      ev.preventDefault();
      onContextLost("Contexto WebGL perdido; activando vista 2D accesible.");
    };
    canvas.addEventListener("webglcontextlost", handleLost);

    registerSimulateLoss(() => {
      const ext = gl.getContext().getExtension("WEBGL_lose_context");
      if (ext) {
        ext.loseContext();
      } else {
        onContextLost("Pérdida de contexto WebGL simulada.");
      }
    });

    return () => {
      canvas.removeEventListener("webglcontextlost", handleLost);
      if (scene.environment === envTex) {
        scene.environment = null;
      }
      envTex.dispose();
    };
  }, [gl, scene, onContextLost, registerSimulateLoss]);

  return null;
}

interface GrossieHqCanvasProps {
  readonly derivedAgents: readonly DerivedAgentPresentation[];
  readonly providers: ProvidersResponseDto | null;
  readonly selectedAgentId: string;
  readonly focusedZoneId: HqZoneId | "overview";
  readonly graphicsPreset: GraphicsPreset;
  readonly reducedMotion: boolean;
  readonly viewMode: ViewMode;
  readonly fallbackReason: string | null;
  readonly animationPreview: LegoAnimationState | null;
  readonly onSelectAgent: (agentId: string) => void;
  readonly onFocusZone: (zone: HqZoneId) => void;
  readonly onFallbackTo2D: (reason: string) => void;
}

const PRESET_DPR: Readonly<Record<GraphicsPreset, [number, number]>> = {
  low: [1, 1],
  medium: [1, 1.5],
  high: [1, 2]
};

export function GrossieHqCanvas({
  derivedAgents,
  providers,
  selectedAgentId,
  focusedZoneId,
  graphicsPreset,
  reducedMotion,
  viewMode,
  fallbackReason,
  animationPreview,
  onSelectAgent,
  onFocusZone,
  onFallbackTo2D
}: GrossieHqCanvasProps) {
  const agentRefs = useRef<Map<string, THREE.Group>>(new Map());
  const simulateLossRef = useRef<() => void>(() => {
    onFallbackTo2D("Modo 2D activado manualmente.");
  });
  const [loadedModels] = useState<readonly string[]>([
    "character_base.glb",
    "workstation_modular.glb",
    "grossie_hq_env.glb"
  ]);

  const registerRef = useCallback((agentId: string, group: THREE.Group | null) => {
    if (group) {
      agentRefs.current.set(agentId, group);
    } else {
      agentRefs.current.delete(agentId);
    }
  }, []);

  const shadowsEnabled = graphicsPreset !== "low";
  const shadowSize = graphicsPreset === "high" ? 2048 : 1024;
  const dpr = PRESET_DPR[graphicsPreset];

  const activeSelectionCanonical = useMemo(
    () => resolveCharacterConfig(selectedAgentId).canonicalId,
    [selectedAgentId]
  );

  const effectiveAgents = useMemo(
    () =>
      derivedAgents.map(agent => {
        const cfg = resolveCharacterConfig(agent.agentId);
        const isSelected = cfg.canonicalId === activeSelectionCanonical;
        if (!isSelected || !animationPreview) return agent;
        return {
          ...agent,
          animationState: animationPreview,
          clipName: ANIMATION_CLIP_MAP[animationPreview]
        };
      }),
    [derivedAgents, activeSelectionCanonical, animationPreview]
  );

  return (
    <WebGLErrorBoundary onFallback={onFallbackTo2D}>
      <div className="hq-canvas-shell">
        <Canvas
          id="grossie3dCanvas"
          shadows={shadowsEnabled}
          dpr={dpr}
          camera={{ position: [12.4, 11.2, 14.2], fov: 36, near: 0.2, far: 90 }}
          gl={{
            antialias: graphicsPreset !== "low",
            powerPreference: "high-performance",
            toneMapping: THREE.ACESFilmicToneMapping,
            toneMappingExposure: 1.08
          }}
        >
          <color attach="background" args={["#0f1828"]} />
          <fog attach="fog" args={["#0f1828", 22, 46]} />

          <ambientLight intensity={0.45} color="#cbd8f6" />
          <hemisphereLight args={["#dbeafe", "#1e293b", 0.55]} />
          <directionalLight
            position={[9, 14, 10]}
            intensity={1.9}
            color="#fff7ed"
            castShadow={shadowsEnabled}
            shadow-mapSize-width={shadowSize}
            shadow-mapSize-height={shadowSize}
            shadow-camera-near={1}
            shadow-camera-far={38}
            shadow-camera-left={-12}
            shadow-camera-right={12}
            shadow-camera-top={12}
            shadow-camera-bottom={-12}
            shadow-bias={-0.0005}
          />
          <directionalLight position={[-10, 7, -8]} intensity={0.65} color="#7dd3fc" />

          <StudioEnvironmentRig
            onContextLost={onFallbackTo2D}
            registerSimulateLoss={fn => {
              simulateLossRef.current = fn;
            }}
          />

          <CameraRig focusedZoneId={focusedZoneId} reducedMotion={reducedMotion} />

          {/* Modular Brick Floor Baseplate */}
          <InstancedStudBaseplate
            widthStuds={24}
            depthStuds={22}
            pitch={0.65}
            color="#182438"
            position={[0, -0.08, 0.6]}
            receiveShadow={shadowsEnabled}
          />

          {/* Raised Command Center Brick Platform */}
          <InstancedStudBaseplate
            widthStuds={6}
            depthStuds={5}
            pitch={0.62}
            color="#262f52"
            position={[0, 0.08, -4.4]}
            receiveShadow={shadowsEnabled}
          />

          <Suspense fallback={null}>
            <HqEnvironment3D
              providers={providers}
              shadowsEnabled={shadowsEnabled}
              reducedMotion={reducedMotion}
              onFocusZone={onFocusZone}
            />
            {effectiveAgents.map(agent => {
              const cfg = resolveCharacterConfig(agent.agentId);
              const isSelected = cfg.canonicalId === activeSelectionCanonical;

              return (
                <group key={agent.agentId}>
                  <Workstation3D
                    agentId={agent.agentId}
                    agentName={cfg.displayName}
                    accentHex={cfg.accentHex}
                    position={cfg.stationPosition}
                    rotationY={cfg.stationRotationY}
                    monitorState={agent.monitorState}
                    taskTitle={agent.activeTask?.title || `${cfg.title} · Standby`}
                    selected={isSelected}
                    shadowsEnabled={shadowsEnabled}
                    onSelect={onSelectAgent}
                  />
                  <AgentCharacter3D
                    agentId={agent.agentId}
                    config={cfg}
                    animationState={agent.animationState}
                    faceExpression={agent.faceExpression}
                    position={cfg.stationPosition}
                    rotationY={cfg.stationRotationY}
                    selected={isSelected}
                    shadowsEnabled={shadowsEnabled}
                    reducedMotion={reducedMotion}
                    onSelect={onSelectAgent}
                    registerRef={registerRef}
                  />
                </group>
              );
            })}

            <SceneTelemetryExporter
              derivedAgents={effectiveAgents}
              selectedAgentId={selectedAgentId}
              focusedZoneId={focusedZoneId}
              graphicsPreset={graphicsPreset}
              reducedMotion={reducedMotion}
              viewMode={viewMode}
              fallbackReason={fallbackReason}
              loadedModels={loadedModels}
              agentRefs={agentRefs}
              onSimulateContextLoss={() => simulateLossRef.current()}
            />
          </Suspense>
        </Canvas>
      </div>
    </WebGLErrorBoundary>
  );
}
