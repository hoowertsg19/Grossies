# Pipeline 3D Procedural de Blender — Grossie HQ

Este directorio contiene las fuentes reproducibles en Blender 5.3, los scripts Python de modelado/rigging/animación, las texturas base y los manifiestos para generar todos los activos `.glb` de Grossie HQ sin dependencias ni modelos protegidos externos.

## Estructura de carpetas

- `blender/scripts/common_bricks.py`: utilidades bmesh para piezas ABS con bordes biselados (`bevel`), studs tridimensionales, materiales PBR (`BSDF_PRINCIPLED`), asignación de huesos y exportación `.glb`. Consulta nodos por `node.type == 'BSDF_PRINCIPLED'` para ser independiente del idioma de la interfaz de Blender.
- `blender/scripts/generate_textures.py`: generador de texturas procedurales (expresiones faciales `face_neutral.png`, `face_focused.png`, `face_alert.png`, `face_celebrating.png`, `face_error.png` y `keyboard_tile.png`).
- `blender/scripts/generate_character_base.py`: genera `blender/sources/character_base.blend` y `public/assets/models/character_base.glb` con la figura articulada original, 7 accesorios (`Accessory_Crown`, `Accessory_VisorHat`, `Accessory_Goggles`, `Accessory_TechCap`, `Accessory_Headset`, `Accessory_QAHelmet`, `Accessory_ToolPad`), armature `CharacterRig` y 11 clips de animación en NLA.
- `blender/scripts/generate_workstation.py`: genera `blender/sources/workstation_modular.blend` y `public/assets/models/workstation_modular.glb` (escritorio modular por piezas, monitores dobles, silla articulada con ruedas y beacon de estado).
- `blender/scripts/generate_hq_environment.py`: genera `blender/sources/grossie_hq_env.blend` y `public/assets/models/grossie_hq_env.glb` con las 7 zonas modulares de Grossie HQ, mamparas translúcidas, bóveda de memoria, mesa hexagonal de reuniones (`Meeting_Table_Geo` + `Meeting_Chair_1..6`) y bahías dinámicas `Provider_Beacon_codex|opencode|claude|gemini`.
- `blender/scripts/build_all_assets.py`: orquestador único invocado en modo headless (`blender -b -P`) que regenera texturas, `.blend` y `.glb`.
- `blender/sources/`: archivos fuente reproducibles (`character_base.blend`, `workstation_modular.blend`, `grossie_hq_env.blend`).

## Esqueleto y clips de animación (`character_base.glb`)

`CharacterRig` expone **12 huesos (`skinJoints: [12]`)**:

- Jerarquía principal: `root` -> `hips` -> `torso` -> `head`
- Extremidades superiores: `arm_L` -> `hand_L`, `arm_R` -> `hand_R`
- Extremidades inferiores: `leg_L`, `leg_R` (hijos de `hips`)
- Anclajes modulares: `accessory_head` (hijo de `head`), `accessory_hand_R` (hijo de `hand_R`)

Los **11 clips** exportados corresponden 1:1 con `ANIMATION_CLIP_MAP` en `src/contracts/ui-contracts.ts`:

- `Idle` (`idle`)
- `Walk` (`walking`)
- `Typing` (`typing`)
- `AwaitingApproval` (`awaiting-approval`)
- `Thinking` (`thinking`)
- `Reviewing` (`reviewing`)
- `Handoff` (`handoff`)
- `Sitting` (`sitting`)
- `Celebrating` (`celebrating`)
- `Error` (`error`)
- `Cancelled` (`cancelled`)

## Comandos de regeneración y validación

Con Blender 5.3 instalado (por defecto busca `BLENDER_BIN`, `D:\Blender 5.3\blender.exe`, `C:\Program Files\Blender Foundation\Blender 5.3\blender.exe` o `blender` en `PATH`):

```bash
npm run build:3d
npm run validate:glb
```

`npm run build:3d` ejecuta `blender -b -P blender/scripts/build_all_assets.py` y actualiza `public/assets/manifest.json` con SHA-256, bytes, mallas, materiales, articulaciones, clips y conteo de triángulos de cada modelo.

## Métricas actuales validadas (`public/assets/manifest.json`)

| Modelo | Ruta | Tamaño | Mallas | Triángulos | Animaciones |
| --- | --- | --- | --- | --- | --- |
| `character_base.glb` | `public/assets/models/character_base.glb` | 534,856 B (522.3 KB) | 18 | 14,830 | 11 |
| `grossie_hq_env.glb` | `public/assets/models/grossie_hq_env.glb` | 375,916 B (367.1 KB) | 32 | 19,780 | 0 |
| `workstation_modular.glb` | `public/assets/models/workstation_modular.glb` | 150,044 B (146.5 KB) | 38 | 7,844 | 0 |
