import * as THREE from "three";
import type { CharacterFaceExpression, LegoMonitorDisplayState } from "../../contracts/ui-contracts.ts";

const faceTextureCache = new Map<CharacterFaceExpression, THREE.Texture>();
const textureLoader = new THREE.TextureLoader();

export function getFaceExpressionTexture(expression: CharacterFaceExpression): THREE.Texture {
  const cached = faceTextureCache.get(expression);
  if (cached) return cached;
  const tex = textureLoader.load(`/assets/textures/face_${expression}.png`);
  tex.flipY = false;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  faceTextureCache.set(expression, tex);
  return tex;
}

const monitorColors: Readonly<Record<LegoMonitorDisplayState, { bg: string; accent: string; header: string }>> = {
  "screen-off": { bg: "#09111d", accent: "#2b3b55", header: "STANDBY" },
  "terminal-streaming": { bg: "#081b2d", accent: "#38bdf8", header: "RUNNING" },
  "warning-yellow": { bg: "#271b07", accent: "#f59e0b", header: "APPROVAL" },
  "error-red": { bg: "#2b0d17", accent: "#f43f5e", header: "ALERT" },
  "success-green": { bg: "#09251c", accent: "#34d399", header: "VERIFIED" }
};

export function drawMonitorScreenCanvas(
  canvas: HTMLCanvasElement,
  monitorState: LegoMonitorDisplayState,
  agentName: string,
  taskTitle: string
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  const palette = monitorColors[monitorState];

  ctx.fillStyle = palette.bg;
  ctx.fillRect(0, 0, w, h);

  // Top bar
  ctx.fillStyle = palette.accent;
  ctx.fillRect(0, 0, w, 26);

  ctx.fillStyle = "#08101c";
  ctx.font = "bold 13px ui-monospace, monospace";
  ctx.fillText(`${agentName.toUpperCase()} · ${palette.header}`, 10, 18);

  if (monitorState === "screen-off") {
    ctx.strokeStyle = "#1e293b";
    ctx.lineWidth = 2;
    ctx.strokeRect(18, 44, w - 36, h - 62);
    ctx.fillStyle = "#475569";
    ctx.font = "12px ui-monospace, monospace";
    ctx.fillText("IDLE · NO ACTIVE RUN", 30, 88);
    return;
  }

  ctx.fillStyle = "#e2e8f0";
  ctx.font = "bold 12px ui-monospace, monospace";
  ctx.fillText(taskTitle.slice(0, 26) || "GROSSIE HQ TASK", 10, 48);

  const lineColors = [palette.accent, "#94a3b8", "#cbd5e1", palette.accent, "#64748b"];
  for (let i = 0; i < 5; i++) {
    const y = 64 + i * 16;
    const barW = 70 + ((i * 53 + agentName.length * 19) % 140);
    ctx.fillStyle = lineColors[i];
    ctx.fillRect(10, y, Math.min(w - 24, barW), 7);
  }
}

export function createMonitorCanvasTexture(
  monitorState: LegoMonitorDisplayState,
  agentName: string,
  taskTitle: string
): { canvas: HTMLCanvasElement; texture: THREE.CanvasTexture } {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 160;
  drawMonitorScreenCanvas(canvas, monitorState, agentName, taskTitle);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return { canvas, texture };
}

/**
 * Generates a self-contained procedural studio reflection cube map via PMREMGenerator
 * so ABS clearcoat plastic renders crisp highlights with zero external CDN requests.
 */
export function createLocalStudioEnvironment(gl: THREE.WebGLRenderer): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(gl);
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color("#101a2c");

  const panelGeo = new THREE.PlaneGeometry(10, 10);
  const softTop = new THREE.MeshBasicMaterial({ color: new THREE.Color(2.2, 2.35, 2.6) });
  const warmLeft = new THREE.MeshBasicMaterial({ color: new THREE.Color(1.9, 1.5, 1.1) });
  const coolRight = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.9, 1.5, 2.2) });
  const floorBounce = new THREE.MeshBasicMaterial({ color: new THREE.Color(0.28, 0.35, 0.5) });

  const topPanel = new THREE.Mesh(panelGeo, softTop);
  topPanel.position.set(0, 8, 0);
  topPanel.rotation.x = Math.PI * 0.5;
  envScene.add(topPanel);

  const leftPanel = new THREE.Mesh(panelGeo, warmLeft);
  leftPanel.position.set(-9, 3, 2);
  leftPanel.rotation.y = Math.PI * 0.5;
  envScene.add(leftPanel);

  const rightPanel = new THREE.Mesh(panelGeo, coolRight);
  rightPanel.position.set(9, 3, -2);
  rightPanel.rotation.y = -Math.PI * 0.5;
  envScene.add(rightPanel);

  const bottomPanel = new THREE.Mesh(panelGeo, floorBounce);
  bottomPanel.position.set(0, -6, 0);
  bottomPanel.rotation.x = -Math.PI * 0.5;
  envScene.add(bottomPanel);

  const rt = pmrem.fromScene(envScene, 0.04);
  panelGeo.dispose();
  softTop.dispose();
  warmLeft.dispose();
  coolRight.dispose();
  floorBounce.dispose();
  pmrem.dispose();
  return rt.texture;
}
