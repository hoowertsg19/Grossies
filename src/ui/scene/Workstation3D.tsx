import { useGLTF } from "@react-three/drei";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import type { LegoMonitorDisplayState } from "../../contracts/ui-contracts.ts";
import { createMonitorCanvasTexture, drawMonitorScreenCanvas } from "./procedural-textures.ts";

interface Workstation3DProps {
  readonly agentId: string;
  readonly agentName: string;
  readonly accentHex: string;
  readonly position: readonly [number, number, number];
  readonly rotationY: number;
  readonly monitorState: LegoMonitorDisplayState;
  readonly taskTitle: string;
  readonly selected: boolean;
  readonly shadowsEnabled: boolean;
  readonly onSelect: (agentId: string) => void;
}

const BEACON_COLORS: Readonly<Record<LegoMonitorDisplayState, { color: string; intensity: number }>> = {
  "screen-off": { color: "#475569", intensity: 0.35 },
  "terminal-streaming": { color: "#38bdf8", intensity: 1.8 },
  "warning-yellow": { color: "#f59e0b", intensity: 2.1 },
  "error-red": { color: "#f43f5e", intensity: 2.2 },
  "success-green": { color: "#34d399", intensity: 2.0 }
};

export function Workstation3D({
  agentId,
  agentName,
  accentHex,
  position,
  rotationY,
  monitorState,
  taskTitle,
  selected,
  shadowsEnabled,
  onSelect
}: Workstation3DProps) {
  const gltf = useGLTF("/assets/models/workstation_modular.glb");
  const clonedMaterials = useRef<THREE.Material[]>([]);
  const screenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const screenTextureRef = useRef<THREE.CanvasTexture | null>(null);
  const screenMatRef = useRef<THREE.MeshStandardMaterial | null>(null);
  const beaconMatRef = useRef<THREE.MeshStandardMaterial | null>(null);

  const clonedScene = useMemo(() => {
    const root = gltf.scene.clone(true);
    const localMats: THREE.Material[] = [];

    const screenAsset = createMonitorCanvasTexture("screen-off", agentName, taskTitle);
    screenCanvasRef.current = screenAsset.canvas;
    screenTextureRef.current = screenAsset.texture;

    const screenMat = new THREE.MeshStandardMaterial({
      map: screenAsset.texture,
      emissiveMap: screenAsset.texture,
      emissive: new THREE.Color("#ffffff"),
      emissiveIntensity: 0.85,
      roughness: 0.14,
      metalness: 0.05
    });
    screenMatRef.current = screenMat;
    localMats.push(screenMat);

    const beaconMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color("#38bdf8"),
      emissive: new THREE.Color("#38bdf8"),
      emissiveIntensity: 1.2,
      roughness: 0.1,
      metalness: 0.05
    });
    beaconMatRef.current = beaconMat;
    localMats.push(beaconMat);

    root.traverse(obj => {
      if (!(obj instanceof THREE.Mesh)) return;
      obj.castShadow = shadowsEnabled;
      obj.receiveShadow = shadowsEnabled;

      if (obj.name === "Monitor_Main_Screen" || obj.name === "Monitor_Secondary_Screen") {
        obj.material = screenMat;
        return;
      }
      if (obj.name === "Status_Beacon_Orb") {
        obj.material = beaconMat;
        return;
      }

      if (obj.material instanceof THREE.MeshStandardMaterial) {
        const cloned = obj.material.clone();
        if (obj.name === "Chair_Back_Geo" || obj.name === "Chair_Seat_Geo" || obj.name === "Mug_Geo") {
          cloned.color.set(accentHex);
        }
        const phys = new THREE.MeshPhysicalMaterial({
          color: cloned.color,
          map: cloned.map,
          roughness: Math.min(0.24, cloned.roughness),
          metalness: cloned.metalness,
          clearcoat: cloned.metalness > 0.4 ? 0.15 : 0.42,
          clearcoatRoughness: 0.09,
          ior: 1.49,
          envMapIntensity: 1.15
        });
        cloned.dispose();
        obj.material = phys;
        localMats.push(phys);
      }
    });

    clonedMaterials.current = localMats;
    return root;
  }, [gltf.scene, accentHex, agentName]);

  useEffect(() => {
    clonedScene.traverse(obj => {
      if (obj instanceof THREE.Mesh) {
        obj.castShadow = shadowsEnabled;
        obj.receiveShadow = shadowsEnabled;
      }
    });
  }, [clonedScene, shadowsEnabled]);

  useEffect(() => {
    if (screenCanvasRef.current && screenTextureRef.current && screenMatRef.current) {
      drawMonitorScreenCanvas(screenCanvasRef.current, monitorState, agentName, taskTitle);
      screenTextureRef.current.needsUpdate = true;
      screenMatRef.current.emissiveIntensity = monitorState === "screen-off" ? 0.25 : 0.95;
    }
    if (beaconMatRef.current) {
      const cfg = BEACON_COLORS[monitorState];
      beaconMatRef.current.color.set(cfg.color);
      beaconMatRef.current.emissive.set(cfg.color);
      beaconMatRef.current.emissiveIntensity = cfg.intensity;
    }
  }, [monitorState, agentName, taskTitle]);

  useEffect(() => {
    return () => {
      screenTextureRef.current?.dispose();
      for (const m of clonedMaterials.current) {
        m.dispose();
      }
    };
  }, [clonedScene]);

  return (
    <group
      name={`workstation-${agentId}`}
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
      <primitive object={clonedScene} />
      {selected ? (
        <mesh position={[0, 0.02, -0.35]} rotation={[-Math.PI * 0.5, 0, 0]}>
          <ringGeometry args={[1.38, 1.54, 36]} />
          <meshBasicMaterial color={accentHex} transparent opacity={0.82} />
        </mesh>
      ) : null}
    </group>
  );
}

useGLTF.preload("/assets/models/workstation_modular.glb");
