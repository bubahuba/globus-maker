/** Ensure processor callbacks use an absolute URL (httpx requires http/https). */
export function normalizeApiCallbackOrigin(origin: string): string {
  const trimmed = origin.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (!/^https?:\/\//i.test(trimmed)) {
    return `http://${trimmed}`;
  }
  return trimmed;
}

export function isLocalProcessorUrl(processorUrl: string | undefined): boolean {
  const base = (processorUrl ?? "").trim().replace(/\/+$/, "");
  if (!base) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(base);
}

/**
 * Origin the remote processor uses for PATCH progress and PUT previews/zip.
 * Returns undefined when callbacks are disabled (`API_CALLBACK_ORIGIN=` / `none`).
 */
export function resolveCallbackOriginForJob(
  env: Env,
  requestOrigin: string,
): string | undefined {
  const configured = env.API_CALLBACK_ORIGIN;
  if (configured !== undefined && configured.trim() === "") {
    return undefined;
  }
  if (configured && /^(none|off)$/i.test(configured.trim())) {
    return undefined;
  }
  if (configured?.trim()) {
    const normalized = normalizeApiCallbackOrigin(configured);
    return normalized || undefined;
  }
  const fallback = normalizeApiCallbackOrigin(requestOrigin);
  return fallback || undefined;
}

export interface Env {
  ASSETS: Fetcher;
  ARTIFACTS?: R2Bucket;
  PROCESSOR_URL?: string;
  /** Origin reachable from the processor (e.g. host.docker.internal in local Docker). */
  API_CALLBACK_ORIGIN?: string;
  /**
   * Monitor site origin hosting PHP globe-preview archive APIs
   * (`/globe-preview/list.php`, `save.php`, static JPEGs). Default https://rgb.sk.
   */
  MONITOR_ORIGIN?: string;

  /** sandbox | live */
  PAYPAL_MODE?: string;
  /** Prefer these; USER_PAYPAL / PASS_PAYPAL are aliases. */
  PAYPAL_CLIENT_ID?: string;
  PAYPAL_CLIENT_SECRET?: string;
  USER_PAYPAL?: string;
  PASS_PAYPAL?: string;
  PAYPAL_CURRENCY?: string;

  /**
   * When `on`, globe downloads skip PayPal (map downloads were already free).
   * Toggle via root `.env` / `.dev.vars` / wrangler `vars` — no redeploy of secrets needed.
   */
  FREE_MODE?: string;
}

/** True when `FREE_MODE=on` (case-insensitive). Any other value keeps PayPal gating. */
export function isFreeMode(env: Env): boolean {
  return (env.FREE_MODE ?? "").trim().toLowerCase() === "on";
}
