# Arquitectura Objetivo de Grossie — Orquestación Multiagente y Multimodelo

> **Historia Jira:** GROS-10 — Auditar v0.1 y establecer contratos del core
> **Estado:** Diseño aprobado para evolución desde v0.1.0 hacia Slices 1–3

---

## 1. Principios Arquitectónicos

1. **Desacoplamiento total entre Core y Proveedores:** El núcleo de Grossie (`Orchestrator`, `Planner`, `MemoryStore`) opera exclusivamente contra la interfaz `ProviderAdapter` y el catálogo `ModelRegistry`. Ningún módulo del core asume que el proveedor es Codex, OpenCode o Gemini.
2. **Continuidad de Contexto sin Pérdida:** El estado del proyecto y de cada misión pertenece a Grossie, no a la sesión efímera de un CLI o SDK externo. Todo paso relevante produce un `ContextCheckpoint` portable (JSON + Markdown).
3. **Honestidad de Capacidades y Modelos (`Requested` vs `Effective`):** Los nombres como *Astra*, *Sol* o *Luna* definen **roles operativos**, no garantías de un modelo subyacente. Cada ejecución registra tanto el `requestedModel` como el `effectiveModel` reportado por el proveedor, junto con su nivel de verificación.
4. **Separación Estricta de Confianza (Provenance):** Las salidas generadas por IA (`untrusted-ai-output`) jamás se mezclan automáticamente con los hechos validados o decisiones aprobadas por el usuario (`user-approved`).
5. **Seguridad y Human-in-the-Loop por Diseño:** Toda ejecución parte de permisos mínimos (`read-only`). Operaciones de escritura, creación de worktrees, ejecución de comandos o conexiones MCP requieren permisos explícitos por agente y, cuando corresponda, un `ApprovalRequest` aprobado por el humano.
6. **Transparencia de Cuotas:** Las cuotas se modelan mediante `QuotaSnapshot` con estado (`available | low | exhausted | unknown`) y nivel de confianza (`real | estimated | unknown`). Nunca se inventan porcentajes ni se promedian cuotas heterogéneas.

---

## 2. Vista de Componentes y Flujo de Datos

```mermaid
flowchart TD
    UI["Cabina Web / Oficina 2.5D-3D"] --> API["API HTTP Local (127.0.0.1)"]
    API --> Orch["Orchestrator (Coordinación de Misiones y DAG)"]

    Orch --> Registry["ModelRegistry (Capacidades y Disponibilidad)"]
    Orch --> Mem["MemoryStore (Memoria Aprobada + Checkpoints)"]
    Orch --> Verifier["Verifier (Tests, Typecheck, Diff, Criterios)"]
    Orch --> Approvals["Gate de Aprobación Humana y Permisos"]

    Approvals --> Adapter["ProviderAdapter (Contrato Común)"]
    Adapter --> Codex["CodexAdapter (CLI / SDK)"]
    Adapter --> OpenCode["OpenCodeAdapter (SDK / Server)"]
    Adapter --> Google["GoogleAdapter (Gemini API / Handoff)"]
    Adapter --> Manual["ManualHandoffAdapter (Traspaso Supervisado)"]
```

---

## 3. Contratos Principales del Core (`src/contracts/`)

### 3.1 `ProviderAdapter` y `ModelRegistry` (`src/contracts/provider.ts`)
- **`ProviderAdapter`**:
  - `id`: Identificador único del proveedor (`"codex"`, `"opencode"`, `"google-gemini"`, `"manual"`, etc.).
  - `health()`: Distingue claramente entre herramienta instalada (`installed: boolean`), estado de autenticación (`authenticated: boolean | null`) y diagnóstico.
  - `capabilities()`: Reporta modelos detectados, soporte de streaming, modo sandbox, cancelación y aislamiento de escritura.
  - `quota()`: Devuelve un `QuotaSnapshot` con fuente verificable (`source`), marca temporal (`sampledAt`) y confianza (`real | estimated | unknown`).
  - `execute(input, signal?)`: Retorna un `AsyncIterable<ExecutionEvent>` para procesar eventos en tiempo real sin bloquear el hilo principal.
  - `cancel(runId, reason?)`: Termina de forma limpia el árbol de procesos o la petición activa asociada al `runId`.
- **`ModelRegistry`**:
  - Mantiene el catálogo de `ModelDescriptor` por proveedor, sus capacidades (`reasoning`, `coding`, `review`, `fast-scout`), su estado de disponibilidad real y el coste/cuota relativo para el Router Senior.

### 3.2 `Agent`, `Task` y `Orchestrator` (`src/contracts/orchestration.ts`)
- **`Agent`**:
  - Define identidad (`id`, `name`), rol (`director | scout | architect | implementer | reviewer`), proveedor preferido (`providerId`), modelo solicitado (`preferredModel`), lista explícita de permisos (`permissions: PermissionScope[]`) y políticas de aprobación (`approvalRequiredFor`).
- **`Task`**:
  - Unidad de trabajo dentro de un DAG (`dependsOn: string[]`).
  - Separa `providerId`, `requestedModel` y `effectiveModel`.
  - Registra intentos (`attempt`, `maxAttempts`), política de reintento (`RetryPolicy`), errores estructurados (`StructuredError`), estado de aprobación y vínculo al último `checkpointId` y `verificationId`.
- **`Orchestrator`**:
  - Planifica misiones en grafos acíclicos (DAG), evalúa qué tareas están listas para ejecutarse, valida permisos y aprobaciones antes de invocar un `ProviderAdapter`, gestiona timeouts/cancelaciones y coordina el fallback hacia otro proveedor autorizado cuando una cuota se agota.

### 3.3 `ExecutionEvent` (`src/contracts/provider.ts`)
- Flujo tipado de eventos inmutables emitidos durante una ejecución:
  - `run.started`, `run.progress`, `run.output.delta`, `run.tool.called`, `run.approval.requested`, `run.completed`, `run.failed`, `run.cancelled`.
- Cada evento incluye `id`, `runId`, `taskId`, `missionId`, `providerId`, `effectiveModel`, `timestamp` y payload tipado.

### 3.4 `MemoryStore` y `ContextCheckpoint` (`src/contracts/memory.ts`)
- **`MemoryStore`**:
  - Almacena entradas de memoria (`MemoryEntry`) separadas por nivel de confianza (`ProvenanceTrust`: `"user-approved" | "verified-check" | "untrusted-ai-output"`).
  - Construye paquetes de contexto acotados por tarea sin truncar a ciegas bloques críticos.
  - Persiste y recupera instancias de `ContextCheckpoint`.
- **`ContextCheckpoint`**:
  - Instantánea portable de recuperación y handoff entre proveedores:
    - Identificadores de proyecto, misión y tarea.
    - Estado de repositorio Git (`baseSha`, `headSha`, `worktreePath`, `modifiedFiles`).
    - Decisiones aprobadas, resumen estructurado de salidas previas (marcadas con su `provenance`), tareas pendientes y último `VerificationResult`.

### 3.5 `QuotaSnapshot` y `VerificationResult`
- **`QuotaSnapshot`**:
  - Representa el estado de cuota de un proveedor (`available | low | exhausted | unknown`), porcentaje o unidades restantes (`remaining`, `limit`, `unit`), ventana de reinicio (`resetAt`), fuente (`source`) y confianza (`real | estimated | unknown`).
- **`VerificationResult`**:
  - Resultado auditable de validaciones automáticas (pruebas unitarias, typecheck, linter, inspección de diff) ejecutadas tras una tarea antes de darla por buena o promover hallazgos.

---

## 4. Estrategia de Transición Incremental (Compatibilidad con v0.1)

Para garantizar **cero regresiones** en la aplicación actual:

1. **Sprint 1 / GROS-10 (Actual):**
   - `src/domain.ts`, `src/store.ts`, `src/planner.ts`, `src/context.ts`, `src/runner.ts` y `src/server.ts` mantienen su comportamiento actual intacto.
   - Se introduce `src/contracts/` con las interfaces puras del core (`common.ts`, `provider.ts`, `memory.ts`, `orchestration.ts`), validadores (`validators.ts`) y el puente de transición (`legacy-bridge.ts`: `toContractAgent`, `toContractTask`, `buildCheckpointFromState`) probados unitariamente sin dependencias circulares.
2. **Sprint 1 / GROS-11 y GROS-12:**
   - Se añade pipeline de CI y se refactoriza `src/runner.ts` para implementar formalmente `ProviderAdapter` (`CodexAdapter`) con gestión limpia de árbol de procesos y eventos tipados.
3. **Sprint 1–2 / GROS-13, GROS-14 y GROS-15:**
   - Se implementa la persistencia y exportación de `ContextCheckpoint` (JSON + Markdown), el `OpenCodeAdapter` y el aislamiento por Git worktrees con aprobación de escritura.
