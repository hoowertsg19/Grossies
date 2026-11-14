# Arquitectura 3D de Grossie HQ

## Visión general y desacoplamiento

Grossie HQ mantiene una separación estricta entre la lógica de negocio del orquestador, los contratos de presentación, el puente reactivo del navegador y el motor WebGL (Three.js + React Three Fiber + Drei):

1. **Reglas de negocio y persistencia (`src/`)**:
   - `Store` (`src/store.ts`), `planMission` (`src/planner.ts`), `executeTask`/`cancelTask` (`src/runner.ts`), `SeniorRouter` (`src/router/senior-router.ts`), `ProviderRegistry` (`src/providers/provider-registry.ts`) y `src/server.ts` conservan la autoridad exclusiva sobre misiones, tareas, aprobaciones, ejecución, reintentos y cancelación.
2. **Contratos puros de UI (`src/contracts/ui-contracts.ts`)**:
   - Cero dependencias de React o Three.js.
   - Define `ALL_LEGO_ANIMATION_STATES` (11 estados), `ANIMATION_CLIP_MAP`, `HQ_ZONES` (7 zonas), `CHARACTER_CONFIGS` (6 personajes), `resolveCharacterConfig`, `deriveLegoAnimationState`, `deriveMonitorDisplayState`, `deriveFaceExpression`, `selectPrimaryTaskForAgent` y `deriveStationStatesFromSnapshot`.
   - Mantiene compatibilidad hacia atrás con el backend asignando el alias `"copilot"` -> `"terra"` (`Terra — Implementador`, mientras el ID del 4.º agente en backend conserva `"copilot"` / `"Terra"`).
3. **Puente de estado (`src/ui/bridge/grossie-store-bridge.ts`)**:
   - `GrossieStoreBridge` (`grossieStore`) consume `/api/state`, `/api/providers`, `/api/missions/:id/checkpoint` y `/api/missions/:id/verification`.
   - El sondeo pasivo (`startPassivePolling`, cada 1000 ms) es estrictamente de **solo lectura**, compara el JSON serializado (`lastStateJson`) antes de emitir actualizaciones para no reconstruir el DOM innecesariamente, y nunca dispara ejecuciones ni consumo de cuotas de IA.
4. **Motor 3D (`src/ui/scene/`)**:
   - Nunca inicia ejecuciones de modelos ni llamadas a proveedores durante `useFrame`, renders o animaciones.
   - `GrossieHqCanvas.tsx`: monta `<Canvas id="grossie3dCanvas">`, luces PBR con sombras configurables (`StudioEnvironmentRig` con `createLocalStudioEnvironment`), piso modular instanciado (`InstancedStudBaseplate`), entorno `HqEnvironment3D`, las 6 estaciones (`Workstation3D`), los 6 personajes (`AgentCharacter3D`) y `SceneTelemetryExporter`.

## Las 7 zonas y los 6 agentes configurables

| Zona (`HQ_ZONES`) | Subtítulo | Agente asignado (`CHARACTER_CONFIGS`) | Accesorio distintivo |
| --- | --- | --- | --- |
| `command-center` | Dirección de misiones y Router Senior | `astra` — Astra (Director) | `crown` (`Accessory_Crown`) |
| `development-lab` | Implementación aislada en worktrees | `terra` (alias `copilot`, `implementer`) — Terra (Implementador) | `tech-cap` (`Accessory_TechCap`) |
| `architecture-studio` | Contratos, diseño y planos de módulos | `sol` — Sol (Arquitecto) | `visor-hat` (`Accessory_VisorHat`) |
| `qa-security` | Verificación formal, permisos y auditoría | `qa` (alias `verifier`) — Verifier (Revisor QA) | `qa-helmet` (`Accessory_QAHelmet`) |
| `memory-archive` | Exploración, contexto aprobado y checkpoints | `luna` — Luna (Exploradora) | `goggles` (`Accessory_Goggles`) |
| `provider-hub` | Estado real de Codex, OpenCode y canal manual | Bahías dinámicas `Provider_Beacon_*` | Balizas conectadas a `/api/providers` |
| `meeting-table` | Handoff entre proveedores y coordinación | `argon` — Argon (Asistente) | `headset` (`Accessory_Headset`) |

Ningún agente está atado de forma fija a un proveedor o LLM concreto: el `SeniorRouter` asigna proveedores y modelos dinámicamente por tarea.

## Sistema de animaciones, interacción y estados

- **Clonación segura de esqueletos**: `AgentCharacter3D.tsx` clona `character_base.glb` con `SkeletonUtils.clone`, aplica materiales clonados por personaje (`torsoHex`, `legsHex`, `accentHex`), activa únicamente el accesorio del rol, intercambia texturas faciales (`getFaceExpressionTexture`) y mezcla los **11 clips** mediante `THREE.AnimationMixer` con `crossFadeTo` suave (`fadeDuration` reducido cuando `reducedMotion` está activo).
- **Raycasting determinista**: cada personaje incluye un cilindro envolvente invisible acoplado a `charPivotRef` para garantizar selección por clic sobre mallas `SkinnedMesh` desde la vista panorámica y centrar suavemente `CameraRig` (`OrbitControls` con distancia mínima/máxima acotada).
- **Monitores y balizas en tiempo real**: `Workstation3D.tsx` actualiza texturas dinámicas (`CanvasTexture` vía `drawMonitorScreenCanvas`) y el orbe emisor (`Status_Beacon_Orb`) según `monitorState` (`screen-off`, `terminal-streaming`, `warning-yellow`, `error-red`, `success-green`).
- **Previsualización local sin cuota**: el selector `#agentAnimPreviewSelect` en `#selectedAgent` permite probar cualquiera de los 11 clips directamente en `GrossieHqCanvas` (propagado mediante `effectiveAgents` tanto al personaje 3D como a `window.__GROSSIE_3D__`) sin mutar tareas ni invocar proveedores.

## Rendimiento, accesibilidad y respaldo 2D

- **Instancing y reutilización**: los studs del piso base (`InstancedStudBaseplate`) usan `InstancedMesh` sobre una sola geometría y un material ABS compartido; las texturas y materiales locales se limpian al desmontar (`dispose()`).
- **Presets gráficos y movimiento reducido**: `low` (`dpr [1, 1]`, sin antialias ni sombras), `medium` (`dpr [1, 1.5]`, `shadowSize = 1024`), `high` (`dpr [1, 2]`, `shadowSize = 2048`), más `#toggleReducedMotionBtn` y soporte inicial automático para `(prefers-reduced-motion: reduce)`.
- **Pérdida de contexto WebGL y fallback 2D**: `webglcontextlost` y `WebGLErrorBoundary` cambian automáticamente `viewMode` a `"2d"`, muestran `#webglFallbackBanner` con la razón del fallo sobre la vista `#agentGrid` (con botones HTML accesibles `.agent-seat` y selector `.inspector-chip` navegables por teclado), y permiten regresar a WebGL con `#toggleViewModeBtn`.

## Frontera de seguridad

- **CSP compatible con Three.js sin `unsafe-eval`**: `src/server.ts` sirve `script-src 'self' 'wasm-unsafe-eval'` sin habilitar `unsafe-eval`.
- **Protección de activos estáticos (`src/static-assets.ts`)**: `readPublicAsset` rechaza secuencias de path traversal (`/assets/%2e%2e/package.json` responde HTTP `404`).
- **Cero secretos en DOM y cero consumo de cuota**: validado en `test/playwright-3d-hq.test.ts` mediante inspección del DOM y contadores `executeCalls === 0` durante carga inicial y previsualización de clips.

## Evidencias visuales y suites de verificación

Evidencias capturadas con Chromium/Edge Headless + SwiftShader WebGL en `docs/evidence/`:

- `docs/evidence/milestone1-playable-base.png`: primera entrega jugable (base modular y estación inicial).
- `docs/evidence/hq-overview-3d.png`: panorama isométrico completo con las 7 zonas, 6 personajes, mesa de reuniones y Provider Hub.
- `docs/evidence/hq-agent-selected-inspector.png`: selección por raycasting sobre Sol en Architecture Studio sincronizada con `#selectedAgent`.
- `docs/evidence/hq-working-and-celebrating.png`: Sol ejecutando (`typing` + monitor `terminal-streaming`) y Luna completada (`celebrating`) con estado sincronizado tras recarga (`domcontentloaded`).
- `docs/evidence/hq-2d-fallback.png`: pérdida de contexto WebGL activando `#webglFallbackBanner` y `#agentGrid` accesible.

Suites dedicadas de validación 3D:

- `test/glb-assets.test.ts` (integridad binaria, `public/assets/manifest.json`, 12 huesos, 7 accesorios, estaciones y 7 zonas).
- `test/ui-3d-contracts.test.ts` (11 estados, monitores, caras, alias `copilot -> terra` y derivación de snapshot).
- `test/playwright-3d-hq.test.ts` (escena 3D completa, raycasting, 11 clips, ciclo sintético real, reload recovery, responsive móvil, pérdida WebGL -> fallback 2D, 0 errores consola/CSP y seguridad).
