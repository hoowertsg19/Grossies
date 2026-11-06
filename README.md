# Grossie — AI Brick Office (MVP 0.1)

**Grossie es un proyecto independiente de orquestación de agentes para desarrollo de software.** El objetivo final es combinar modelos y proveedores, memoria persistente por proyecto, selección económica de modelos, verificaciones automáticas y una oficina virtual con minifiguras de bloques. Esta versión es una **primera porción vertical verificable**, no el producto terminado.

## Lo que SÍ funciona en 0.1

- Interfaz web local y adaptable a móvil con seis personajes tipo minifigura.
- Registro de proyectos que ya existen en tu equipo y planificación de misiones sin gastar tokens.
- Router de reglas con dependencias explícitas (exploración → arquitectura → traspaso → verificación).
- **Codex CLI** ejecuta tareas de **análisis solo lectura** con autorización explícita por botón.
- Resultados y eventos guardados en disco; recuperación de tareas interrumpidas tras reiniciar.
- Memoria editable por proyecto. El agente siguiente recibe memoria aprobada y resultados acotados del anterior, identificados como no confiables.
- Comprobación de instalación de Codex/OpenCode sin pedir credenciales ni exponer cuotas inventadas.
- Traspaso manual de resultados desde OpenCode/Antigravity que demuestra continuidad entre herramientas.

## Lo que NO hace todavía

- No ejecuta agentes simultáneos, ni automatiza OpenCode, Antigravity, Argon, Sonnet u Opus.
- Astra, Sol, Luna, etc. son **roles previstos**, NO prueba de que se esté ejecutando ese modelo exacto. El adaptador Codex usa el **modelo predeterminado que tenga tu CLI**.
- No consulta ni muestra cuotas verdaderas. `N/D` significa **desconocido**, no cuota libre.
- No genera cambios de código, no crea worktrees ni executa pruebas del repositorio de destino.
- No ofrece copias de seguridad automáticas, login, funcionamiento multiusuario, sincronización cloud ni memoria semántica.
- La oficina es una escena 2.5D de HTML/CSS; para escena 3D real se planifica React Three Fiber.
- **No es una forma de eludir límites de suscripciones.** Toda integración futura debe usar accesos autorizados.

## Requisitos

- **Windows 10/11** con Node.js **22.10+** instalado (`node --version`).
- No hacen falta Docker, PostgreSQL ni claves API para abrir esta versión. Para ejecutar la validación estática de tipos (`npm run typecheck`), instala las dependencias de desarrollo locales con `npm ci` (o `npm install`).
- Para ejecutar un agente, necesitas el comando `codex` instalado y autenticado por su mecanismo oficial en tu PC (`codex --version`, `codex login` si hace falta).

## Cómo iniciar en PowerShell

1. Extrae el ZIP o clona el repositorio en una carpeta, por ejemplo: `D:\Grossie`.
2. Abre PowerShell y ejecuta:

```powershell
cd D:\Grossie
node --version
npm ci
npm run check
npm run dev
```

3. Abre **http://127.0.0.1:3434**. La aplicación está enlazada **solo a tu máquina**.
4. En *Nueva misión* elige el proyecto `Grossie (demo local)`, escribe `Analiza la arquitectura actual de Grossie y propón un plan de memoria persistente` y pulsa *Crear plan*.
5. Revisa la primera subtarea. **Solo si quieres gastar cuota Codex**, pulsa *Ejecutar Codex · solo lectura*.
6. La salida quedará guardada y la siguiente tarea recibirá su resultado. Desde *Memoria* puedes editar decisiones y aprobar resultados.

Para trabajar con tu proyecto real: *Añadir proyecto local* → escribe la carpeta que ya existe, por ejemplo `D:\bolsa_trabajo_uam`. **Empieza con una copia de prueba**, no tu rama principal. Grossie v0.1 no escribe en esos archivos, pero el agente que lee el proyecto tiene capacidades que dependen del sandbox y permisos de Codex.

### Si Codex no funciona

Comprueba por separado:

```powershell
codex --version
codex login
```

En Grossie, *Proveedores → Comprobar herramientas instaladas* indica si encuentra el CLI; no verifica el estado de login ni el porcentaje de cuota. Para usar Codex, el botón de ejecución debe aparecer en la tarea.

### Retomar una sesión

Vuelve a iniciar `npm run dev` y abre la misma dirección. Las misiones, la memoria y resultados se cargan desde `.grossie/state.json`. Las ejecuciones de Codex dejan logs en `.grossie/logs/`.

### Copia de seguridad manual

Cierra Grossie con `Ctrl+C` y copia **la carpeta completa `.grossie`** a una ubicación segura. Incluye información de proyectos, objetivos y posibles fragmentos de código; no la subas a GitHub. Si cambias de PC, también debes conservar los repositorios originales, pues Grossie no almacena el contenido completo de ellos.

## Pruebas y Verificación de Calidad (PowerShell)

```powershell
# Verificación estática de tipos (TypeScript estricto)
npm run typecheck

# Suite de pruebas (núcleo, contratos y regresión con fixtures deterministas)
npm test

# Verificación conjunta (typecheck + test)
npm run check

# Comprobación de formato y espacios en Git
git show --check HEAD
```

Las pruebas verifican el router, dependencias, persistencia de memoria, recuperación de procesos interrumpidos, traspaso de contexto, contratos de arquitectura y fixtures de regresión. **No invocan modelos ni consumen cuota.**

## Cómo está organizado

```text
Grossie/
├── src/
│   ├── server.ts       # HTTP local + endpoints
│   ├── domain.ts       # Agentes, misiones, tareas y estados
│   ├── planner.ts      # Router de reglas
│   ├── store.ts        # Persistencia atómica en JSON
│   ├── context.ts      # Contexto portable entre agentes
│   └── runner.ts       # Codex CLI: solo lectura
├── public/
│   ├── index.html      # Oficina + panel de control
│   ├── styles.css      # Minifiguras y diseño responsive
│   └── app.js          # UI y llamadas al servidor
├── test/               # Pruebas sin consumo
├── docs/               # Visión, roadmap y reglas
└── .grossie/           # Datos locales (se crea al iniciar)
```

## Próximo paso

El siguiente slice deberá extraer el backend a un servicio TypeScript independiente y construir la interfaz con Next.js + React. Antes de permitir agentes que editen código se requieren **worktrees por tarea, verificación del estado Git, permisos, aprobaciones y límites de concurrencia**.

No se ha copiado código de Open Duet en este repositorio. Está disponible como referencia técnica (licencia Apache-2.0): https://github.com/Anil-matcha/open-duet
