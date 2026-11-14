import { useGLTF } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import { clone as cloneSkeleton } from "three/examples/jsm/utils/SkeletonUtils.js";
import {
  ANIMATION_CLIP_MAP,
  type CharacterAccessoryId,
  type CharacterFaceExpression,
  type CharacterVisualConfig,
  type LegoAnimationState
} from "../../contracts/ui-contracts.ts";
import { getFaceExpressionTexture } from "./procedural-textures.ts";

interface AgentCharacter3DProps {
  readonly agentId: string;
  readonly config: CharacterVisualConfig;
  readonly animationState: LegoAnimationState;
  readonly faceExpression: CharacterFaceExpression;
  readonly position: readonly [number, number, number];
  readonly rotationY: number;
  readonly selected: boolean;
  readonly shadowsEnabled: boolean;
  readonly reducedMotion: boolean;
  readonly onSelect: (agentId: string) => void;
  readonly registerRef?: (agentId: string, group: THREE.Group | null) => void;
}

const ACCESSORY_MESH_MAP: Readonly<Record<CharacterAccessoryId, string>> = {
  crown: "Accessory_Crown",
  "visor-hat": "Accessory_VisorHat",
  goggles: "Accessory_Goggles",
  "tech-cap": "Accessory_TechCap",
  headset: "Accessory_Headset",
  "qa-helmet": "Accessory_QAHelmet"
};

export function AgentCharacter3D({
  agentId,
  config,
  animationState,
  faceExpression,
  position,
  rotationY,
  selected,
  shadowsEnabled,
  reducedMotion,
  onSelect,
  registerRef
}: AgentCharacter3DProps) {
  const gltf = useGLTF("/assets/models/character_base.glb");
  const groupRef = useRef<THREE.Group>(null);
  const mixerRef = useRef<THREE.AnimationMixer | null>(null);
  const actionsRef = useRef<Map<string, THREE.AnimationAction>>(new Map());
  const currentActionRef = useRef<THREE.AnimationAction | null>(null);
  const headMatRef = useRef<THREE.MeshPhysicalMaterial | null>(null);
  const toolPadRef = useRef<THREE.Object3D | null>(null);
  const clonedMaterials = useRef<THREE.Material[]>([]);

  const clonedScene = useMemo(() => {
    const root = cloneSkeleton(gltf.scene);
    const localMats: THREE.Material[] = [];
    const targetAccessoryMesh = ACCESSORY_MESH_MAP[config.accessory];

    root.traverse(obj => {
      if (obj.name === "Accessory_ToolPad") {
        toolPadRef.current = obj;
      }
      if (obj.name.startsWith("Accessory_") && obj.name !== "Accessory_ToolPad") {
        obj.visible = obj.name === targetAccessoryMesh;
      }

      if (!(obj instanceof THREE.Mesh)) return;
      obj.castShadow = shadowsEnabled;
      obj.receiveShadow = shadowsEnabled;

      if (!(obj.material instanceof THREE.MeshStandardMaterial)) return;
      const src = obj.material;

      let color = src.color.clone();
      let metalness = src.metalness;
      let roughness = 0.18;
      let clearcoat = 0.44;

      if (obj.name === "Torso_Geo" || obj.name === "Arm_L_Geo" || obj.name === "Arm_R_Geo") {
        color = new THREE.Color(config.torsoHex);
      } else if (obj.name === "Hips_Geo" || obj.name === "Leg_L_Geo" || obj.name === "Leg_R_Geo") {
        color = new THREE.Color(config.legsHex);
      } else if (obj.name.startsWith("Accessory_") && obj.name !== "Accessory_ToolPad") {
        color = new THREE.Color(config.accentHex);
        if (config.accessory === "crown") {
          metalness = 0.55;
          roughness = 0.16;
        }
      }

      const phys = new THREE.MeshPhysicalMaterial({
        color,
        map: src.map,
        emissive: src.emissive.clone(),
        emissiveIntensity: src.emissiveIntensity,
        roughness,
        metalness,
        clearcoat,
        clearcoatRoughness: 0.08,
        ior: 1.49,
        envMapIntensity: 1.2
      });

      if (obj.name === "Head_Geo") {
        headMatRef.current = phys;
      }

      obj.material = phys;
      localMats.push(phys);
    });

    clonedMaterials.current = localMats;
    return root;
  }, [gltf.scene, config]);

  // Setup AnimationMixer & all 11 baked glTF clips
  useEffect(() => {
    const mixer = new THREE.AnimationMixer(clonedScene);
    const map = new Map<string, THREE.AnimationAction>();
    for (const clip of gltf.animations) {
      const action = mixer.clipAction(clip);
      action.enabled = true;
      map.set(clip.name, action);
    }
    mixerRef.current = mixer;
    actionsRef.current = map;

    const initialClip = ANIMATION_CLIP_MAP[animationState] || "Idle";
    const initialAction = map.get(initialClip) ?? map.get("Idle") ?? null;
    if (initialAction) {
      initialAction.reset().play();
      currentActionRef.current = initialAction;
    }

    return () => {
      mixer.stopAllAction();
      mixer.uncacheRoot(clonedScene);
      mixerRef.current = null;
      actionsRef.current.clear();
      currentActionRef.current = null;
    };
  }, [clonedScene, gltf.animations]);

  // Cross-fade smoothly when animationState changes
  useEffect(() => {
    const clipName = ANIMATION_CLIP_MAP[animationState] || "Idle";
    const nextAction = actionsRef.current.get(clipName) ?? actionsRef.current.get("Idle") ?? null;
    const prevAction = currentActionRef.current;

    if (toolPadRef.current) {
      toolPadRef.current.visible =
        animationState === "reviewing" ||
        animationState === "handoff" ||
        animationState === "thinking";
    }

    if (nextAction && nextAction !== prevAction) {
      const fadeDuration = reducedMotion ? 0.01 : 0.24;
      nextAction.reset();
      nextAction.setEffectiveTimeScale(1);
      nextAction.setEffectiveWeight(1);
      nextAction.play();
      if (prevAction) {
        prevAction.crossFadeTo(nextAction, fadeDuration, false);
      }
      currentActionRef.current = nextAction;
    }
  }, [animationState, reducedMotion]);

  // Swap printed facial expression texture dynamically
  useEffect(() => {
    if (!headMatRef.current) return;
    headMatRef.current.map = getFaceExpressionTexture(faceExpression);
    headMatRef.current.needsUpdate = true;
  }, [faceExpression]);

  useEffect(() => {
    clonedScene.traverse(obj => {
      if (obj instanceof THREE.Mesh) {
        obj.castShadow = shadowsEnabled;
        obj.receiveShadow = shadowsEnabled;
      }
    });
  }, [clonedScene, shadowsEnabled]);

  useEffect(() => {
    return () => {
      for (const mat of clonedMaterials.current) {
        mat.dispose();
      }
    };
  }, [clonedScene]);

  const charPivotRef = useRef<THREE.Group>(null);

  useEffect(() => {
    registerRef?.(agentId, charPivotRef.current);
    return () => registerRef?.(agentId, null);
  }, [agentId, registerRef]);

  useFrame((_state, delta) => {
    if (!mixerRef.current) return;
    const step = reducedMotion ? Math.min(delta, 0.05) * 0.15 : Math.min(delta, 0.05);
    mixerRef.current.update(step);
  });

  // Standing states step beside the swivel chair and turn toward the viewer/room so printed faces are visible;
  // seated states center cleanly on the chair cushion (Three.js z = -0.22) facing the monitors.
  const isSeated = animationState === "typing" || animationState === "sitting";
  const standOffset: readonly [number, number, number] = isSeated ? [0, 0, -0.22] : [1.02, 0, -0.18];
  const standYaw = isSeated ? 0 : Math.PI * 0.78;

  return (
    <group
      ref={groupRef}
      name={`agent-${agentId}`}
      position={position}
      rotation={[0, rotationY, 0]}
      onClick={ev => {
        ev.stopPropagation();
        onSelect(agentId);
      }}
      onPointerOver={ev => {
        ev.stopPropagation();
        document.body.style.cursor = "pointer";
      }}
      onPointerOut={() => {
        document.body.style.cursor = "auto";
      }}
    >
      <group ref={charPivotRef} position={standOffset} rotation={[0, standYaw, 0]}>
        <primitive object={clonedScene} />

        {/* Invisible bounding hit-cylinder for reliable 3D raycasting on SkinnedMesh */}
        <mesh position={[0, 1.05, 0]}>
          <cylinderGeometry args={[0.48, 0.48, 2.1, 12]} />
          <meshBasicMaterial transparent opacity={0} depthWrite={false} />
        </mesh>

        {/* Status / Alert floating brick indicator */}
        {animationState === "awaiting-approval" ? (
          <mesh position={[0, 2.58, 0]}>
            <octahedronGeometry args={[0.16, 0]} />
            <meshStandardMaterial color="#f59e0b" emissive="#f59e0b" emissiveIntensity={1.6} />
          </mesh>
        ) : null}
        {animationState === "error" ? (
          <mesh position={[0, 2.58, 0]}>
            <octahedronGeometry args={[0.16, 0]} />
            <meshStandardMaterial color="#f43f5e" emissive="#f43f5e" emissiveIntensity={1.8} />
          </mesh>
        ) : null}
        {animationState === "celebrating" ? (
          <mesh position={[0, 2.65, 0]}>
            <octahedronGeometry args={[0.14, 0]} />
            <meshStandardMaterial color="#34d399" emissive="#34d399" emissiveIntensity={1.6} />
          </mesh>
        ) : null}

        {selected ? (
          <mesh position={[0, 0.03, 0]} rotation={[-Math.PI * 0.5, 0, 0]}>
            <ringGeometry args={[0.52, 0.64, 32]} />
            <meshBasicMaterial color={config.accentHex} transparent opacity={0.92} />
          </mesh>
        ) : null}
      </group>
    </group>
  );
}

useGLTF.preload("/assets/models/character_base.glb");
