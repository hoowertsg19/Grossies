/**
 * GROS-15: Inspector de cambios (Diff Inspector).
 *
 * Responsabilidades:
 * 1. Inspeccionar cambios dentro de un worktree antes de cualquier integración.
 * 2. Detectar archivos añadidos, modificados, eliminados y no rastreados.
 * 3. Identificar escapes de ruta, symlinks maliciosos y archivos sensibles.
 * 4. Aplicar límites de tamaño (DoS / buffer exhaustion).
 * 5. Generar diff unificado verificable y calcular su hash SHA-256 criptográfico.
 * 6. Suministrar evidencia para invalidar aprobaciones si el diff cambia.
 */

import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { SecurityAuditLogger } from "../security/audit-logger.ts";
import { redactSecrets } from "../adapters/redaction.ts";
import { runGitCommand } from "./worktree-manager.ts";
import type { DiffChangeType, DiffEntry, VerifiedDiffReport } from "./types.ts";

export const DEFAULT_MAX_DIFF_BYTES = 500_000; // 500 KB
export const DEFAULT_MAX_DIFF_FILES = 100;

const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])\.env(?:\.[a-zA-Z0-9._-]+)?$/i,
  /(?:^|[\\/])[^\\/]*(?:secret|credential)[^\\/]*$/i,
  /\.(?:pem|key|pfx|p12|kdbx)$/i,
  /(?:^|[\\/])id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /(?:^|[\\/])[^\\/]*auth\.json$/i,
  /(?:^|[\\/])\.(?:npmrc|netrc|pypirc)$/i,
  /(?:^|[\\/])\.(?:ssh|gnupg|aws|azure|kube|git[\\/]hooks)(?:[\\/]|$)/i
];

export interface DiffInspectorOptions {
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly auditLogger?: SecurityAuditLogger;
}

export class DiffInspector {
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly auditLogger?: SecurityAuditLogger;

  constructor(options: DiffInspectorOptions = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_DIFF_BYTES;
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_DIFF_FILES;
    this.auditLogger = options.auditLogger;
  }

  /**
   * Inspecciona exhaustivamente el worktree en busca de cambios y genera el reporte verificado.
   */
  async inspectWorktree(
    worktreePath: string,
    worktreeId = "unknown-worktree"
  ): Promise<VerifiedDiffReport> {
    const normWorktree = resolve(worktreePath);

    // 1. Obtener status de Git (porcelain v1 incluyendo untracked -uall)
    const statusRes = await runGitCommand(["status", "--porcelain=v1", "-uall"], normWorktree);
    if (!statusRes.ok) {
      throw new Error(`Fallo al inspeccionar git status en worktree: ${statusRes.stderr || statusRes.stdout}`);
    }

    // 2. Obtener SHA actual (HEAD)
    const revHead = await runGitCommand(["rev-parse", "HEAD"], normWorktree);
    const headSha = revHead.ok ? revHead.stdout.trim() : null;

    // 3. Obtener base SHA del worktree desde su marcador .grossie-worktree.json
    let baseSha = headSha ?? "unknown";
    try {
      const markerRaw = await fs.readFile(join(normWorktree, ".grossie-worktree.json"), "utf8");
      const meta = JSON.parse(markerRaw) as { baseSha?: string };
      if (meta.baseSha) baseSha = meta.baseSha;
    } catch { /* ignore */ }

    const lines = statusRes.stdout.split(/\r?\n/).filter(l => l.trim().length > 0);
    const files: DiffEntry[] = [];
    const reasons: string[] = [];
    let hasDangerousFiles = false;
    let totalBytes = 0;

    for (const line of lines) {
      if (line.length < 4) continue;
      const statusCode = line.slice(0, 2);
      let rawFilePath = line.slice(3).trim();

      // Desescapar nombres de archivo si Git los entrecomilla
      if (rawFilePath.startsWith('"') && rawFilePath.endsWith('"')) {
        rawFilePath = rawFilePath.slice(1, -1).replace(/\\"/g, '"');
      }

      // Ignorar archivos internos del sistema de Grossie
      if (
        rawFilePath === ".grossie-worktree.json" ||
        rawFilePath === "worktree.lock.json"
      ) {
        continue;
      }

      // Clasificación del cambio
      let changeType: DiffChangeType = "modified";
      if (statusCode === "??" || statusCode === "A " || statusCode === "AM") {
        changeType = statusCode === "??" ? "untracked" : "added";
      } else if (statusCode === " D" || statusCode === "D ") {
        changeType = "deleted";
      } else if (statusCode === " M" || statusCode === "M ") {
        changeType = "modified";
      }

      const fullPath = join(normWorktree, rawFilePath);
      const rel = relative(normWorktree, fullPath);

      // Verificación 1: Escape de workspace o path traversal
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
        hasDangerousFiles = true;
        reasons.push(`Escape de directorio o traversal detectado: ${rawFilePath}`);
      }

      // Verificación 2: Archivo sensible (secretos, credenciales)
      for (const pattern of SENSITIVE_FILE_PATTERNS) {
        if (pattern.test(rawFilePath)) {
          hasDangerousFiles = true;
          reasons.push(`Archivo sensible o credencial detectada: ${redactSecrets(rawFilePath)}`);
        }
      }

      // Verificación 3: Symlinks y junctions
      let isSymlink = false;
      let fileBytes = 0;

      if (changeType !== "deleted") {
        try {
          const lstat = await fs.lstat(fullPath);
          if (lstat.isSymbolicLink()) {
            isSymlink = true;
            hasDangerousFiles = true;
            reasons.push(`Enlace simbólico detectado en worktree: ${rawFilePath}`);
          }
          fileBytes = lstat.size;
        } catch {
          // Archivo posiblemente eliminado entre status y lstat
        }
      }

      totalBytes += fileBytes;
      files.push({
        path: rawFilePath.replace(/\\/g, "/"),
        type: changeType,
        bytes: fileBytes,
        isSymlink
      });
    }

    // Verificación 4: Límites de tamaño (anti-DoS)
    if (files.length > this.maxFiles) {
      hasDangerousFiles = true;
      reasons.push(`Número de archivos modificados (${files.length}) excede el límite máximo permitido (${this.maxFiles})`);
    }

    if (totalBytes > this.maxBytes) {
      hasDangerousFiles = true;
      reasons.push(`Tamaño total de cambios (${totalBytes} bytes) excede el presupuesto máximo (${this.maxBytes} bytes)`);
    }

    // 4. Capturar unified diff de Git
    const gitDiffRes = await runGitCommand(["diff", "HEAD", "--", "."], normWorktree);
    let diffText = gitDiffRes.stdout || "";

    // Para archivos untracked, generar su representación unificada en el diffText
    for (const f of files.filter(f => f.type === "untracked")) {
      const fullPath = join(normWorktree, f.path);
      try {
        const content = await fs.readFile(fullPath, "utf8");
        const header = `diff --git a/${f.path} b/${f.path}\nnew file mode 100644\n--- /dev/null\n+++ b/${f.path}\n`;
        const diffLines = content.split(/\r?\n/).map(l => `+${l}`).join("\n");
        diffText += `\n${header}@@ -0,0 +1,${diffLines.length} @@\n${diffLines}\n`;
      } catch { /* archivo binario o no legible */ }
    }

    // 5. Cálculo determinista de hash SHA-256 de los cambios
    // Normalizamos el contenido para que sea idéntico independientemente de CRLF vs LF
    const normalizedDiff = diffText.replace(/\r\n/g, "\n");
    const canonicalPayload = [
      files.map(f => `${f.type}:${f.path}:${f.bytes}:${f.isSymlink ? "1" : "0"}`).sort().join("\n"),
      "---DIFF-PAYLOAD---",
      normalizedDiff
    ].join("\n");

    const diffHash = createHash("sha256").update(canonicalPayload, "utf8").digest("hex");
    const clean = files.length === 0;

    const report: VerifiedDiffReport = {
      worktreeId,
      baseSha,
      headSha,
      files,
      totalFiles: files.length,
      totalBytes,
      diffText: normalizedDiff,
      diffHash,
      clean,
      hasDangerousFiles,
      reasons
    };

    if (this.auditLogger && !clean) {
      void this.auditLogger.logEvent({
        missionId: "worktree-inspect",
        taskId: worktreeId,
        providerId: "system",
        action: "workspace.write",
        policyApplied: "VERIFY_DIFF_HASH",
        decision: hasDangerousFiles ? "DENY" : "ALLOW",
        reason: hasDangerousFiles
          ? `Diff peligroso detectado: ${reasons.join(", ")}`
          : `Diff verificado limpiamente (${files.length} archivos, hash: ${diffHash.slice(0, 12)})`,
        details: {
          diffHash,
          filesCount: files.length,
          totalBytes,
          hasDangerousFiles
        }
      });
    }

    return report;
  }
}
