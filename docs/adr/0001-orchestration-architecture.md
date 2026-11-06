# ADR 0001: Arquitectura de Orquestación Multiagente Desacoplada por Contratos

- **Estado:** Aceptado
- **Fecha:** 2026-11-06
- **Historia Jira:** GROS-10 — Auditar v0.1 y establecer contratos del core
- **Autores:** Equipo de Arquitectura Grossie

---

## 1. Contexto y Problema

Grossie v0.1 demostró una primera porción vertical funcional: interfaz local, creación de misiones mediante reglas deterministas sin gasto de tokens, persistencia atómica en JSON (`.grossie/state.json`), memoria editable por proyecto y ejecución en modo solo lectura invocando directamente `codex.cmd`.

Sin embargo, la auditoría técnica de la versión 0.1 (`docs/architecture/current-state.md`) evidenció limitaciones estructurales que impiden escalar hacia el objetivo del producto (orquestar misiones complejas entre Codex, OpenCode/Copilot, Google Gemini y traspasos supervisados sin perder contexto):

1. **Acoplamiento directo al proveedor:** `src/server.ts` y `src/runner.ts` dependen directamente del binario `codex` y de un tipo literal cerrado `Engine = "codex" | "opencode" | "manual"`.
2. **Falta de trazabilidad del modelo real:** Los agentes representan roles (*Astra*, *Sol*, *Luna*), pero el sistema no distingue entre el modelo solicitado (`requestedModel`) y el modelo efectivamente ejecutado por la herramienta (`effectiveModel`).
3. **Ausencia de contrato de continuidad (`ContextCheckpoint`):** El traspaso entre tareas trunca salidas de texto plano (`.slice(0, 2400)`) sin conservar metadatos estructurados de repositorio (`baseSha`, archivos cambiados), pruebas ejecutadas ni separación formal entre memoria aprobada y salidas no verificadas de IA.
4. **Seguridad y control de procesos incompletos:** No existen contratos para permisos granulares por agente, solicitudes de aprobación humana antes de escrituras, errores estructurados con semántica de reintento, ni cancelación limpia por `runId`.

Necesitamos establecer los contratos fundamentales en TypeScript que separen el núcleo de orquestación (`Orchestrator`, `MemoryStore`, `ModelRegistry`) de los adaptadores de ejecución (`ProviderAdapter`), manteniendo intacta la operatividad y ligereza de la v0.1 (Node.js nativo con `--experimental-strip-types`).

---

## 2. Opciones Consideradas

### Opción A: Adoptar un framework externo pesado de agentes (LangChain / CrewAI / AutoGen)
- **Ventajas:** Abstracciones preconstruidas para llamadas a APIs de LLMs.
- **Inconvenientes:**
  - Asumen acceso directo por API HTTP con claves de pago por token, mientras que Grossie coordina tanto APIs como herramientas CLI/SDK locales autenticadas por el usuario (`codex`, `opencode`) y traspasos supervisados (`manual`).
  - Introducen decenas de dependencias pesadas en `node_modules`, rompiendo la ejecución "Zero-Config" de v0.1.
  - Dificultan el control estricto sobre worktrees de Git, aprobaciones locales y auditoría de cuotas reales vs desconocidas.

### Opción B: Extender `src/runner.ts` con bloques condicionales (`if/else` por motor)
- **Ventajas:** Rapidez inmediata a muy corto plazo.
- **Inconvenientes:**
  - Multiplica el acoplamiento en `server.ts` y `runner.ts`.
  - Impide probar el orquestador con adaptadores simulados (mocks deterministas en CI sin gastar cuota).
  - No resuelve la estructura de checkpoints, errores ni cuotas verificables.

### Opción C (Elegida): Arquitectura Hexagonal Ligera basada en Contratos Nativos TypeScript (`src/contracts/`)
- **Ventajas:**
  - Define puertos e interfaces explícitas (`ProviderAdapter`, `ModelRegistry`, `Orchestrator`, `MemoryStore`, `ContextCheckpoint`, `QuotaSnapshot`, `VerificationResult`, `ExecutionEvent`, `Agent`, `Task`).
  - Cero dependencias externas en tiempo de ejecución: 100% compatible con `node --experimental-strip-types`.
  - Permite que cada proveedor (Codex CLI/SDK, OpenCode, Google Gemini, Manual) implemente `ProviderAdapter` de forma aislada y testeable.
  - Garantiza retrocompatibilidad total con `src/domain.ts` y las 5 pruebas existentes de v0.1 mediante adaptadores de conversión puros.

---

## 3. Decisión

Adoptamos la **Opción C**: establecer una capa de contratos modulares en `src/contracts/` que rija toda evolución a partir del Sprint 1, bajo las siguientes reglas de diseño obligatorias:

1. **Separación modular sin dependencias circulares:**
   - **Tipos transversales (`src/contracts/common.ts`):** `TaskStatus` (definición canónica única), `PermissionScope`, `ApprovalRequest`, `StructuredError`, `RetryPolicy`, `Provenance`.
   - **Proveedores y Modelos (`src/contracts/provider.ts`):** `ProviderAdapter`, `ModelRegistry`, `ModelDescriptor`, `ExecutionEvent`, `QuotaSnapshot`.
   - **Memoria y Continuidad (`src/contracts/memory.ts`):** `MemoryStore`, `MemoryEntry`, `ContextCheckpoint`, `CheckpointTaskSummary`.
   - **Orquestación (`src/contracts/orchestration.ts`):** `Agent`, `Task`, `VerificationResult`, `Orchestrator`.
   - **Validadores y Puente Legacy (`src/contracts/validators.ts` y `src/contracts/legacy-bridge.ts`):** Reglas puras de permisos/reintentos separadas de los adaptadores de compatibilidad con `src/domain.ts` (v0.1).

2. **Streaming y Cancelación de Primera Clase:**
   - `ProviderAdapter.execute()` devuelve `AsyncIterable<ExecutionEvent>` y acepta señales de cancelación/timeout, además del método explícito `cancel(runId, reason?)`.

3. **Distinción obligatoria entre Modelo Solicitado y Modelo Efectivo:**
   - Ningún adaptador puede fingir que ejecutó un modelo específico si el CLI subyacente usa un modelo por defecto no verificable. Se registra `requestedModel: string | null`, `effectiveModel: string | null` y `modelVerified: boolean`.

4. **Provenance y Aislamiento de Instrucciones (Anti-Prompt Injection):**
   - Todo dato en memoria y en checkpoints lleva un `Provenance` con `trust: "user-approved" | "verified-check" | "untrusted-ai-output"`.
   - Las salidas con `untrusted-ai-output` nunca pueden elevar permisos ni modificar la memoria permanente del proyecto sin una acción explícita de promoción (`promoteToApprovedMemory`) o validación.

5. **Compatibilidad con Node `--experimental-strip-types`:**
   - Se prohíbe el uso de construcciones TypeScript que requieran emisión de código en transpilación (`enum`, `namespace`, parameter properties). Se emplean exclusivamente `interface`, `type`, uniones literales y funciones puras de validación/construcción.

---

## 4. Consecuencias

### Positivas
- **Evolución sin regresiones:** La aplicación v0.1 continúa funcionando exactamente igual mientras que las historias `GROS-11`, `GROS-12` y `GROS-13` tienen contratos formales listos para implementar.
- **Testabilidad sin consumo de cuota:** Los tests pueden inyectar implementaciones deterministas de `ProviderAdapter` y `MemoryStore` en memoria sin invocar CLIs reales ni gastar tokens.
- **Seguridad trazable:** Permisos, aprobaciones humanas y errores estructurados quedan tipados desde la raíz del dominio.

### Negativas / Trade-offs
- Durante la transición entre Slice 0 y Slice 1 convivirán los tipos simplificados de `src/domain.ts` (usados por la UI actual) y los contratos enriquecidos de `src/contracts/`, conectados mediante funciones traductoras (`toContractAgent`, `toContractTask`) hasta que se complete la migración del runner y del store en `GROS-12` y `GROS-13`.
