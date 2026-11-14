import { useGLTF } from "@react-three/drei";
import { useFrame } from "@react-three/fiber";
import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";
import type { HqZoneId } from "../../contracts/ui-contracts.ts";
import type { ProvidersResponseDto, ProviderSummaryDto } from "../types.ts";

interface HqEnvironment3DProps {
  readonly providers: ProvidersResponseDto | null;
  readonly shadowsEnabled: boolean;
  readonly reducedMotion: boolean;
  readonly onFocusZone: (zone: HqZoneId) => void;
}

const ZONE_MESH_TO_ID: Readonly<Record<string, HqZoneId>> = {
  Zone_CommandCenter: "command-center",
  Command_HoloTable_Geo: "command-center",
  Zone_ArchitectureStudio: "architecture-studio",
  Arch_BlueprintBoard_Geo: "architecture-studio",
  Zone_DevelopmentLab: "development-lab",
  DevLab_ServerRack_Geo: "development-lab",
  Zone_MemoryArchive: "memory-archive",
  Memory_Crystal_Core: "memory-archive",
  Memory_VaultRack_L: "memory-archive",
  Memory_VaultRack_R: "memory-archive",
  Zone_QASecurity: "qa-security",
  QA_SecurityGate_Geo: "qa-security",
  Zone_ProviderHub: "provider-hub",
  Provider_Bay_codex: "provider-hub",
  Provider_Bay_opencode: "provider-hub",
  Provider_Bay_claude: "provider-hub",
  Provider_Bay_gemini: "provider-hub",
  Zone_MeetingTable: "meeting-table",
  Meeting_Table_Geo: "meeting-table",
  Meeting_HoloProjector_Geo: "meeting-table"
};

type ProviderSlot = "codex" | "opencode" | "claude" | "gemini";

function resolveProviderColor(summary: ProviderSummaryDto | undefined): { hex: string; intensity: number } {
  if (!summary) {
    return { hex: "#64748b", intensity: 0.4 };
  }
  const quotaText = (summary.quotaDisplayText || "").toLowerCase();
  if (quotaText.includes("agotad") || quotaText.includes("exhaust") || quotaText.includes("0%")) {
    return { hex: "#f43f5e", intensity: 2.0 };
  }
  if (summary.availability === "available") {
    return { hex: "#34d399", intensity: 1.9 };
  }
  if (summary.installedBool || summary.availability === "unknown") {
    return { hex: "#f59e0b", intensity: 1.5 };
  }
  return { hex: "#475569", intensity: 0.45 };
}

export function HqEnvironment3D({
  providers,
  shadowsEnabled,
  reducedMotion,
  onFocusZone
}: HqEnvironment3DProps) {
  const gltf = useGLTF("/assets/models/grossie_hq_env.glb");
  const clonedMaterials = useRef<THREE.Material[]>([]);
  const beaconMaterials = useRef<Record<ProviderSlot, THREE.MeshStandardMaterial | null>>({
    codex: null,
    opencode: null,
    claude: null,
    gemini: null
  });
  const holoMatRef = useRef<THREE.MeshPhysicalMaterial | null>(null);

  const envScene = useMemo(() => {
    const root = gltf.scene.clone(true);
    const localMats: THREE.Material[] = [];

    root.traverse(obj => {
      if (!(obj instanceof THREE.Mesh)) return;
      const isTransparent =
        obj.name === "HQ_Glass_Partitions" ||
        obj.name === "Command_HoloTable_Geo" ||
        obj.name === "Meeting_HoloProjector_Geo" ||
        obj.name === "Memory_Crystal_Core";

      obj.castShadow = shadowsEnabled && !isTransparent;
      obj.receiveShadow = shadowsEnabled;

      if (!(obj.material instanceof THREE.MeshStandardMaterial)) return;
      const src = obj.material;

      if (obj.name.startsWith("Provider_Beacon_")) {
        const slot = obj.name.replace("Provider_Beacon_", "") as ProviderSlot;
        const beaconMat = new THREE.MeshStandardMaterial({
          color: src.color.clone(),
          emissive: src.emissive.clone(),
          emissiveIntensity: 1.4,
          roughness: 0.12,
          metalness: 0.08
        });
        beaconMaterials.current[slot] = beaconMat;
        localMats.push(beaconMat);
        obj.material = beaconMat;
        return;
      }

      const isHolo =
        obj.name === "Command_HoloTable_Geo" ||
        obj.name === "Meeting_HoloProjector_Geo" ||
        obj.name === "Memory_Crystal_Core";
      const isGlass = obj.name === "HQ_Glass_Partitions";

      const phys = new THREE.MeshPhysicalMaterial({
        color: src.color.clone(),
        emissive: src.emissive.clone(),
        emissiveIntensity: isHolo ? 1.45 : src.emissiveIntensity,
        roughness: isGlass || isHolo ? 0.08 : 0.20,
        metalness: src.metalness,
        clearcoat: isGlass || isHolo ? 0.65 : 0.42,
        clearcoatRoughness: 0.08,
        transparent: isGlass || isHolo || src.transparent,
        opacity: isGlass ? 0.42 : isHolo ? 0.84 : src.opacity,
        depthWrite: !(isGlass || isHolo)
      });

      if (isHolo && !holoMatRef.current) {
        holoMatRef.current = phys;
      }

      localMats.push(phys);
      obj.material = phys;
    });

    clonedMaterials.current = localMats;
    return root;
  }, [gltf.scene]);

  useEffect(() => {
    const slotSummaries: Record<ProviderSlot, ProviderSummaryDto | undefined> = {
      codex: providers?.unified?.codex ?? providers?.codex,
      opencode: providers?.unified?.opencode ?? providers?.opencode,
      claude: providers?.unified?.claude ?? providers?.unified?.anthropic,
      gemini: providers?.unified?.["google-gemini"] ?? providers?.google
    };

    for (const slot of ["codex", "opencode", "claude", "gemini"] as const) {
      const mat = beaconMaterials.current[slot];
      if (!mat) continue;
      const spec = resolveProviderColor(slotSummaries[slot]);
      mat.color.set(spec.hex);
      mat.emissive.set(spec.hex);
      mat.emissiveIntensity = spec.intensity;
    }
  }, [providers]);

  useEffect(() => {
    envScene.traverse(obj => {
      if (!(obj instanceof THREE.Mesh)) return;
      const isGlassOrHolo =
        obj.name === "HQ_Glass_Partitions" ||
        obj.name === "Command_HoloTable_Geo" ||
        obj.name === "Meeting_HoloProjector_Geo" ||
        obj.name === "Memory_Crystal_Core";
      obj.castShadow = shadowsEnabled && !isGlassOrHolo;
      obj.receiveShadow = shadowsEnabled;
    });
  }, [envScene, shadowsEnabled]);

  useEffect(() => {
    return () => {
      for (const mat of clonedMaterials.current) {
        mat.dispose();
      }
    };
  }, [envScene]);

  useFrame(state => {
    if (reducedMotion || !holoMatRef.current) return;
    const pulse = 1.25 + Math.sin(state.clock.elapsedTime * 2.2) * 0.25;
    holoMatRef.current.emissiveIntensity = pulse;
  });

  return (
    <group
      name="grossie-hq-environment"
      onClick={ev => {
        const zoneId = ZONE_MESH_TO_ID[ev.object.name];
        if (zoneId) {
          ev.stopPropagation();
          onFocusZone(zoneId);
        }
      }}
    >
      <primitive object={envScene} />
    </group>
  );
}

useGLTF.preload("/assets/models/grossie_hq_env.glb");
