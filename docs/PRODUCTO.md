# Grossie: visión de producto

## Problema a resolver
Cuando se termina una cuota en una herramienta, la persona suele cambiar a otra y pierde tiempo reexplicando el objetivo, decisiones y estado real de los cambios. Grossie debe poseer un **registro verificable del proyecto independiente del modelo**.

## Principios
1. **Continuidad > cantidad de agentes.** Poder continuar con otra herramienta sin resumirlo todo manualmente.
2. **La memoria pertenece al usuario y al proyecto.** Nunca es propiedad de una sesión o proveedor.
3. **Los resultados de IA no son hechos validados.** Separar hallazgos propuestos de memoria aprobada.
4. **Escalar solo cuando falla la verificación, no por preferencia de marca.**
5. **Transparencia en cuota.** Real / estimado / desconocido, con fuente y fecha. `N/D` es preferible a inventar un porcentaje.
6. **Human-in-the-loop.** Acciones de escritura y operaciones riesgosas requieren aprobación y aislamiento.
7. **Privacidad local por defecto.** No transferir contexto fuera del proveedor que el usuario autorizó.
8. **Agentes son roles; modelos son asignaciones cambiantes.** El director no tiene por qué gastar tokens controlando cada detalle.

## Roles previstos (NO conectados todos en 0.1)
- Director: Astra (Codex, sujeto a disponibilidad real y cuota). Invocado para arquitectura/plans críticos, no cada movimiento.
- Arquitecto: Sol (Codex).
- Explorador: Luna (Codex).
- Backend: modelo elegido entre Codex y OpenCode/Copilot.
- Frontend: OpenCode/Copilot.
- QA: segundo modelo independiente, pruebas obligatorias.
- Revisor opcional: Gemini / Argon / Sonnet / Opus únicamente mediante vías autorizadas; no extraer credenciales de Antigravity.

## Historias de usuario prioritarias
- Como desarrollador, quiero registrar `D:\bolsa_trabajo_uam` y guardar su arquitectura, decisiones y pendientes una vez.
- Como desarrollador, quiero escribir "implementa flujo financiero" y recibir un plan con dependencias, responsables y criterios de aceptación.
- Como desarrollador, quiero continuar después de agotar una cuota en otra herramienta sin repetir todo.
- Como desarrollador, quiero ver si hay cuota REAL disponible, de qué fuente procede y cuándo se verificó.
- Como desarrollador, quiero aprobar cada ejecución con permisos de escritura y mantener un historial de qué archivos cambió qué agente.
- Como desarrollador, quiero una oficina de personajes de bloques que refleje el estado real de cada agente.

## Primer slice de aceptación
- Crear un proyecto y misión.
- Obtener cuatro tareas enlazadas; el router no consume tokens.
- Persistir ambos y la memoria después de cerrar e iniciar otra vez.
- Ejecutar análisis Codex solo al solicitarlo, en modo lectura.
- Guardar el resultado y reinyectarlo en la siguiente tarea.
- Registrar un traspaso manual de OpenCode y verificar que QA puede leerlo.
- Ver de forma inequívoca qué capacidades aún no están conectadas.
