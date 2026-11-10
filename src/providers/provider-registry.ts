import type { ProviderId, QuotaSnapshot, ProviderHealth } from "../contracts/index.ts";
import type { ProviderAdapter } from "../contracts/provider.ts";
import { createUnknownQuota } from "../contracts/validators.ts";
import { CodexAdapter } from "../adapters/codex.ts";
import { OpenCodeAdapter } from "../adapters/opencode.ts";
import type { Store } from "../store.ts";

/**
 * Estado unificado y auditable de un proveedor de modelos.
 * Cumple con la directriz estricta de GROS-18:
 * - Cero métricas inventadas: nada de porcentajes ficticios ni contadores falsos de tokens.
 * - Cero APIs privadas o extracción no autorizada de credenciales.
 * - Distinción explícita entre cuota verificada y desconocida (N/D).
 */
export interface UnifiedProviderStatus {
  providerId: ProviderId;
  displayName: string;
  installed: boolean;
  version: string | null;
  cliState: "missing" | "blocked" | "unsupported" | "executable" | null;
  authenticated: boolean | null;
  availability: "available" | "unavailable" | "unknown";
  quota: {
    status: "available" | "low" | "exhausted" | "unknown";
    confidence: "real" | "estimated" | "unknown";
    remaining: number | null;
    limit: number | null;
    unit: string | null;
    resetAt: string | null;
    source: string | null;
    displayText: string;
    sampledAt: string;
  };
  supportedModels: Array<{
    id: string;
    displayName: string;
    capabilities: string[];
    costTier: "free-local" | "low" | "medium" | "high";
    available: boolean;
  }>;
  effectiveModelsObserved: string[];
  message: string;
  checkedAt: string;
}

export interface ProviderRegistryOptions {
  codexAdapter?: ProviderAdapter;
  openCodeAdapter?: ProviderAdapter;
  ttlMs?: number;
  store?: Store;
}

const DEFAULT_TTL_MS = 10_000;

export class ProviderRegistry {
  private readonly codexAdapter: ProviderAdapter;
  private readonly openCodeAdapter: ProviderAdapter;
  private readonly ttlMs: number;
  private readonly store?: Store;

  private cache: {
    timestamp: number;
    statuses: Record<string, UnifiedProviderStatus>;
  } | null = null;

  constructor(options: ProviderRegistryOptions = {}) {
    this.codexAdapter = options.codexAdapter ?? new CodexAdapter();
    this.openCodeAdapter = options.openCodeAdapter ?? new OpenCodeAdapter();
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.store = options.store;
  }

  /**
   * Modifica o inyecta adaptadores para entornos de prueba sintética.
   */
  static createSynthetic(params: {
    codex?: ProviderAdapter;
    opencode?: ProviderAdapter;
    store?: Store;
    ttlMs?: number;
  }): ProviderRegistry {
    return new ProviderRegistry({
      codexAdapter: params.codex,
      openCodeAdapter: params.opencode,
      store: params.store,
      ttlMs: params.ttlMs ?? 0 // 0 para forzar actualización inmediata en tests
    });
  }

  /**
   * Determina la disponibilidad de un proveedor combinando presencia del ejecutable,
   * permisos de ejecución y autenticación efectiva.
   */
  private computeAvailability(
    health: ProviderHealth,
    quota: QuotaSnapshot
  ): "available" | "unavailable" | "unknown" {
    if (!health.installed) return "unavailable";
    if (health.cliState === "missing" || health.cliState === "blocked" || health.cliState === "unsupported") {
      return "unavailable";
    }
    if (health.authenticated === false) return "unavailable";
    if (quota.status === "exhausted") return "unavailable";

    if (health.authenticated === true && health.cliState === "executable") {
      return "available";
    }

    return "unknown";
  }

  /**
   * Obtiene modelos efectivos observados en tareas completadas desde el Store.
   */
  private getObservedModels(providerId: ProviderId): string[] {
    if (!this.store) return [];
    try {
      const snap = this.store.snapshot();
      const models = new Set<string>();
      for (const t of snap.tasks) {
        if (t.engine === providerId && t.effectiveModel) {
          models.add(t.effectiveModel);
        }
      }
      return Array.from(models);
    } catch {
      return [];
    }
  }

  /**
   * Consulta el estado de un adaptador individual y normaliza sus métricas.
   */
  private async evaluateAdapter(
    providerId: "codex" | "opencode",
    adapter: ProviderAdapter
  ): Promise<UnifiedProviderStatus> {
    const checkedAt = new Date().toISOString();
    let health: ProviderHealth;
    let quota: QuotaSnapshot;

    try {
      [health, quota] = await Promise.all([
        adapter.health(),
        adapter.quota()
      ]);
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      health = {
        providerId,
        installed: false,
        authenticated: null,
        version: null,
        cliState: "missing",
        message: `Error al consultar el adaptador: ${errorMsg}`,
        checkedAt
      };
      quota = createUnknownQuota(providerId, checkedAt);
    }

    const availability = this.computeAvailability(health, quota);

    const isQuotaKnown = quota.confidence === "real" && quota.remaining !== null;
    const quotaDisplayText = isQuotaKnown
      ? `${quota.remaining} ${quota.unit ?? "solicitudes"}`
      : "N/D";

    const supportedModels = providerId === "codex"
      ? [
          {
            id: "gpt-5-codex",
            displayName: "GPT-5 Codex",
            capabilities: ["architecture", "implementation", "scout", "review"],
            costTier: "high" as const,
            available: availability === "available"
          }
        ]
      : [
          {
            id: "glm-5.3-flash-free",
            displayName: "GLM 5.3 Flash (Gratuito)",
            capabilities: ["implementation", "scout"],
            costTier: "free-local" as const,
            available: availability === "available"
          },
          {
            id: "free-fast",
            displayName: "OpenCode Free Fast",
            capabilities: ["fast-classification", "implementation"],
            costTier: "free-local" as const,
            available: availability === "available"
          }
        ];

    const effectiveModelsObserved = this.getObservedModels(providerId);

    const displayName = providerId === "codex" ? "Codex CLI / OpenAI" : "OpenCode CLI";

    return {
      providerId,
      displayName,
      installed: Boolean(health.installed),
      version: health.version ?? null,
      cliState: health.cliState ?? (health.installed ? "executable" : "missing"),
      authenticated: health.authenticated,
      availability,
      quota: {
        status: quota.status,
        confidence: quota.confidence,
        remaining: isQuotaKnown ? quota.remaining : null,
        limit: isQuotaKnown ? quota.limit : null,
        unit: isQuotaKnown ? quota.unit : null,
        resetAt: isQuotaKnown ? quota.resetAt : null,
        source: isQuotaKnown ? quota.source : null,
        displayText: quotaDisplayText,
        sampledAt: quota.sampledAt || checkedAt
      },
      supportedModels,
      effectiveModelsObserved,
      message: health.message,
      checkedAt
    };
  }

  /**
   * Devuelve el estado de todos los proveedores conocidos, aplicando caché con TTL
   * para evitar tormentas de procesos al consultar frecuentemente desde el panel.
   */
  async getAllStatuses(options?: { forceRefresh?: boolean }): Promise<Record<string, UnifiedProviderStatus>> {
    const now = Date.now();
    if (!options?.forceRefresh && this.cache && now - this.cache.timestamp < this.ttlMs) {
      return this.cache.statuses;
    }

    const [codexStatus, openCodeStatus] = await Promise.all([
      this.evaluateAdapter("codex", this.codexAdapter),
      this.evaluateAdapter("opencode", this.openCodeAdapter)
    ]);

    const checkedAt = new Date().toISOString();
    const manualStatus: UnifiedProviderStatus = {
      providerId: "manual",
      displayName: "Traspaso Manual / Operador",
      installed: true,
      version: "humano",
      cliState: "executable",
      authenticated: true,
      availability: "available",
      quota: {
        status: "available",
        confidence: "unknown",
        remaining: null,
        limit: null,
        unit: null,
        resetAt: null,
        source: null,
        displayText: "N/D (Humano)",
        sampledAt: checkedAt
      },
      supportedModels: [],
      effectiveModelsObserved: [],
      message: "Canal interactivo humano-en-el-bucle",
      checkedAt
    };

    const googleStatus: UnifiedProviderStatus = {
      providerId: "google-gemini",
      displayName: "Google Gemini / Antigravity",
      installed: false,
      version: null,
      cliState: "missing",
      authenticated: null,
      availability: "unavailable",
      quota: {
        status: "unknown",
        confidence: "unknown",
        remaining: null,
        limit: null,
        unit: null,
        resetAt: null,
        source: null,
        displayText: "N/D",
        sampledAt: checkedAt
      },
      supportedModels: [],
      effectiveModelsObserved: [],
      message: "Conector no integrado en v0.1",
      checkedAt
    };

    const statuses: Record<string, UnifiedProviderStatus> = {
      codex: codexStatus,
      opencode: openCodeStatus,
      manual: manualStatus,
      "google-gemini": googleStatus
    };

    this.cache = { timestamp: now, statuses };
    return statuses;
  }

  /**
   * Obtiene el estado de un proveedor específico.
   */
  async getProviderStatus(providerId: ProviderId, options?: { forceRefresh?: boolean }): Promise<UnifiedProviderStatus | null> {
    const statuses = await this.getAllStatuses(options);
    return statuses[providerId] ?? null;
  }
}
