/**
 * Redacción de secretos para TODA salida observable del adaptador:
 * eventos emitidos, logs JSONL, mensajes de error y respuestas HTTP derivadas.
 *
 * Limitación conocida: la redacción por expresiones regulares es una defensa en
 * profundidad, no una garantía. Formatos de secreto desconocidos pueden escapar.
 * Por eso además se filtra el entorno del proceso hijo (ver process-utils.ts).
 */

const TOKEN_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\brk-[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9_]{12,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{12,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi
];

/**
 * Pares clave/valor sensibles. Cubre `key=value`, `key: value`, `"key":"value"`,
 * `'key': 'value'` y JSON escapado (`\"key\":\"value\"`).
 */
const KEY_VALUE_PATTERN =
  /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|authorization)(?:\\?["'])?\s*[:=]\s*(?:\\?["'])?)((?:Bearer\s+)?[^\s"'\\,;}]+)/gi;

export function redactSecrets(input: string): string {
  if (!input) return "";
  let out = input;
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, "[REDACTED]");
  return out.replace(KEY_VALUE_PATTERN, "$1[REDACTED]");
}

/** Redacta en profundidad todos los strings de un valor serializable (eventos, errores). */
export function redactDeep<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value) as T;
  if (Array.isArray(value)) return value.map(item => redactDeep(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = redactDeep(item);
    return out as T;
  }
  return value;
}
