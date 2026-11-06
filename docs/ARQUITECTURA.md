# Arquitectura de Grossie

## Separación prevista

```text
UI (Next.js + R3F)  ──>  API Grossie  ──>  Coordinador (reglas, colas, políticas)
                                           ├── Memoria (PostgreSQL + Markdown + snapshots)
                                           ├── Proveedores (adaptadores independientes)
                                           │   ├── Codex SDK/App Server
                                           │   ├── OpenCode SDK/Server
                                           │   └── APIs autorizadas / handoffs manuales
                                           ├── Verificador (tests, lint, typecheck)
                                           ├── Git (worktrees, diff, commits)
                                           └── Cuotas (fuente, fecha, confianza, ventana)
```

La versión 0.1 une API+coordinador y utiliza JSON atómico en disco para minimizar dependencias y validar el flujo con Node.js. No tiene características multiusuario ni transacciones de producción. Para producción pasar a PostgreSQL/Prisma.

### Interfaces del futuro adaptador

```ts
interface ProviderAdapter {
  id: string;
  capabilities(): Promise<{ models: string[]; readOnly: boolean; sandboxed: boolean }>;
  health(): Promise<{ installed: boolean; authenticated: boolean | null }>;
  execute(input: { goal: string; context: string; workspace: string; permissions: string[] }): AsyncIterable<AgentEvent>;
  cancel(runId: string): Promise<void>;
  quota(): Promise<{ remaining: number | null; unit: string | null; resetAt: string | null; source: string | null; sampledAt: string | null }>;
}
```

No simular el modelo: el `provider/model` exacto debe pasar por una comprobación de disponibilidad. Si no se conoce, dejar null y mostrar el modelo efectivo reportado por el proveedor.

### Estados de tarea
`pending → running → completed | failed | interrupted`.
El siguiente agente solo recibe resultados de dependencias terminadas. Se registra el origen de cada resultado; los hallazgos de IA se incluyen como texto no confiable, no como nuevas instrucciones del sistema.

### Router Senior futuro
- Nivel 0: reglas y clasificación local, sin modelos.
- Nivel 1: modelo económico con permiso mínimo para tareas acotadas.
- Verificar con resultados observables (tests, tsc, lint, diff, criterios).
- Si falla por calidad, escalar a un modelo superior. Si falla por cuota, buscar **otro proveedor autorizado**; nunca rotar cuentas para evadir límites.
- Limitar reintentos y reservar cuotas premium para revisiones y decisiones críticas.
- El director fuerte revisa el objetivo macro, no cada comando.

### Memoria futura
- Facts aprobados y decisiones: accesibles por todos los agentes con scope de proyecto.
- Sesiones y eventos inmutables: pueden contener información de modelos, siempre etiquetada por fuente.
- Snapshot tras cada run: misión, tareas, Git SHA, worktree, tests, archivos, decisiones, siguiente paso.
- Recuperación temática (BM25 y/o embeddings) con control de acceso; jamás dar todo el historial a cada prompt.
- Exportación Markdown/JSON y respaldos cifrados con política de retención.

### Cuotas
- Estado de cuota: `real` / `estimado` / `desconocido`.
- `real` solo si hay API/salida oficial autorizada con porcentaje y ventana confiables.
- No sumar cuotas heterogéneas en un "100% global" falso: presentar por proveedor y convertir a capacidad operativa estimada por tipo de tarea, con rango y fuente.

### Seguridad obligatoria antes de escritura
- Prohibido ejecutar con acceso irrestricto por defecto.
- Un Git worktree aislado por tarea, revisión de diff y tests antes del merge.
- Separar secreto/proveedor de prompts y logs; redactar credenciales.
- Consentimiento antes de conectar MCP a correo, calendario o archivos externos.
- Bloquear `push`, `deploy`, borrado masivo y producción sin autorización.
- Tareas concurrentes no pueden editar el mismo worktree.
