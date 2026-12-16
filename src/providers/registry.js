/**
 * Provider registry.
 *
 * Resolves a client-facing model alias to the provider that should handle
 * it, using a model-name → provider lookup table. Falls back to a
 * configured default provider when the alias isn't claimed.
 */
export class ProviderRegistry {
  /**
   * @param {Provider[]} providers
   * @param {string}     defaultProviderName
   */
  constructor(providers, defaultProviderName) {
    this.providers = providers;
    this.defaultProviderName = defaultProviderName;
    this.byName = new Map(providers.map((p) => [p.name, p]));

    if (!this.byName.has(defaultProviderName)) {
      throw new Error(`Default provider "${defaultProviderName}" not found in registry`);
    }
  }

  /**
   * Look up the provider for a given model alias.
   *
   * Three tiers, so a broader provider never hijacks a name someone else owns:
   *   1. exact alias declared in `models` (CodeBuddy's CODECBUDDY_MODELS)
   *   2. provider `claimsModelExact()` — an upstream id spelled exactly
   *   3. provider `claimsModel()` — loose matching (case-insensitive, prefixes),
   *      but never for a string another provider declares as an alias in any
   *      case (otherwise `glm-5.3-flash` and `GLM-5.3-Flash` would silently
   *      switch upstream when Loomy's catalog is loaded).
   */
  resolveForModel(model) {
    for (const p of this.providers) {
      if (p.models && p.models.includes(model)) return p;
    }
    for (const p of this.providers) {
      if (typeof p.claimsModelExact === "function" && p.claimsModelExact(model)) return p;
    }

    const declared = new Set(
      this.providers.flatMap((p) => (p.models || []).map((m) => String(m).toLowerCase())),
    );
    const lower = String(model || "").toLowerCase();
    if (!declared.has(lower)) {
      for (const p of this.providers) {
        if (typeof p.claimsModel === "function" && p.claimsModel(model)) return p;
      }
    }

    return this.byName.get(this.defaultProviderName);
  }

  /** All providers, in registration order. */
  list() {
    return this.providers;
  }
}
