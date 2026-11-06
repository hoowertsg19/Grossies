# Roadmap por slices verificables

## Slice 0 (este ZIP)
- [x] Proyecto independiente Grossie
- [x] Router por reglas sin consumo
- [x] Memoria por proyecto y eventos persistidos
- [x] Ejecución Codex solo lectura por acción explícita
- [x] Oficina visual de minifiguras (no 3D)
- [x] Traspaso manual hacia otras herramientas
- [x] Cinco pruebas del núcleo
- [ ] Verificar Codex real en el Windows del usuario (requiere su CLI/login)

## Slice 1: continuidad entre dos motores
- [ ] Codex SDK con eventos, modelo efectivo, abortar y resume
- [ ] OpenCode SDK con modelo exacto, permisos, eventos y sesiones
- [ ] Git worktree por misión/tarea y snapshot antes/después
- [ ] Continuación comprobada de Codex → OpenCode con tests
- [ ] Capturar uso, sin confundir tokens con cuota restante

## Slice 2: memoria confiable
- [ ] PostgreSQL + Prisma + migraciones
- [ ] Historial inmutable, memoria aprobada, búsqueda por proyecto
- [ ] Handoff con resumen estructurado de estado, SHA Git y pruebas
- [ ] Exportar/importar proyectos y respaldo automático cifrado
- [ ] Detección de contexto desactualizado y conflictos

## Slice 3: router Senior
- [ ] Modelo-capability registry basado en disponibilidad real
- [ ] Presupuesto de cuotas por proveedor, tarea y ventana
- [ ] Verificación automática y escalamiento por error de calidad
- [ ] Circuit breaker al alcanzar límites, no evasión
- [ ] Concurrencia controlada, cola, cancelación y auditoría

## Slice 4: interfaz premium
- [ ] Next.js + React Three Fiber / Drei
- [ ] Escena isométrica LEGO-like con personajes y estados reales
- [ ] Timeline por agente, flujo de tareas, logs, prompts y diffs
- [ ] Vista responsive y accesible; opción 2D para equipos limitados
- [ ] Dashboard de cuotas con fuentes, confiabilidad y reseteos

## Slice 5: ecosistema
- [ ] Conectores MCP con allowlists y consentimientos
- [ ] Skills reutilizables y versionadas
- [ ] Segundo proveedor/API autorizado, e integraciones de terceros cuando estén permitidas
- [ ] Monitor de métricas y rendimiento por tarea, rollback y evaluaciones
