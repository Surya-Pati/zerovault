const rawBaseUrl = process.env.NEXT_PUBLIC_API_URL || "http://localhost:3001/api";
const cleanBaseUrl = rawBaseUrl.replace(/\/+$/, "");
export const API_URL = cleanBaseUrl.endsWith("/api") ? cleanBaseUrl : `${cleanBaseUrl}/api`;

let cachedCsrfToken: string | null = null;
let csrfInFlight: Promise<string | null> | null = null;

async function fetchCsrfToken(forceRefresh = false): Promise<string | null> {
  if (cachedCsrfToken && !forceRefresh) {
    return cachedCsrfToken;
  }
  if (csrfInFlight && !forceRefresh) {
    return csrfInFlight;
  }
  csrfInFlight = (async () => {
    try {
      const csrfRes = await fetch(`${API_URL}/auth/csrf-token`, { credentials: "include" });
      if (csrfRes.ok) {
        const { csrfToken } = await csrfRes.json();
        cachedCsrfToken = csrfToken || null;
        return cachedCsrfToken;
      }
    } catch {
      console.warn("Failed to fetch CSRF token");
    } finally {
      csrfInFlight = null;
    }
    return null;
  })();
  return csrfInFlight;
}

export function clearCachedCsrfToken(): void {
  cachedCsrfToken = null;
}

/**
 * Fetch wrapper that automatically caches CSRF tokens and attaches credentials.
 */
export const fetchApi = async (endpoint: string, options: RequestInit = {}) => {
  const headers = new Headers(options.headers || {});
  const isMutation = Boolean(options.method && options.method.toUpperCase() !== "GET");

  if (isMutation && !headers.has("x-csrf-token")) {
    const token = await fetchCsrfToken(false);
    if (token) {
      headers.set("x-csrf-token", token);
    }
  }

  const normalizedEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;

  const response = await fetch(`${API_URL}${normalizedEndpoint}`, {
    ...options,
    headers,
    credentials: "include",
  });

  // If cached CSRF token became stale (e.g. session rotation), refresh once and retry
  if (isMutation && response.status === 403 && !headers.has("x-csrf-retried")) {
    const cloned = response.clone();
    const errBody = await cloned.json().catch(() => null);
    if (errBody?.error && String(errBody.error).toLowerCase().includes("csrf")) {
      const freshToken = await fetchCsrfToken(true);
      if (freshToken) {
        const retryHeaders = new Headers(options.headers || {});
        retryHeaders.set("x-csrf-token", freshToken);
        retryHeaders.set("x-csrf-retried", "1");
        return fetch(`${API_URL}${normalizedEndpoint}`, {
          ...options,
          headers: retryHeaders,
          credentials: "include",
        });
      }
    }
  }

  return response;
};
