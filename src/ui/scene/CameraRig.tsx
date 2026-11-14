import { OrbitControls } from "@react-three/drei";
import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useRef, type ComponentRef } from "react";
import * as THREE from "three";
import { HQ_ZONES, type HqZoneId } from "../../contracts/ui-contracts.ts";

interface CameraRigProps {
  readonly focusedZoneId: HqZoneId | "overview";
  readonly reducedMotion: boolean;
  readonly overviewPosition?: readonly [number, number, number];
  readonly overviewTarget?: readonly [number, number, number];
}

const DEFAULT_OVERVIEW_POS: readonly [number, number, number] = [12.4, 11.2, 14.2];
const DEFAULT_OVERVIEW_TARGET: readonly [number, number, number] = [0, 0.7, 0.5];

export function CameraRig({
  focusedZoneId,
  reducedMotion,
  overviewPosition = DEFAULT_OVERVIEW_POS,
  overviewTarget = DEFAULT_OVERVIEW_TARGET
}: CameraRigProps) {
  const controlsRef = useRef<ComponentRef<typeof OrbitControls>>(null);
  const { camera } = useThree();
  const desiredPos = useRef(new THREE.Vector3(...overviewPosition));
  const desiredTarget = useRef(new THREE.Vector3(...overviewTarget));
  const transitioning = useRef(false);

  useEffect(() => {
    if (focusedZoneId === "overview") {
      desiredPos.current.set(...overviewPosition);
      desiredTarget.current.set(...overviewTarget);
    } else {
      const zone = HQ_ZONES.find(z => z.id === focusedZoneId);
      if (zone) {
        desiredPos.current.set(...zone.cameraPosition);
        desiredTarget.current.set(...zone.cameraTarget);
      }
    }

    if (reducedMotion) {
      camera.position.copy(desiredPos.current);
      if (controlsRef.current) {
        controlsRef.current.target.copy(desiredTarget.current);
        controlsRef.current.update();
      }
      transitioning.current = false;
    } else {
      transitioning.current = true;
    }
  }, [focusedZoneId, reducedMotion, overviewPosition, overviewTarget, camera]);

  useFrame((_state, delta) => {
    if (!transitioning.current || !controlsRef.current) return;
    const factor = 1 - Math.exp(-5.5 * Math.min(delta, 0.1));
    camera.position.lerp(desiredPos.current, factor);
    controlsRef.current.target.lerp(desiredTarget.current, factor);
    controlsRef.current.update();

    if (
      camera.position.distanceTo(desiredPos.current) < 0.04 &&
      controlsRef.current.target.distanceTo(desiredTarget.current) < 0.04
    ) {
      camera.position.copy(desiredPos.current);
      controlsRef.current.target.copy(desiredTarget.current);
      controlsRef.current.update();
      transitioning.current = false;
    }
  });

  return (
    <OrbitControls
      ref={controlsRef}
      makeDefault
      enableDamping={!reducedMotion}
      dampingFactor={0.08}
      enablePan
      minDistance={3.8}
      maxDistance={32}
      minPolarAngle={Math.PI * 0.14}
      maxPolarAngle={Math.PI * 0.44}
      onStart={() => {
        transitioning.current = false;
      }}
    />
  );
}
