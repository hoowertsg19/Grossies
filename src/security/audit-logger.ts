/**
 * GROS-20: Registro de auditoría de seguridad persistente y resistente a manipulaciones (tamper-evident).
 *
 * Utiliza una cadena de hashes criptográficos SHA-256 (hash chain) donde cada registro
 * depende estrictamente del hash del registro anterior. Cualquier alteración, eliminación
 * o reordenamiento de registros en disco es detectable matemáticamente.
 *
 * Distinción de seguridad:
 * "Tamper-evident" (resistente y detectable ante alteraciones) no equivale a "inmutabilidad
 * absoluta de hardware (WORM)" en sistemas locales donde el usuario del SO controla el disco.
 * Sin embargo, garantiza trazabilidad no repudiable dentro del modelo de amenazas de Grossie.
 */

import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderId } from "../contracts/common.ts";
import { redactDeep, redactSecrets } from "../adapters/redaction.ts";
import type { PolicyDecision, SecurityActionKind } from "./policy-engine.ts";

export const GENESIS_HASH = "0".repeat(64);

export interface SecurityAuditRecord {
  readonly id: string;
  readonly sequence: number;
  readonly timestamp: string;
  readonly missionId: string;
  readonly taskId: string;
  readonly runId: string;
  readonly providerId: ProviderId;
  readonly requestedModel: string | null;
  readonly action: SecurityActionKind;
  readonly policyApplied: string;
  readonly decision: PolicyDecision;
  readonly reason: string;
  readonly details: Record<string, unknown>;
  readonly previousHash: string;
  readonly hash: string;
}

export function computeRecordHash(record: Omit<SecurityAuditRecord, "hash">): string {
  const payload = [
    record.previousHash,
    record.sequence.toString(),
    record.timestamp,
    record.id,
    record.missionId,
    record.taskId,
    record.runId,
    record.providerId,
    record.requestedModel ?? "",
    record.action,
    record.policyApplied,
    record.decision,
    record.reason,
    JSON.stringify(record.details)
  ].join("|");
  return createHash("sha256").update(payload, "utf8").digest("hex");
}

export interface AuditTrailVerification {
  readonly valid: boolean;
  readonly compromisedAtSequence?: number;
  readonly reason?: string;
}

export function verifyAuditTrail(records: readonly SecurityAuditRecord[]): AuditTrailVerification {
  if (records.length === 0) return { valid: true };

  let expectedPrevHash = GENESIS_HASH;
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    if (r.sequence !== i + 1) {
      return {
        valid: false,
        compromisedAtSequence: r.sequence,
        reason: `Secuencia rota: esperado ${i + 1}, recibido ${r.sequence}`
      };
    }
    if (r.previousHash !== expectedPrevHash) {
      return {
        valid: false,
        compromisedAtSequence: r.sequence,
        reason: `Hash previo no coincide en secuencia ${r.sequence}`
      };
    }
    const computed = computeRecordHash(r);
    if (computed !== r.hash) {
      return {
        valid: false,
        compromisedAtSequence: r.sequence,
        reason: `Firma de hash alterada en registro de secuencia ${r.sequence}`
      };
    }
    expectedPrevHash = r.hash;
  }
  return { valid: true };
}

export class SecurityAuditLogger {
  private readonly logFile: string | null;
  private queue = Promise.resolve();
  private lastHash = GENESIS_HASH;
  private lastSequence = 0;
  private readonly inMemoryRecords: SecurityAuditRecord[] = [];

  constructor(options: { storageDir?: string | null } = {}) {
    this.logFile = options.storageDir ? join(options.storageDir, "security-audit.jsonl") : null;
  }

  async init(): Promise<void> {
    if (!this.logFile) return;
    try {
      const content = await readFile(this.logFile, "utf8");
      const lines = content.split(/\r?\n/).filter(l => l.trim().length > 0);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as SecurityAuditRecord;
          if (parsed && typeof parsed.hash === "string") {
            this.inMemoryRecords.push(parsed);
            this.lastHash = parsed.hash;
            this.lastSequence = parsed.sequence;
          }
        } catch {
          // Línea corrupta
        }
      }
    } catch {
      // Archivo aún no existe
    }
  }

  async logEvent(params: {
    missionId: string;
    taskId: string;
    runId?: string;
    providerId: ProviderId;
    requestedModel?: string | null;
    action: SecurityActionKind;
    policyApplied: string;
    decision: PolicyDecision;
    reason: string;
    details?: Record<string, unknown>;
  }): Promise<SecurityAuditRecord> {
    const p = this.queue.then(async () => {
      const sequence = this.lastSequence + 1;
      const timestamp = new Date().toISOString();
      const id = randomUUID();
      const safeDetails = redactDeep(params.details ?? {});
      const safeReason = redactSecrets(params.reason);

      const candidate: Omit<SecurityAuditRecord, "hash"> = {
        id,
        sequence,
        timestamp,
        missionId: params.missionId,
        taskId: params.taskId,
        runId: params.runId || `run-anon-${sequence}`,
        providerId: params.providerId,
        requestedModel: params.requestedModel ?? null,
        action: params.action,
        policyApplied: params.policyApplied,
        decision: params.decision,
        reason: safeReason,
        details: safeDetails,
        previousHash: this.lastHash
      };

      const hash = computeRecordHash(candidate);
      const record: SecurityAuditRecord = { ...candidate, hash };

      this.inMemoryRecords.push(record);
      this.lastHash = hash;
      this.lastSequence = sequence;

      if (this.logFile) {
        await mkdir(join(this.logFile, ".."), { recursive: true });
        await appendFile(this.logFile, `${JSON.stringify(record)}\n`, "utf8");
      }

      return record;
    });

    this.queue = p.then(() => {}, () => {});
    return p;
  }

  async getRecords(filter?: { missionId?: string; taskId?: string }): Promise<SecurityAuditRecord[]> {
    await this.queue;
    let out = [...this.inMemoryRecords];
    if (filter?.missionId) out = out.filter(r => r.missionId === filter.missionId);
    if (filter?.taskId) out = out.filter(r => r.taskId === filter.taskId);
    return out;
  }

  async verifyIntegrity(): Promise<AuditTrailVerification> {
    await this.queue;
    return verifyAuditTrail(this.inMemoryRecords);
  }
}
