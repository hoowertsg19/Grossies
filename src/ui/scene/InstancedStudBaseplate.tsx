import { useEffect, useMemo, useRef } from "react";
import * as THREE from "three";

interface InstancedStudBaseplateProps {
  readonly widthStuds: number;
  readonly depthStuds: number;
  readonly pitch?: number;
  readonly color?: string;
  readonly position?: readonly [number, number, number];
  readonly receiveShadow?: boolean;
}

/**
 * Renders a genuine construction-brick baseplate with hundreds of 3D beveled studs
 * in a single GPU instanced draw call for steady 60fps performance.
 */
export function InstancedStudBaseplate({
  widthStuds,
  depthStuds,
  pitch = 0.65,
  color = "#1b273c",
  position = [0, -0.08, 0],
  receiveShadow = true
}: InstancedStudBaseplateProps) {
  const meshRef = useRef<THREE.InstancedMesh>(null);
  const count = widthStuds * depthStuds;

  const { studGeo, plateGeo, material } = useMemo(() => {
    const sGeo = new THREE.CylinderGeometry(0.125, 0.135, 0.08, 12);
    const pGeo = new THREE.BoxGeometry(widthStuds * pitch, 0.16, depthStuds * pitch);
    const mat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(color),
      roughness: 0.24,
      metalness: 0.02,
      clearcoat: 0.35,
      clearcoatRoughness: 0.12,
      ior: 1.49
    });
    return { studGeo: sGeo, plateGeo: pGeo, material: mat };
  }, [widthStuds, depthStuds, pitch, color]);

  useEffect(() => {
    const inst = meshRef.current;
    if (!inst) return;
    const dummy = new THREE.Object3D();
    const startX = -((widthStuds - 1) * pitch) * 0.5;
    const startZ = -((depthStuds - 1) * pitch) * 0.5;
    let idx = 0;
    for (let ix = 0; ix < widthStuds; ix++) {
      for (let iz = 0; iz < depthStuds; iz++) {
        dummy.position.set(startX + ix * pitch, 0.11, startZ + iz * pitch);
        dummy.updateMatrix();
        inst.setMatrixAt(idx, dummy.matrix);
        idx += 1;
      }
    }
    inst.instanceMatrix.needsUpdate = true;
  }, [widthStuds, depthStuds, pitch]);

  useEffect(() => {
    return () => {
      studGeo.dispose();
      plateGeo.dispose();
      material.dispose();
    };
  }, [studGeo, plateGeo, material]);

  return (
    <group position={position}>
      <mesh geometry={plateGeo} material={material} receiveShadow={receiveShadow} />
      <instancedMesh
        ref={meshRef}
        args={[studGeo, material, count]}
        receiveShadow={receiveShadow}
      />
    </group>
  );
}
