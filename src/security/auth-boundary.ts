/**
 * GROS-20: Frontera de autenticación y autorización humana (Human-in-the-loop).
 *
 * Garantiza que ninguna IA, agente, conector o entrada HTTP no autenticada
 * pueda auto-aprobar solicitudes ni fabricar identidades humanas.
 *
 * Alcance acotado:
 * Implementa una autenticación de operador mediante token de sesión/cabecera
 * sin introducir sistemas de base de datos de usuarios pesados que excedan el sprint.
 * Si no se proporciona un token válido, el sistema responde bajo política de
 * fallo seguro (401/403) manteniendo las solicitudes en estado `pending`.
 */

import type { IncomingMessage } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { isDisallowedHumanIdentity, isSafeIdentifier } from "../handoff.ts";
import type { ApprovalRequest } from "../contracts/common.ts";
import { redactSecrets } from "../adapters/redaction.ts";

function safeCompareTokens(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf8").digest();
  const hashB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(hashA, hashB);
}

export interface OperatorAuthResult {
  readonly authenticated: boolean;
  readonly identity: string | null;
  readonly reason: string | null;
  readonly statusCode: 200 | 401 | 403;
}

export class AuthBoundary {
  /**
   * Determina si una identidad dada no califica como operador humano legítimo.
   */
  static isDisallowedIdentity(identity: string, agentIds?: string[]): boolean {
    return isDisallowedHumanIdentity(identity, agentIds);
  }

  /**
   * Autentica una solicitud HTTP entrante como procedente de un operador humano legítimo.
   *
   * Verifica:
   * 1. Cabecera `X-Grossie-Operator-Token` o `Authorization: Bearer <token>`.
   * 2. Comparación segura contra el token configurado (`GROSSIE_OPERATOR_TOKEN` o provisto).
   * 3. Validación estricta de la identidad del operador (rechaza modelos, agentes y nombres reservados).
   */
  static authenticateRequest(
    req: IncomingMessage,
    configuredToken = process.env.GROSSIE_OPERATOR_TOKEN
  ): OperatorAuthResult {
    // 1. Extraer token de autenticación
    const headerToken = req.headers["x-grossie-operator-token"];
    const authHeader = req.headers.authorization;
    let presentedToken = "";

    if (typeof headerToken === "string" && headerToken.trim()) {
      presentedToken = headerToken.trim();
    } else if (typeof authHeader === "string" && authHeader.toLowerCase().startsWith("bearer ")) {
      presentedToken = authHeader.slice(7).trim();
    }

    // 2. Extraer identidad declarada
    const rawIdentity = req.headers["x-grossie-operator-identity"];
    const declaredIdentity = typeof rawIdentity === "string" ? rawIdentity.trim() : "";

    // Si no hay token configurado en el entorno, opera en fallo seguro cerrado (403)
    if (!configuredToken) {
      return {
        authenticated: false,
        identity: null,
        reason: "Fallo seguro: GROSSIE_OPERATOR_TOKEN no configurado en el servidor. Todas las resoluciones humanas permanecen bloqueadas en pending",
        statusCode: 403
      };
    }

    // Si no se presentó token
    if (!presentedToken) {
      return {
        authenticated: false,
        identity: null,
        reason: "Credencial ausente: se requiere cabecera X-Grossie-Operator-Token o Authorization: Bearer",
        statusCode: 401
      };
    }

    // Validación del token con comparación segura contra timing-attacks (m-1)
    if (!safeCompareTokens(presentedToken, configuredToken)) {
      return {
        authenticated: false,
        identity: null,
        reason: "Token de operador inválido o no reconocido",
        statusCode: 403
      };
    }

    // Validación de identidad humana
    if (!declaredIdentity || declaredIdentity.length < 3 || declaredIdentity.length > 80) {
      return {
        authenticated: false,
        identity: null,
        reason: "Identidad de operador humana no indicada o longitud inválida (3-80 caracteres)",
        statusCode: 403
      };
    }

    if (isDisallowedHumanIdentity(declaredIdentity)) {
      return {
        authenticated: false,
        identity: null,
        reason: `La identidad '${redactSecrets(declaredIdentity)}' corresponde a un agente, proveedor o identidad de sistema reservada. Se prohíbe auto-aprobación por modelos`,
        statusCode: 403
      };
    }

    return {
      authenticated: true,
      identity: declaredIdentity,
      reason: null,
      statusCode: 200
    };
  }

  /**
   * Valida la legitimidad de una solicitud de aprobación resuelta.
   * Impide que una aprobación fabricada en un JSON externo se considere aprobada.
   */
  static verifyApproval(
    approval: ApprovalRequest,
    expectedApprover: string
  ): { valid: boolean; reason: string | null } {
    if (!approval || typeof approval !== "object") {
      return { valid: false, reason: "Objeto de aprobación inválido" };
    }
    if (approval.status !== "approved") {
      return { valid: false, reason: `La aprobación no está resuelta como approved (estado actual: ${approval.status})` };
    }
    if (!approval.resolvedAt || isNaN(Date.parse(approval.resolvedAt))) {
      return { valid: false, reason: "Fecha de resolución (resolvedAt) ausente o inválida" };
    }
    if (!approval.resolvedBy || approval.resolvedBy.trim() !== expectedApprover.trim()) {
      return { valid: false, reason: "La identidad que resolvió la aprobación no coincide con la esperada" };
    }
    if (isDisallowedHumanIdentity(approval.resolvedBy)) {
      return { valid: false, reason: "El resolutor de la aprobación no es una identidad humana válida" };
    }
    if (!isSafeIdentifier(approval.id) || !isSafeIdentifier(approval.taskId)) {
      return { valid: false, reason: "Identificadores de aprobación o tarea malformados" };
    }
    return { valid: true, reason: null };
  }
}
