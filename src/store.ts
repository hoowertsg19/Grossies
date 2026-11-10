import { promises as fs } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { GrossieState, EventLog } from "./domain.ts";
import { AGENTS } from "./domain.ts";
import type {
  ApprovalActionType,
  ApprovalRequest,
  CheckpointHistoricalEvidence,
  CheckpointTestResult,
  ContextCheckpoint,
  MemoryCategory,
  MemoryEntry,
  MemoryStore,
  VerificationCheck,
  VerificationResult
} from "./contracts/index.ts";
import { buildCheckpointFromState } from "./contracts/legacy-bridge.ts";
import {
  formatHandoffJson,
  formatHandoffMarkdown,
  inspectGitState,
  isAuthorizedMemoryEntry,
  isDisallowedHumanIdentity,
  isSafeIdentifier,
  isVerifiedTestResult,
  markStoreAuthorizedCheckpoint,
  markStoreAuthorizedMemory,
  validateCheckpoint,
  validateMemoryEntry,
  type BuildHandoffOptions,
  type GitRunner
} from "./handoff.ts";
import { redactDeep, redactSecrets } from "./adapters/redaction.ts";
import { validateProjectWorkspace } from "./adapters/process-utils.ts";
import {
  SecurityAuditLogger,
  type AuditTrailVerification,
  type SecurityAuditRecord
} from "./security/index.ts";

const VALID_TASK_STATUSES = new Set([
  "pending",
  "awaiting-approval",
  "running",
  "completed",
  "failed",
  "interrupted",
  "cancelled"
]);

const VALID_APPROVAL_STATUSES = new Set([
  "not-required",
  "pending",
  "approved",
  "rejected"
]);

export function validateGrossieState(raw: unknown): { valid: boolean; reason?: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, reason: "El estado raíz debe ser un objeto JSON" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) {
    return { valid: false, reason: `Versión de esquema incompatible: ${String(obj.version)}` };
  }
  for (const col of ["agents", "projects", "missions", "tasks", "events"] as const) {
    if (!Array.isArray(obj[col])) {
      return { valid: false, reason: `La colección '${col}' debe ser un arreglo` };
    }
  }
  for (const p of obj.projects as unknown[]) {
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      return { valid: false, reason: "Proyecto inválido en projects" };
    }
    const proj = p as Record<string, unknown>;
    if (
      !isSafeIdentifier(proj.id) ||
      typeof proj.name !== "string" ||
      typeof proj.workspace !== "string" ||
      typeof proj.memory !== "string"
    ) {
      return { valid: false, reason: "Campos obligatorios inválidos en project" };
    }
  }
  for (const m of obj.missions as unknown[]) {
    if (!m || typeof m !== "object" || Array.isArray(m)) {
      return { valid: false, reason: "Misión inválida en missions" };
    }
    const mis = m as Record<string, unknown>;
    if (!isSafeIdentifier(mis.id) || !isSafeIdentifier(mis.projectId) || typeof mis.objective !== "string") {
      return { valid: false, reason: "Campos obligatorios inválidos en mission" };
    }
  }
  for (const t of obj.tasks as unknown[]) {
    if (!t || typeof t !== "object" || Array.isArray(t)) {
      return { valid: false, reason: "Tarea inválida en tasks" };
    }
    const task = t as Record<string, unknown>;
    if (
      !isSafeIdentifier(task.id) ||
      !isSafeIdentifier(task.missionId) ||
      typeof task.title !== "string" ||
      typeof task.status !== "string" ||
      !VALID_TASK_STATUSES.has(task.status) ||
      !Array.isArray(task.dependsOn) ||
      typeof task.output !== "string"
    ) {
      return { valid: false, reason: "Campos obligatorios inválidos en task" };
    }
  }
  if (obj.approvals !== undefined) {
    if (!Array.isArray(obj.approvals)) {
      return { valid: false, reason: "approvals debe ser un arreglo" };
    }
    for (const a of obj.approvals as unknown[]) {
      if (!a || typeof a !== "object" || Array.isArray(a)) {
        return { valid: false, reason: "Elemento inválido en approvals" };
      }
      const req = a as Record<string, unknown>;
      if (
        !isSafeIdentifier(req.id) ||
        !isSafeIdentifier(req.taskId) ||
        !isSafeIdentifier(req.missionId) ||
        typeof req.status !== "string" ||
        !VALID_APPROVAL_STATUSES.has(req.status)
      ) {
        return { valid: false, reason: "Campos obligatorios inválidos en ApprovalRequest" };
      }
    }
  }
  if (obj.memoryEntries !== undefined) {
    if (!Array.isArray(obj.memoryEntries)) {
      return { valid: false, reason: "memoryEntries debe ser un arreglo" };
    }
    for (const entry of obj.memoryEntries as unknown[]) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return { valid: false, reason: "Elemento inválido en memoryEntries" };
      }
      const e = entry as Record<string, unknown>;
      if (
        !isSafeIdentifier(e.id) ||
        !isSafeIdentifier(e.projectId) ||
        typeof e.title !== "string" ||
        typeof e.content !== "string" ||
        !e.provenance ||
        typeof e.provenance !== "object" ||
        Array.isArray(e.provenance)
      ) {
        return { valid: false, reason: "Estructura inválida en memoryEntries" };
      }
    }
  }
  if (obj.checkpoints !== undefined) {
    if (!Array.isArray(obj.checkpoints)) {
      return { valid: false, reason: "checkpoints debe ser un arreglo" };
    }
    for (const cp of obj.checkpoints as unknown[]) {
      if (!cp || typeof cp !== "object" || Array.isArray(cp)) {
        return { valid: false, reason: "Checkpoint inválido en checkpoints" };
      }
      const c = cp as Record<string, unknown>;
      if (!isSafeIdentifier(c.id) || !isSafeIdentifier(c.projectId) || !isSafeIdentifier(c.missionId)) {
        return { valid: false, reason: "Identificadores inválidos en checkpoints" };
      }
    }
  }
  if (obj.verificationResults !== undefined) {
    if (!Array.isArray(obj.verificationResults)) {
      return { valid: false, reason: "verificationResults debe ser un arreglo" };
    }
    for (const vr of obj.verificationResults as unknown[]) {
      if (!vr || typeof vr !== "object" || Array.isArray(vr)) {
        return { valid: false, reason: "Elemento inválido en verificationResults" };
      }
      const v = vr as Record<string, unknown>;
      if (!isSafeIdentifier(v.id) || !isSafeIdentifier(v.missionId) || !Array.isArray(v.checks)) {
        return { valid: false, reason: "Campos inválidos en verificationResults" };
      }
    }
  }
  return { valid: true };
}

export class Store implements MemoryStore {
  private file: string;
  readonly home: string;
  private workspace: string;
  private data: GrossieState | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private checkpointsDir: string;
  public readonly securityAudit: SecurityAuditLogger;

  constructor(home: string, workspace: string) {
    this.home = resolve(home);
    this.workspace = resolve(workspace);
    this.file = join(this.home, "state.json");
    this.checkpointsDir = join(this.home, "checkpoints");
    this.securityAudit = new SecurityAuditLogger({ storageDir: join(this.home, "logs") });
  }

  private createDefaultState(): GrossieState {
    return {
      version: 1,
      agents: AGENTS,
      projects: [{
        id: "grossie",
        name: "Grossie (demo local)",
        workspace: resolve(this.workspace),
        memory: "Grossie es un coordinador de agentes. Priorizar seguridad, verificación y contexto persistente.",
        createdAt: new Date().toISOString()
      }],
      missions: [],
      tasks: [],
      events: [],
      approvals: [],
      memoryEntries: [],
      checkpoints: [],
      verificationResults: []
    };
  }

  /**
   * M-3: Normaliza entradas históricas de memoria o checkpoints al cargar desde disco:
   * - Si una `MemoryEntry` declara `trust: "user-approved"` pero carece de una `ApprovalRequest`
   *   aprobada y verificable en `state.approvals`, se degrada su confianza a `untrusted-ai-output`
   *   (compatibilidad con datos previos sin otorgar confianza a aprobaciones sin evidencia).
   */
  private normalizeHistoricalTrust(state: GrossieState): void {
    const approvals = state.approvals ?? [];
    const tasks = state.tasks ?? [];
    const agentIds = (state.agents ?? AGENTS).map(a => a.id);

    for (const entry of state.memoryEntries ?? []) {
      if (isAuthorizedMemoryEntry(entry, approvals, tasks, agentIds)) {
        markStoreAuthorizedMemory(entry);
      } else if (entry.provenance && entry.provenance.trust === "user-approved") {
        entry.provenance = {
          ...entry.provenance,
          trust: "untrusted-ai-output"
        };
      }
    }

    for (const cp of state.checkpoints ?? []) {
      if (cp.verificationPassed === true) {
        // M-3 / GROS-16: Vinculación estricta a una verificación controlada y registrada en state.verificationResults
        const matchingVerif = (state.verificationResults ?? []).find(
          v =>
            v.missionId === cp.missionId &&
            v.provenance?.sourceType === "verifier" &&
            v.provenance?.trust === "verified-check" &&
            v.passed === true &&
            Array.isArray(v.checks) &&
            v.checks.length > 0
        );

        const hasVerifiedTests =
          Boolean(matchingVerif) &&
          Array.isArray(cp.testResults) &&
          cp.testResults.length > 0 &&
          cp.testResults.every(
            r =>
              isVerifiedTestResult(r) &&
              r.passed === true &&
              r.exitCode === 0 &&
              (r.verificationId === matchingVerif!.id ||
                (state.verificationResults ?? []).some(
                  vr => vr.id === r.verificationId && vr.passed === true && vr.missionId === cp.missionId
                ))
          );

        if (!hasVerifiedTests) {
          cp.verificationPassed = null;
        }
      }
    }
  }

  async init(): Promise<void> {
    await fs.mkdir(this.home, { recursive: true });
    await fs.mkdir(this.checkpointsDir, { recursive: true });
    await this.securityAudit.init();

    try {
      const raw = await fs.readFile(this.file, "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(`JSON inválido en ${this.file}`);
      }
      const check = validateGrossieState(parsed);
      if (!check.valid) {
        throw new Error(`Esquema incompatible o estructura inválida en ${this.file}: ${check.reason}`);
      }
      const validState = parsed as GrossieState;
      this.data = {
        ...validState,
        approvals: Array.isArray(validState.approvals) ? validState.approvals : [],
        memoryEntries: Array.isArray(validState.memoryEntries) ? validState.memoryEntries : [],
        checkpoints: Array.isArray(validState.checkpoints) ? validState.checkpoints : [],
        verificationResults: Array.isArray(validState.verificationResults) ? validState.verificationResults : []
      };
      this.normalizeHistoricalTrust(this.data);
    } catch (e: unknown) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "ENOENT") {
        this.data = this.createDefaultState();
        await this.save();
      } else {
        // M-1: Respaldar SIEMPRE el archivo corrupto antes de escribir el estado seguro;
        // si falla el respaldo, abortar para no destruir datos del usuario.
        const backupFile = `${this.file}.corrupt.${Date.now()}-${randomUUID().slice(0, 8)}.bak`;
        await fs.copyFile(this.file, backupFile);
        this.data = this.createDefaultState();
        this.event(
          this.data,
          "system.recovery",
          `Archivo corrupto preservado en ${backupFile}. Se restauró un estado base seguro.`
        );
        await this.save();
      }
    }

    // M-2 / M-5: Recuperación supervisada tras caída o reinicio sin pérdida de evidencia histórica.
    const affectedMissions = new Set<string>();
    for (const t of this.data!.tasks) {
      if (t.status === "running") {
        affectedMissions.add(t.missionId);
      }
    }

    if (affectedMissions.size > 0) {
      // 1. Leer primero el checkpoint físico anterior de cada misión afectada ANTES de alterar nada
      const previousCheckpoints = new Map<string, ContextCheckpoint>();
      for (const mId of affectedMissions) {
        try {
          const prev = await this.readRawLatestCheckpointFromDisk(mId);
          if (prev) previousCheckpoints.set(mId, prev);
        } catch {
          // Si no existía checkpoint previo en disco, continuar de forma segura
        }
      }

      // 2. Convertir las tareas `running` en `interrupted` sin auto-ejecución
      for (const t of this.data!.tasks) {
        if (t.status === "running") {
          t.status = "interrupted";
          t.error = "Proceso interrumpido; revisar antes de reintentar.";
        }
      }
      await this.save();

      // 3, 4, 5, 6 y 7. Generar checkpoint de recuperación preservando el histórico y su evidencia original
      for (const mId of affectedMissions) {
        try {
          const prevCp = previousCheckpoints.get(mId) ?? null;
          let historicalEvidence: CheckpointHistoricalEvidence | null = null;

          if (prevCp) {
            // Preservar el archivo histórico individual `<prevCp.id>.json` si aún no existía por separado
            try {
              const prevFile = await this.resolveCheckpointFile(`${prevCp.id}.json`);
              await fs.access(prevFile).catch(async () => {
                await this.atomicWrite(prevFile, JSON.stringify(prevCp, null, 2));
              });
            } catch { /* ignore */ }

            historicalEvidence = {
              fromCheckpointId: prevCp.id,
              capturedAt: prevCp.createdAt,
              baseGitSha: prevCp.baseGitSha,
              headGitSha: prevCp.headGitSha,
              modifiedFiles: Array.isArray(prevCp.modifiedFiles) ? [...prevCp.modifiedFiles] : [],
              workspaceStatus: prevCp.workspaceStatus ?? null,
              ...(prevCp.testResults ? { testResults: structuredClone(prevCp.testResults) } : {}),
              verificationPassed: prevCp.verificationPassed,
              provenance: structuredClone(prevCp.provenance)
            };
          }

          // Mantener SHA, archivos y resultados históricos identificados con su fecha y procedencia;
          // verificationPassed se establece en null en el checkpoint de recuperación para NO presentar
          // una verificación antigua como si se hubiera vuelto a ejecutar tras la caída.
          const recoveryCp = buildCheckpointFromState(this.snapshot(), mId, {
            previousCheckpointId: prevCp?.id ?? null,
            recoveredFromCheckpointAt: prevCp?.createdAt ?? null,
            baseGitSha: prevCp?.baseGitSha ?? null,
            headGitSha: prevCp?.headGitSha ?? null,
            modifiedFiles: prevCp?.modifiedFiles ? [...prevCp.modifiedFiles] : [],
            workspaceStatus: prevCp?.workspaceStatus ?? null,
            testResults: prevCp?.testResults ? structuredClone(prevCp.testResults) : undefined,
            verificationPassed: null,
            historicalEvidence
          });

          await this.saveCheckpoint(recoveryCp);
        } catch {
          // 7. Si falla la generación del checkpoint de recuperación, no se sobrescribe ni elimina el anterior
        }
      }
    }
  }

  snapshot(): GrossieState {
    return structuredClone(this.data!);
  }

  async change(fn: (s: GrossieState) => void | Promise<void>): Promise<GrossieState> {
    const p = this.queue.then(async () => {
      await fn(this.data!);
      this.data!.events = this.data!.events.slice(-150);
      await this.save();
      return this.snapshot();
    });
    this.queue = p.catch(() => {});
    return p;
  }

  /**
   * C-1: Verifica que `targetPath` permanezca estrictamente dentro del directorio raíz `baseDir`
   * (resolviendo `realpath` de `baseDir` y del directorio padre) y rechaza enlaces simbólicos
   * o junctions tanto en el directorio contenedor como en el archivo destino.
   */
  private async assertContainedTarget(baseDir: string, targetPath: string): Promise<string> {
    const realBase = await fs.realpath(baseDir);
    const resolvedTarget = resolve(targetPath);
    const rel = relative(resolve(baseDir), resolvedTarget);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error(`Rechazado por seguridad: ruta fuera del directorio autorizado (${targetPath})`);
    }
    const parentDir = dirname(resolvedTarget);
    const parentStat = await fs.lstat(parentDir);
    if (parentStat.isSymbolicLink()) {
      throw new Error(`Rechazado por seguridad: el directorio contenedor es un enlace simbólico o junction (${parentDir})`);
    }
    const realParent = await fs.realpath(parentDir);
    const parentRel = relative(realBase, realParent);
    if (parentRel.startsWith("..") || isAbsolute(parentRel)) {
      throw new Error(`Rechazado por seguridad: el directorio real escapa del directorio autorizado (${parentDir})`);
    }
    try {
      const st = await fs.lstat(resolvedTarget);
      if (st.isSymbolicLink()) {
        throw new Error(`Rechazado por seguridad: no se permite escribir ni leer a través de enlaces simbólicos (${targetPath})`);
      }
      const realTarget = await fs.realpath(resolvedTarget);
      const realRel = relative(realBase, realTarget);
      if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
        throw new Error(`Rechazado por seguridad: el destino real escapa del directorio autorizado (${targetPath})`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    return resolvedTarget;
  }

  private async resolveCheckpointFile(fileName: string): Promise<string> {
    if (/[\\/]/.test(fileName) || fileName.includes("..") || fileName.includes("\0")) {
      throw new Error(`Nombre de archivo de checkpoint inválido: ${fileName}`);
    }
    await fs.mkdir(this.checkpointsDir, { recursive: true });
    const candidate = join(this.checkpointsDir, fileName);
    return this.assertContainedTarget(this.home, candidate);
  }

  /**
   * C-1 y m-2: Escritura atómica sin `unlink(targetPath)` destructivo y con limpieza garantizada
   * del archivo temporal `.tmp` en caso de error.
   */
  private async atomicWrite(targetPath: string, content: string): Promise<void> {
    const safeTarget = await this.assertContainedTarget(this.home, targetPath);
    const tmp = `${safeTarget}.${process.pid}.${randomUUID()}.tmp`;
    await fs.writeFile(tmp, content, "utf8");
    try {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await fs.rename(tmp, safeTarget);
          return;
        } catch (err) {
          lastErr = err;
          await new Promise(r => setTimeout(r, 25 * (attempt + 1)));
        }
      }
      throw lastErr;
    } catch (err) {
      try {
        await fs.unlink(tmp);
      } catch { /* ignore */ }
      throw err;
    }
  }

  private async save(): Promise<void> {
    await this.atomicWrite(this.file, JSON.stringify(this.data, null, 2));
  }

  event(s: GrossieState, kind: string, message: string, taskId?: string): EventLog {
    const ev: EventLog = {
      id: randomUUID(),
      at: new Date().toISOString(),
      kind,
      message: redactSecrets(message),
      ...(taskId ? { taskId } : {})
    };
    s.events.push(ev);
    return ev;
  }

  // --- Flujo verificable de aprobaciones humanas (M-3) ---

  async requestApproval(params: {
    taskId: string;
    missionId: string;
    agentId: string;
    action: ApprovalActionType;
    summary: string;
    targetPaths?: string[];
  }): Promise<ApprovalRequest> {
    if (
      !isSafeIdentifier(params.taskId) ||
      !isSafeIdentifier(params.missionId) ||
      !isSafeIdentifier(params.agentId)
    ) {
      throw new Error("Identificadores inválidos en solicitud de aprobación");
    }
    if (typeof params.summary !== "string" || !params.summary.trim()) {
      throw new Error("El resumen de la solicitud de aprobación es obligatorio");
    }

    let created!: ApprovalRequest;
    await this.change(s => {
      const task = s.tasks.find(t => t.id === params.taskId && t.missionId === params.missionId);
      if (!task) {
        throw new Error("No existe la tarea o misión asociada a la solicitud de aprobación");
      }
      s.approvals = s.approvals || [];
      created = {
        id: randomUUID(),
        taskId: params.taskId,
        missionId: params.missionId,
        agentId: params.agentId,
        action: params.action,
        summary: redactSecrets(params.summary.trim()).slice(0, 1000),
        ...(params.targetPaths ? { targetPaths: params.targetPaths.slice(0, 50) } : {}),
        status: "pending",
        requestedAt: new Date().toISOString(),
        resolvedAt: null,
        resolvedBy: null,
        reason: null
      };
      s.approvals.push(created);
      this.event(s, "approval.requested", `Aprobación solicitada (${params.action}) para tarea: ${task.title}`, task.id);
    });
    await this.securityAudit.logEvent({
      missionId: params.missionId,
      taskId: params.taskId,
      providerId: "system",
      action: params.action === "memory-promotion" ? "memory.promote" : "workspace.write",
      policyApplied: "HUMAN_APPROVAL_GATE",
      decision: "REQUIRES_APPROVAL",
      reason: `Aprobación solicitada (${params.action}) para tarea: ${params.taskId}`,
      details: {
        approvalId: created.id,
        agentId: params.agentId,
        action: params.action,
        summary: created.summary
      }
    });
    return created;
  }

  async resolveApproval(
    approvalId: string,
    decision: {
      approved: boolean;
      resolvedBy: string;
      reason?: string;
    }
  ): Promise<ApprovalRequest> {
    if (!isSafeIdentifier(approvalId)) {
      throw new Error("Identificador de aprobación inválido");
    }
    const agentIds = (this.data?.agents ?? AGENTS).map(a => a.id);
    if (isDisallowedHumanIdentity(decision.resolvedBy, agentIds)) {
      throw new Error("Se requiere un identificador de aprobador humano válido (no un agente, proveedor ni el sistema)");
    }

    let updated!: ApprovalRequest;
    await this.change(s => {
      s.approvals = s.approvals || [];
      const req = s.approvals.find(a => a.id === approvalId);
      if (!req) {
        throw new Error(`Solicitud de aprobación inexistente: ${approvalId}`);
      }
      if (req.status !== "pending") {
        throw new Error(`La solicitud de aprobación ${approvalId} ya fue resuelta con estado: ${req.status}`);
      }
      req.status = decision.approved ? "approved" : "rejected";
      req.resolvedAt = new Date().toISOString();
      req.resolvedBy = decision.resolvedBy.trim();
      req.reason = decision.reason ? redactSecrets(decision.reason.trim()).slice(0, 500) : null;
      updated = structuredClone(req);

      // Actualizar estado de la tarea vinculada si estaba esperando aprobación
      const linkedTask = s.tasks.find(t => t.id === req.taskId);
      if (linkedTask) {
        if (decision.approved) {
          if (linkedTask.status === "awaiting-approval") {
            linkedTask.status = "pending";
          }
        } else {
          if (linkedTask.status === "awaiting-approval") {
            linkedTask.status = "failed";
            linkedTask.error = `Aprobación rechazada por el operador (${decision.resolvedBy.trim()})`;
            linkedTask.finishedAt = new Date().toISOString();
          }
        }
      }

      this.event(
        s,
        decision.approved ? "approval.approved" : "approval.rejected",
        `Aprobación ${req.status} por ${req.resolvedBy} (${req.action})`,
        req.taskId
      );
    });
    await this.securityAudit.logEvent({
      missionId: updated.missionId,
      taskId: updated.taskId,
      providerId: "system",
      action: updated.action === "memory-promotion" ? "memory.promote" : "workspace.write",
      policyApplied: "HUMAN_APPROVAL_GATE",
      decision: decision.approved ? "ALLOW" : "DENY",
      reason: `Aprobación ${updated.status} por ${updated.resolvedBy} (${updated.action})`,
      details: {
        approvalId: updated.id,
        resolvedBy: updated.resolvedBy,
        approved: decision.approved,
        reason: updated.reason
      }
    });
    return updated;
  }

  // --- Registro de ejecuciones de verificación confiables (M-3) ---

  async recordVerificationResult(input: {
    id?: string;
    missionId: string;
    taskId?: string | null;
    runId?: string | null;
    gitSha?: string | null;
    checks: VerificationCheck[];
    evaluatedAt?: string;
    blockingIssues?: string[];
  }): Promise<VerificationResult> {
    if (!isSafeIdentifier(input.missionId)) {
      throw new Error("Identificador de misión inválido en verificación");
    }
    if (input.id !== undefined && !isSafeIdentifier(input.id)) {
      throw new Error("Identificador de verificación inválido");
    }
    if (input.taskId !== undefined && input.taskId !== null && !isSafeIdentifier(input.taskId)) {
      throw new Error("Identificador de tarea inválido en verificación");
    }
    if (input.runId !== undefined && input.runId !== null && !isSafeIdentifier(input.runId)) {
      throw new Error("Identificador de runId inválido en verificación");
    }
    if (input.gitSha !== undefined && input.gitSha !== null) {
      const cleanSha = input.gitSha.trim();
      if (!/^[0-9a-f]{7,40}$/i.test(cleanSha)) {
        throw new Error("Git SHA inválido en verificación");
      }
    }
    if (!Array.isArray(input.checks) || input.checks.length === 0) {
      throw new Error("Se requiere al menos un VerificationCheck ejecutado para registrar verificación");
    }
    for (const c of input.checks) {
      if (
        !c ||
        typeof c.command !== "string" ||
        !c.command.trim() ||
        typeof c.exitCode !== "number" ||
        !Number.isInteger(c.exitCode) ||
        typeof c.passed !== "boolean" ||
        (c.passed === true && c.exitCode !== 0)
      ) {
        throw new Error("Cada VerificationCheck requiere comando ejecutado, exitCode entero y exitCode === 0 si passed === true");
      }
    }

    let recorded!: VerificationResult;
    await this.change(s => {
      const mission = s.missions.find(m => m.id === input.missionId);
      if (!mission) {
        throw new Error(`Misión inexistente: ${input.missionId}`);
      }
      if (input.taskId) {
        const task = s.tasks.find(t => t.id === input.taskId);
        if (!task) {
          throw new Error(`Tarea inexistente en Store: ${input.taskId}`);
        }
        if (task.missionId !== input.missionId) {
          throw new Error(`La tarea ${input.taskId} no pertenece a la misión ${input.missionId}`);
        }
      }
      const now = input.evaluatedAt || new Date().toISOString();
      const passed = input.checks.every(c => c.passed === true && c.exitCode === 0);
      recorded = {
        id: input.id ?? randomUUID(),
        missionId: input.missionId,
        taskId: input.taskId ?? null,
        runId: input.runId ?? null,
        gitSha: input.gitSha?.trim() ?? null,
        passed,
        checks: input.checks.map(c => ({
          kind: c.kind,
          command: redactSecrets(c.command!.trim()),
          passed: c.passed === true && c.exitCode === 0,
          exitCode: c.exitCode,
          durationMs: Math.max(0, Number(c.durationMs) || 0),
          summary: redactSecrets(c.summary || c.kind)
        })),
        evaluatedAt: now,
        blockingIssues: (input.blockingIssues ?? []).map(b => redactSecrets(b)),
        provenance: {
          sourceType: "verifier",
          producerId: "grossie-verifier",
          providerId: null,
          effectiveModel: null,
          trust: "verified-check",
          recordedAt: now
        }
      };
      s.verificationResults = s.verificationResults || [];
      s.verificationResults.push(recorded);
      this.event(
        s,
        "verification.recorded",
        `Verificación registrada para misión ${input.missionId}: ${passed ? "PASSED" : "FAILED"}`
      );
    });
    await this.securityAudit.logEvent({
      missionId: recorded.missionId,
      taskId: recorded.taskId ?? "task-none",
      providerId: "system",
      action: "command.execute",
      policyApplied: "VERIFICATION_PROVENANCE_GATE",
      decision: recorded.passed ? "ALLOW" : "DENY",
      reason: `Verificación registrada para misión ${recorded.missionId}: ${recorded.passed ? "PASSED" : "FAILED"}`,
      details: {
        verificationId: recorded.id,
        passed: recorded.passed,
        checksCount: recorded.checks.length,
        checks: recorded.checks
      }
    });
    return recorded;
  }

  // --- Implementación de MemoryStore ---

  private getAuthorizedDecisionsForProject(projectId: string): string[] {
    const decisions: string[] = [];
    const proj = this.data?.projects.find(p => p.id === projectId);
    if (proj && proj.memory.trim()) {
      decisions.push(redactSecrets(proj.memory.trim()));
    }
    const approvals = this.data?.approvals ?? [];
    const tasks = this.data?.tasks ?? [];
    const agentIds = (this.data?.agents ?? AGENTS).map(a => a.id);
    for (const m of this.data?.memoryEntries ?? []) {
      if (m.projectId === projectId && isAuthorizedMemoryEntry(m, approvals, tasks, agentIds)) {
        const clean = redactSecrets(m.content.trim());
        if (clean && !decisions.includes(clean)) {
          decisions.push(clean);
        }
      }
    }
    return decisions;
  }

  private getVerifiedTestResultsForMission(missionId: string): {
    results: CheckpointTestResult[];
    verificationPassed: boolean | null;
  } {
    const verifications = (this.data?.verificationResults ?? []).filter(
      v =>
        v.missionId === missionId &&
        v.provenance?.sourceType === "verifier" &&
        v.provenance?.trust === "verified-check" &&
        Array.isArray(v.checks) &&
        v.checks.length > 0
    );
    if (verifications.length === 0) {
      return { results: [], verificationPassed: null };
    }
    const latest = verifications[verifications.length - 1];
    const results: CheckpointTestResult[] = latest.checks.map(c => ({
      suite: `${c.kind}: ${c.summary}`,
      passed: c.passed === true && c.exitCode === 0,
      details: c.command ? `cmd=${c.command} exit=${String(c.exitCode)}` : undefined,
      verificationId: latest.id,
      runId: latest.id,
      command: c.command,
      exitCode: c.exitCode,
      durationMs: c.durationMs,
      evaluatedAt: latest.evaluatedAt,
      provenance: latest.provenance ?? null
    }));
    const verificationPassed = results.every(r => r.passed === true && r.exitCode === 0);
    return { results, verificationPassed };
  }

  private sanitizeAndAuthorizeCheckpoint(cp: ContextCheckpoint): ContextCheckpoint {
    const authorizedDecisions = this.getAuthorizedDecisionsForProject(cp.projectId);
    const verifiedTests = this.getVerifiedTestResultsForMission(cp.missionId);

    const unverifiedDecisions: string[] = Array.isArray(cp.unverifiedDecisions)
      ? [...cp.unverifiedDecisions]
      : [];

    for (const d of Array.isArray(cp.approvedDecisions) ? cp.approvedDecisions : []) {
      if (typeof d !== "string") continue;
      const trimmed = redactSecrets(d).trim();
      if (!trimmed) continue;
      const isAuthorized = authorizedDecisions.some(
        auth => auth === trimmed || auth.includes(trimmed) || trimmed.includes(auth)
      );
      if (!isAuthorized && !unverifiedDecisions.includes(trimmed)) {
        unverifiedDecisions.push(trimmed);
      }
    }

    // Si es un checkpoint de recuperación tras interrupción, verificationPassed se mantiene en null
    // para no presentar evidencia histórica como una verificación re-ejecutada.
    const isRecoveryCheckpoint = Boolean(cp.recoveredFromCheckpointAt || cp.historicalEvidence);
    const rawTests = Array.isArray(cp.testResults) ? cp.testResults : [];
    const hasExplicitFailure = cp.verificationPassed === false || rawTests.some(r => r && r.passed === false);

    let effectiveVerificationPassed: boolean | null = null;
    if (hasExplicitFailure) {
      effectiveVerificationPassed = false;
    } else if (!isRecoveryCheckpoint && verifiedTests.verificationPassed === true) {
      effectiveVerificationPassed = true;
    }

    const sanitized: ContextCheckpoint = {
      ...cp,
      approvedDecisions: [...authorizedDecisions],
      ...(unverifiedDecisions.length > 0 ? { unverifiedDecisions } : {}),
      testResults: verifiedTests.results.length > 0 ? verifiedTests.results : (cp.testResults ?? []),
      verificationPassed: effectiveVerificationPassed
    };

    return markStoreAuthorizedCheckpoint(sanitized, {
      authorizedDecisions,
      verifiedTestResults: verifiedTests.results,
      verificationPassed: effectiveVerificationPassed
    });
  }

  private getHandoffOptionsForCheckpoint(cp: ContextCheckpoint): BuildHandoffOptions {
    const authorizedDecisions = this.getAuthorizedDecisionsForProject(cp.projectId);
    const verifiedTests = this.getVerifiedTestResultsForMission(cp.missionId);
    const isRecoveryCheckpoint = Boolean(cp.recoveredFromCheckpointAt || cp.historicalEvidence);
    const rawTests = Array.isArray(cp.testResults) ? cp.testResults : [];
    const hasExplicitFailure = cp.verificationPassed === false || rawTests.some(r => r && r.passed === false);

    return {
      approvals: this.data?.approvals ?? [],
      authorizedDecisions,
      verifiedTestResults: verifiedTests.results,
      verificationPassed: hasExplicitFailure
        ? false
        : isRecoveryCheckpoint
          ? null
          : verifiedTests.verificationPassed
    };
  }

  async getApprovedMemory(projectId: string): Promise<MemoryEntry[]> {
    if (!isSafeIdentifier(projectId)) {
      throw new Error("Identificador de proyecto inválido");
    }
    const all = this.data?.memoryEntries || [];
    const approvals = this.data?.approvals ?? [];
    const tasks = this.data?.tasks ?? [];
    const agentIds = (this.data?.agents ?? AGENTS).map(a => a.id);

    return all
      .filter(m => m.projectId === projectId && isAuthorizedMemoryEntry(m, approvals, tasks, agentIds))
      .map(m => markStoreAuthorizedMemory(structuredClone(m)));
  }

  async appendMemoryEntry(entry: MemoryEntry): Promise<void> {
    const check = validateMemoryEntry(entry);
    if (!check.valid) {
      throw new Error(`MemoryEntry inválida: ${check.reason}`);
    }
    const approvals = this.data?.approvals ?? [];
    const tasks = this.data?.tasks ?? [];
    const agentIds = (this.data?.agents ?? AGENTS).map(a => a.id);

    if (entry.provenance.trust === "user-approved") {
      if (!isAuthorizedMemoryEntry(entry, approvals, tasks, agentIds)) {
        throw new Error(
          "MemoryEntry rechazada: no existe una ApprovalRequest aprobada y verificable en Store para otorgar trust 'user-approved'"
        );
      }
    }

    const safeEntry = redactDeep(entry);
    await this.change(s => {
      s.memoryEntries = s.memoryEntries || [];
      const storedEntry = markStoreAuthorizedMemory(safeEntry);
      s.memoryEntries.push(storedEntry);
      if (isAuthorizedMemoryEntry(storedEntry, s.approvals ?? [], s.tasks, (s.agents ?? AGENTS).map(a => a.id))) {
        const p = s.projects.find(proj => proj.id === storedEntry.projectId);
        if (p) {
          const note = `\n\n[${storedEntry.category}] ${storedEntry.title}\n${storedEntry.content.slice(0, 1200)}`;
          if (p.memory.length + note.length <= 12000 && !p.memory.includes(storedEntry.title)) {
            p.memory += note;
          }
        }
      }
      this.event(s, "memory.updated", `Memoria actualizada: ${storedEntry.title}`);
    });
  }

  async promoteTaskFinding(
    taskId: string,
    approvedBy: string,
    category: MemoryCategory,
    summary?: string,
    approvalId?: string
  ): Promise<MemoryEntry> {
    if (!isSafeIdentifier(taskId)) {
      throw new Error("Identificador de tarea inválido");
    }
    if (approvalId !== undefined && !isSafeIdentifier(approvalId)) {
      throw new Error("Identificador de aprobación inválido");
    }
    const agentIds = (this.data?.agents ?? AGENTS).map(a => a.id);
    const approver = typeof approvedBy === "string" ? approvedBy.trim() : "";
    if (isDisallowedHumanIdentity(approver, agentIds)) {
      throw new Error("Se requiere un identificador de aprobador humano válido (no un agente, proveedor ni el sistema)");
    }

    let createdEntry!: MemoryEntry;

    await this.change(s => {
      const task = s.tasks.find(t => t.id === taskId);
      if (!task || task.status !== "completed" || !task.output) {
        throw new Error("No hay resultado completado disponible para incorporar a la memoria");
      }
      const mission = s.missions.find(m => m.id === task.missionId);
      const project = s.projects.find(p => p.id === mission?.projectId);
      if (!mission || !project) throw new Error("Misión o proyecto inexistente");

      const approvals = s.approvals || [];
      const candidates = approvalId
        ? approvals.filter(a => a.id === approvalId)
        : approvals.filter(a => a.taskId === taskId && a.action === "memory-promotion");

      if (candidates.length === 0) {
        throw new Error(
          "Promoción bloqueada: no existe una solicitud de aprobación (ApprovalRequest) registrada para esta tarea"
        );
      }

      const matchingApproval = candidates[candidates.length - 1];
      if (matchingApproval.status === "pending") {
        throw new Error(
          "Promoción bloqueada: la solicitud de aprobación se encuentra pendiente (pending) de resolución humana"
        );
      }
      if (matchingApproval.status !== "approved") {
        throw new Error(
          `Promoción bloqueada: la solicitud de aprobación fue rechazada o no está aprobada (estado: ${matchingApproval.status})`
        );
      }
      if (
        matchingApproval.action !== "memory-promotion" ||
        matchingApproval.taskId !== task.id ||
        matchingApproval.missionId !== mission.id
      ) {
        throw new Error("Promoción bloqueada: la aprobación no corresponde a la tarea, misión o acción solicitada");
      }
      if (
        !matchingApproval.resolvedBy ||
        matchingApproval.resolvedBy.trim() !== approver ||
        !matchingApproval.resolvedAt
      ) {
        throw new Error(
          "Promoción bloqueada: la identidad aprobadora no coincide con quien resolvió la ApprovalRequest"
        );
      }

      const content = redactSecrets(summary || task.output).slice(0, 5000);
      const now = new Date().toISOString();
      const candidateEntry: MemoryEntry = {
        id: randomUUID(),
        projectId: project.id,
        missionId: mission.id,
        taskId: task.id,
        category,
        title: task.title,
        content,
        approvalId: matchingApproval.id,
        approvalReceipt: {
          approvalId: matchingApproval.id,
          taskId: task.id,
          missionId: mission.id,
          action: "memory-promotion",
          status: "approved",
          requestedAt: matchingApproval.requestedAt,
          resolvedAt: matchingApproval.resolvedAt,
          resolvedBy: matchingApproval.resolvedBy
        },
        provenance: {
          sourceType: "user",
          producerId: approver,
          providerId: null,
          effectiveModel: null,
          trust: "user-approved",
          recordedAt: now
        },
        createdAt: now,
        updatedAt: now
      };

      if (!isAuthorizedMemoryEntry(candidateEntry, approvals, s.tasks, agentIds)) {
        throw new Error("Fallo al verificar la autorización de la entrada promovida");
      }

      createdEntry = markStoreAuthorizedMemory(candidateEntry);
      s.memoryEntries = s.memoryEntries || [];
      s.memoryEntries.push(createdEntry);

      const note = `\n\n[${now.slice(0, 10)}] ${task.title}\n${content.slice(0, 1200)}`;
      if (project.memory.length + note.length <= 12000) {
        project.memory += note;
      }
      this.event(
        s,
        "memory.updated",
        `Hallazgo promovido con aprobación verificada (${matchingApproval.id} por ${approver}): ${task.title}`,
        task.id
      );
    });

    await this.securityAudit.logEvent({
      missionId: createdEntry.missionId || "mission-none",
      taskId: createdEntry.taskId || "task-none",
      providerId: "system",
      action: "memory.promote",
      policyApplied: "MEMORY_PROMOTION_GATE",
      decision: "ALLOW",
      reason: `Hallazgo promovido con aprobación verificada (${createdEntry.approvalId} por ${approver})`,
      details: {
        memoryEntryId: createdEntry.id,
        approvalId: createdEntry.approvalId,
        approvedBy: approver,
        category: createdEntry.category
      }
    });

    return markStoreAuthorizedMemory(structuredClone(createdEntry));
  }

  async saveCheckpoint(checkpoint: ContextCheckpoint): Promise<void> {
    // M-3: Sanea decisiones y verificación contra el estado real de Store antes de validar y persistir
    const sanitized = this.sanitizeAndAuthorizeCheckpoint(redactDeep(checkpoint));
    const valid = validateCheckpoint(sanitized);
    if (!valid.valid) {
      throw new Error(`Checkpoint inválido: ${valid.reason}`);
    }

    const p = this.queue.then(async () => {
      const cpFile = await this.resolveCheckpointFile(`${sanitized.id}.json`);
      const latestFile = await this.resolveCheckpointFile(`latest-${sanitized.missionId}.json`);
      const payload = JSON.stringify(sanitized, null, 2);

      // Escribir primero el archivo individual `<id>.json` y solo después actualizar `latest-<missionId>.json`
      await this.atomicWrite(cpFile, payload);
      await this.atomicWrite(latestFile, payload);

      if (this.data) {
        this.data.checkpoints = this.data.checkpoints || [];
        const existingIdx = this.data.checkpoints.findIndex(c => c.id === sanitized.id);
        if (existingIdx >= 0) {
          this.data.checkpoints[existingIdx] = sanitized;
        } else {
          this.data.checkpoints.push(sanitized);
        }
        this.data.checkpoints = this.data.checkpoints.slice(-50);
        this.event(this.data, "checkpoint.saved", `Checkpoint guardado para misión: ${sanitized.missionObjective.slice(0, 80)}`);
        await this.save();
      }
    });

    this.queue = p.catch(() => {});
    await p;
  }

  private async readRawLatestCheckpointFromDisk(missionId: string): Promise<ContextCheckpoint | null> {
    if (!isSafeIdentifier(missionId)) return null;
    try {
      const latestFile = await this.resolveCheckpointFile(`latest-${missionId}.json`);
      const raw = await fs.readFile(latestFile, "utf8");
      const parsed = JSON.parse(raw) as ContextCheckpoint;
      if (parsed && typeof parsed === "object" && parsed.missionId === missionId && isSafeIdentifier(parsed.id)) {
        return parsed;
      }
    } catch {
      // Fallback a memoria si no existe en disco
    }
    if (this.data?.checkpoints) {
      const matches = this.data.checkpoints
        .filter(c => c.missionId === missionId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      if (matches.length > 0) return structuredClone(matches[0]);
    }
    return null;
  }

  async getLatestCheckpoint(missionId: string): Promise<ContextCheckpoint | null> {
    if (!isSafeIdentifier(missionId)) {
      throw new Error("Identificador de misión inválido");
    }

    try {
      const latestFile = await this.resolveCheckpointFile(`latest-${missionId}.json`);
      const raw = await fs.readFile(latestFile, "utf8");
      const parsed = JSON.parse(raw) as ContextCheckpoint;
      const sanitized = this.sanitizeAndAuthorizeCheckpoint(parsed);
      if (validateCheckpoint(sanitized).valid && sanitized.missionId === missionId) {
        return sanitized;
      }
    } catch {
      // Fallback a memoria si el archivo aún no existe
    }

    if (this.data?.checkpoints) {
      const matches = this.data.checkpoints
        .filter(c => c.missionId === missionId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      if (matches.length > 0) {
        return this.sanitizeAndAuthorizeCheckpoint(structuredClone(matches[0]));
      }
    }
    return null;
  }

  async getCheckpoint(checkpointId: string): Promise<ContextCheckpoint | null> {
    if (!isSafeIdentifier(checkpointId)) {
      throw new Error("Identificador de checkpoint inválido");
    }

    try {
      const cpFile = await this.resolveCheckpointFile(`${checkpointId}.json`);
      const raw = await fs.readFile(cpFile, "utf8");
      const parsed = JSON.parse(raw) as ContextCheckpoint;
      const sanitized = this.sanitizeAndAuthorizeCheckpoint(parsed);
      if (validateCheckpoint(sanitized).valid && sanitized.id === checkpointId) {
        return sanitized;
      }
    } catch {
      // Fallback a memoria
    }

    if (this.data?.checkpoints) {
      const found = this.data.checkpoints.find(c => c.id === checkpointId);
      if (found) return this.sanitizeAndAuthorizeCheckpoint(structuredClone(found));
    }
    return null;
  }

  async exportCheckpointMarkdown(checkpointId: string): Promise<string> {
    if (!isSafeIdentifier(checkpointId)) {
      throw new Error("Identificador de checkpoint inválido");
    }
    const cp = (await this.getCheckpoint(checkpointId)) ?? (await this.getLatestCheckpoint(checkpointId));
    if (!cp) throw new Error(`Checkpoint inexistente: ${checkpointId}`);
    const memory = await this.getApprovedMemory(cp.projectId);
    return formatHandoffMarkdown(cp, memory, this.getHandoffOptionsForCheckpoint(cp));
  }

  async exportCheckpointJson(checkpointId: string): Promise<string> {
    if (!isSafeIdentifier(checkpointId)) {
      throw new Error("Identificador de checkpoint inválido");
    }
    const cp = (await this.getCheckpoint(checkpointId)) ?? (await this.getLatestCheckpoint(checkpointId));
    if (!cp) throw new Error(`Checkpoint inexistente: ${checkpointId}`);
    const memory = await this.getApprovedMemory(cp.projectId);
    return formatHandoffJson(cp, memory, this.getHandoffOptionsForCheckpoint(cp));
  }

  async createCheckpointForMission(
    missionId: string,
    options?: {
      baseGitSha?: string | null;
      headGitSha?: string | null;
      testResults?: CheckpointTestResult[];
      modifiedFiles?: string[];
      verificationPassed?: boolean | null;
      gitRunner?: GitRunner;
    }
  ): Promise<ContextCheckpoint> {
    if (!isSafeIdentifier(missionId)) {
      throw new Error("Identificador de misión inválido");
    }
    const snap = this.snapshot();
    const mission = snap.missions.find(m => m.id === missionId);
    if (!mission) throw new Error(`Misión inexistente: ${missionId}`);
    const project = snap.projects.find(p => p.id === mission.projectId);
    if (!project) throw new Error(`Proyecto inexistente: ${mission.projectId}`);

    const prevCp = await this.readRawLatestCheckpointFromDisk(missionId);

    // M-2: Inspeccionar el workspace real perteneciente al proyecto de la misión (no this.workspace)
    const wsCheck = await validateProjectWorkspace(project.workspace);
    const git = wsCheck.valid
      ? await inspectGitState(wsCheck.resolvedPath, options?.gitRunner)
      : { baseGitSha: null, headGitSha: null, clean: null, modifiedFiles: [], untrackedFiles: [] };

    // M-3 (Sección 2): Impedir que parámetros externos sobrescriban un SHA real o el estado real de inspectGitState.
    const effectiveHeadSha = git.headGitSha !== null ? git.headGitSha : (options?.headGitSha ?? prevCp?.headGitSha ?? null);
    const effectiveBaseSha = prevCp?.baseGitSha ?? options?.baseGitSha ?? git.baseGitSha ?? effectiveHeadSha;
    const effectiveModifiedFiles =
      git.clean !== null && git.modifiedFiles.length > 0
        ? git.modifiedFiles
        : git.clean === true && !options?.modifiedFiles
          ? []
          : (options?.modifiedFiles ?? git.modifiedFiles);
    const effectiveClean =
      git.clean !== null
        ? git.clean && effectiveModifiedFiles.length === 0 && git.untrackedFiles.length === 0
        : null;

    const cp = buildCheckpointFromState(snap, missionId, {
      previousCheckpointId: prevCp?.id ?? null,
      baseGitSha: effectiveBaseSha,
      headGitSha: effectiveHeadSha,
      modifiedFiles: effectiveModifiedFiles,
      testResults: options?.testResults,
      workspaceStatus: {
        clean: effectiveClean,
        untrackedFiles: git.untrackedFiles,
        modifiedFiles: effectiveModifiedFiles
      },
      verificationPassed: options?.verificationPassed
    });

    const authorizedCp = this.sanitizeAndAuthorizeCheckpoint(cp);
    await this.saveCheckpoint(authorizedCp);
    return authorizedCp;
  }

  async verifySecurityAuditIntegrity(): Promise<AuditTrailVerification> {
    return this.securityAudit.verifyIntegrity();
  }

  async getSecurityAuditRecords(filter?: { missionId?: string; taskId?: string }): Promise<SecurityAuditRecord[]> {
    return this.securityAudit.getRecords(filter);
  }
}

export { Store as PersistentMemoryStore };
