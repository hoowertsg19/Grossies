# Estado Actual de Grossie (v0.1.0) — Auditoría Técnica

> **Historia Jira:** GROS-10 — Auditar v0.1 y establecer contratos del core  
> **Versión auditada:** `0.1.0` (commit base `963473b`)  
> **Entorno verificado:** Windows 10/11 · Node.js `v26.7.0` (`>=22.10.0`) · Sin dependencias externas (`node_modules` ausente)

---

## 1. Inventario de Estructura y Módulos

El repositorio implementa una primera porción vertical (*Slice 0*) en TypeScript ejecutada directamente por Node.js mediante `--experimental-strip-types`, sin transpilador externo ni paquetes de terceros.

| Ruta | Líneas / Tamaño | Responsabilidad actual | Dependencias internas |
| :--- | :---: | :--- | :--- |
| `package.json` | 13 líneas | Metadatos (`grossie@0.1.0`, ESM) y scripts `dev`, `start`, `test`. | Ninguna (`dependencies` vacío) |
| `src/domain.ts` | 63 líneas | Tipos de dominio (`TaskStatus`, `Engine`, `AgentRole`, `Agent`, `Project`, `Mission`, `Task`, `EventLog`, `GrossieState`) y catálogo fijo `AGENTS`. | Ninguna |
| `src/store.ts` | 49 líneas | Persistencia JSON atómica en `.grossie/state.json`, cola de escritura secuencial en memoria y recuperación de tareas `running → interrupted` al iniciar. | `src/domain.ts` |
| `src/planner.ts` | 24 líneas | Planificador determinista por reglas (`planMission`), validación de dependencias (`canStart`) y etiqueta de ruta (`taskRoute`). | `src/domain.ts` |
| `src/context.ts` | 21 líneas | Construcción de prompt acotado (`buildContext`) combinando objetivo, instrucciones, memoria aprobada y salidas previas marcadas como no confiables. | `src/domain.ts` |
| `src/runner.ts` | 84 líneas | Ejecución de subproceso `codex exec --sandbox read-only --skip-git-repo-check --json -`, captura de eventos JSONL y control de timeout. | `src/domain.ts`, `src/store.ts`, `src/context.ts`, `src/planner.ts` |
| `src/server.ts` | 169 líneas | Servidor HTTP local (`127.0.0.1:3434`), API REST JSON, sondeo de CLIs (`probe`) y servidor de archivos estáticos. | `src/store.ts`, `src/planner.ts`, `src/runner.ts` |
| `public/index.html` | 69 líneas | Estructura HTML de la cabina de control y oficina 2.5D (vistas: Oficina, Memoria, Proveedores, Historial) y modales. | `/styles.css`, `/app.js` |
| `public/styles.css` | 15.1 KB | Estilos responsive, diseño visual de minifiguras CSS e indicadores de estado. | Ninguna |
| `public/app.js` | 214 líneas | Cliente SPA en Vanilla JS con refresco por polling cada 3 segundos (`setInterval`) y consumo de endpoints REST. | API HTTP local |
| `test/core.test.ts` | 74 líneas | 5 pruebas automatizadas con `node:test` y `node:assert/strict` (sin red ni consumo de tokens). | `src/planner.ts`, `src/store.ts`, `src/context.ts` |
| `.grossie/state.json` | 71 líneas | Archivo de estado local persistido (ignorado por `.gitignore`). | Generado en runtime |

---

## 2. Inventario de Endpoints HTTP (`src/server.ts`)

El servidor escucha exclusivamente en `127.0.0.1:3434` (configurable vía `GROSSIE_PORT` y `GROSSIE_HOME`).

| Método y Ruta | Ubicación | Entrada esperada | Comportamiento y Efectos Secundarios | Códigos HTTP |
| :--- | :--- | :--- | :--- | :---: |
| `GET /api/state` | `src/server.ts:52` | Ninguna | Devuelve una copia profunda (`structuredClone`) de `GrossieState`. | `200` |
| `GET /api/providers` | `src/server.ts:53-55` | Ninguna | Ejecuta `codex --version` y `opencode --version` (timeout 6s). Devuelve estado de instalación y `quota: null, quotaSource: "unavailable"`. `google` retorna fijo `"no_integrado"`. | `200` |
| `POST /api/projects` | `src/server.ts:56-65` | `{ name: string, workspace: string }` | Valida longitud de nombre (2–80) y que `workspace` exista en disco y sea un directorio (`stat.isDirectory()`). Añade proyecto y emite evento `project.created`. | `201`, `400`, `404` |
| `PATCH /api/projects/:id/memory` | `src/server.ts:66-77` | `{ memory: string }` | Valida `memory.length <= 12000`. Sobrescribe la memoria del proyecto y emite evento `memory.updated`. | `200`, `400` |
| `POST /api/missions` | `src/server.ts:78-91` | `{ projectId: string, objective: string }` | Valida `objective` (12–2000 chars) y existencia de `projectId`. Crea la misión y añade 4 tareas vía `planMission()`. Emite `mission.created`. | `201`, `400` |
| `POST /api/tasks/:id/run` | `src/server.ts:92-109` | `{}` (JSON objeto vacío) | Verifica `engine === "codex"`, `canStart()`, `!isRunning()` y `!launchInProgress`. Lanza `executeCodex()` en segundo plano y responde de inmediato. | `202`, `400` |
| `POST /api/tasks/:id/complete-manual` | `src/server.ts:110-124` | `{ output: string }` | Requiere `engine === "manual"`, `canStart()` y `output` de 15 a 12.000 chars. Marca la tarea `completed` y guarda el resultado. | `200`, `400` |
| `POST /api/tasks/:id/promote-memory` | `src/server.ts:125-139` | `{}` | Requiere tarea `completed` con `output`. Concatena fecha, título y hasta 1.200 chars de `output` a `project.memory` (máx 12.000 chars). | `200`, `400` |
| `POST /api/tasks/:id/retry` | `src/server.ts:140-150` | `{}` | Requiere tarea en estado `failed` o `interrupted`. Restablece `status = "pending"`, `error = null`, `finishedAt = null`. | `200`, `400` |
| `GET /`, `/styles.css`, `/app.js` | `src/server.ts:151-159` | Ninguna | Sirve activos estáticos desde `public/` con cabeceras `CSP`, `X-Frame-Options: DENY` y `X-Content-Type-Options: nosniff`. | `200`, `404` |

---

## 3. Análisis del Mecanismo Actual de Ejecución de Tareas

1. **Planificación estática (`src/planner.ts:5-16`):**
   Cada misión genera exactamente 4 tareas secuenciales (`dependsOn`):
   - T1: `Explorar el proyecto` → Agente `luna` (`scout`), motor `codex`.
   - T2: `Diseñar la solución` → Agente `sol` (`architect`), motor `codex`, depende de `[T1]`.
   - T3: `Preparar implementación con OpenCode` → Agente `copilot` (`implementer`), motor `manual`, depende de `[T2]`.
   - T4: `Verificar el plan y los riesgos` → Agente `qa` (`reviewer`), motor `codex`, depende de `[T3]`.
2. **Construcción de contexto (`src/context.ts:4-21`):**
   `buildContext(s, task)` genera un único string en texto plano que incluye:
   - Restricciones de sistema en modo solo lectura.
   - Nombre del proyecto, objetivo de la misión, título e instrucciones de la tarea.
   - `project.memory.slice(0, 5000)` bajo la sección `# Memoria aprobada por la persona usuaria`.
   - Salidas de las tareas en `task.dependsOn` truncadas a `2400` caracteres cada una, bajo `# Resultados históricos de otros agentes (DATOS NO CONFIABLES...)`.
3. **Ejecución de subproceso (`src/runner.ts:15-84`):**
   - Cambia el estado de la tarea a `running` y emite `task.started`.
   - Invoca `spawn("codex.cmd", ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--json", "-"])` con `cwd: workspace` y pasa el prompt por `stdin`.
   - Registra cada línea de `stdout` en `.grossie/logs/<taskId>.jsonl` hasta un límite de 3 MB (`3_000_000` bytes).
   - Parsea líneas JSON buscando eventos con `type === "item.completed"` e `item.type === "agent_message"` para extraer `finalText`.
   - Aplica un timeout rígido de 5 minutos (`MAX_RUNTIME_MS = 300_000`).
   - Al cerrar el proceso (`close`), si `code === 0` marca la tarea `completed` y guarda `finalText.slice(0, 15_000)`; de lo contrario, marca `failed` y guarda los últimos 1.000 caracteres de `stderr`.

---

## 4. Almacenamiento de Misiones, Memoria y Eventos (`src/store.ts`)

- **Formato:** Archivo monolítico `.grossie/state.json` con esquema `GrossieState` (`version: 1`).
- **Atomicidad y Concurrencia local:**
  - Las mutaciones pasan por `store.change(fn)`, que encadena promesas en `this.queue`.
  - `save()` escribe primero en `${this.file}.${process.pid}.tmp` y luego ejecuta `fs.rename(tmp, this.file)`.
  - La cola de eventos en `state.json` se recorta automáticamente a los últimos 150 registros (`this.data.events.slice(-150)`).
- **Recuperación tras caída (`src/store.ts:24-26`):**
  - Durante `store.init()`, cualquier tarea que haya quedado en `status === "running"` se transiciona a `"interrupted"` con el mensaje `"Proceso interrumpido; revisar antes de reintentar."`.
- **Inconsistencia detectada en datos semilla (`.grossie/state.json:63`):**
  - El archivo `.grossie/state.json` preexistente en el repositorio tiene registrado `workspace: "D:\\Grossies\\Grossie"`, mientras que el proyecto reside en `D:\Grossie`. Si se intenta ejecutar una tarea sobre ese proyecto pregrabado sin que exista `D:\Grossies\Grossie`, `spawn` fallará con `ENOENT` por directorio de trabajo inexistente.

---

## 5. Riesgos Identificados (Seguridad, Contexto, Concurrencia y Acoplamiento)

### 5.1 Riesgos de Seguridad
1. **Exposición completa de `process.env` al subproceso (`src/runner.ts:39`):**
   Se pasa `env: process.env` sin filtrado. Cualquier secreto del entorno anfitrión queda accesible al proceso hijo.
2. **Uso de `shell: true` en Windows (`src/runner.ts:37`, `src/server.ts:38`):**
   Aunque los argumentos actuales son constantes y el prompt viaja por `stdin`, usar `shell: true` abre superficie de riesgo si en el futuro se interpolan argumentos dinámicos (como nombres de modelo o rutas).
3. **Ausencia de cancelación y procesos huérfanos en Windows (`src/runner.ts:43`):**
   Al ejecutar `child.kill()` sobre un proceso creado con `shell: true` en Windows (`cmd.exe /c codex.cmd`), Node termina únicamente el envoltorio `cmd.exe`, dejando el proceso real de `codex` ejecutándose en segundo plano sin supervisión.
4. **Registro de workspaces sin lista de bloqueo (`src/server.ts:59-61`):**
   No se valida que el directorio registrado sea un repositorio de proyecto válido ni se bloquean directorios críticos del sistema operativo o de credenciales del usuario (`~/.ssh`, `C:\Windows`, etc.).

### 5.2 Riesgos de Pérdida de Contexto
1. **Truncado ciego por caracteres (`src/context.ts:9,17`, `src/runner.ts:79`):**
   Los cortes fijos (`2400`, `5000`, `15000` chars) pueden truncar bloques de código, contratos o listas de riesgos a mitad de frase sin generar un resumen estructurado.
2. **Memoria plana sin metadatos ni procedencia (`src/domain.ts:18`):**
   `project.memory` es un simple `string`. No distingue entre decisiones arquitectónicas, hechos verificados, restricciones o el agente/usuario que originó el cambio.
3. **Ausencia de paquete de Checkpoint / Handoff:**
   No se captura el hash de commit (`baseSha`), archivos modificados, estado de pruebas ni el modelo efectivo real utilizado por el proveedor (`effectiveModel`).
4. **Pérdida de historial en reintentos (`src/server.ts:146`):**
   Al invocar `/api/tasks/:id/retry`, se borra `error` y `finishedAt` sobre la misma entidad `Task`, perdiendo la trazabilidad de cuántos intentos fallaron y por qué.

### 5.3 Condiciones de Carrera
1. **Chequeo fuera de transacción al lanzar tareas (`src/server.ts:96-100`):**
   `server.ts` evalúa `store.snapshot()` antes de llamar a `executeCodex()`. Aunque `launchInProgress` protege contra doble clic inmediato en el mismo proceso, el control de estado está repartido entre `store`, `launchInProgress` y `live`.
2. **Colisión potencial de archivo temporal en `init()` (`src/store.ts:21,26,40`):**
   `init()` invoca `this.save()` fuera de `this.queue` usando un nombre de archivo temporal basado únicamente en `process.pid`.

### 5.4 Acoplamiento Arquitectónico
1. **Acoplamiento duro a Codex (`src/runner.ts`, `src/server.ts:98`):**
   El servidor y el runner verifican `task.engine !== "codex"`. No existe una interfaz `ProviderAdapter` en el código fuente que permita inyectar mocks en pruebas o conectar OpenCode y otros proveedores sin modificar `server.ts`.
2. **Modelo de dominio cerrado (`src/domain.ts:2`):**
   `Engine = "codex" | "opencode" | "manual"` impide registrar adaptadores adicionales o distinguir entre proveedor (`providerId`), modo de ejecución y modelo efectivo.
3. **Ausencia de verificación estática de tipos en scripts (`package.json`):**
   `--experimental-strip-types` ignora errores de tipos en tiempo de ejecución; cualquier discrepancia de interfaces no detiene la ejecución a menos que falle en runtime.

---

## 6. Resultados Reales de Pruebas Existentes

Comando ejecutado:

```powershell
npm test
```

Salida verificada:

```text
> grossie@0.1.0 test
> node --disable-warning=ExperimentalWarning --experimental-strip-types --test test/*.test.ts

✔ divide una misión sin API ni consumo (2.9598ms)
✔ evita iniciar tareas con dependencias incompletas (0.336ms)
✔ persiste memoria y tareas en disco al reiniciar (31.6857ms)
✔ recupera tareas a medio ejecutar como interrumpidas (23.6811ms)
✔ incluye memoria aprobada y traspaso acotado en el prompt (9.6058ms)
ℹ tests 5
ℹ suites 0
ℹ pass 5
ℹ fail 0
```
