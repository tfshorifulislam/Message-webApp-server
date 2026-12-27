export interface UrlConfigInput {
  isProduction: boolean;
  backendUrl?: string;
  frontendUrl?: string;
  googleCallbackUrl?: string;
  workerMediaUrl?: string;
}

export interface UrlConfig {
  backendUrl: string;
  apiBaseUrl: string;
  socketUrl: string;
  frontendUrl: string;
  googleCallbackPath: string;
  googleCallbackUrl: string;
  workerMediaUrl: string;
}

const DEFAULT_BACKEND_URL = process.env.BACKEND_URL;
const DEFAULT_FRONTEND_URL = process.env.FRONTEND_URL;
const DEFAULT_WORKER_MEDIA_URL = "https://qmeet-media.tfshorifulislam.workers.dev";
const GOOGLE_CALLBACK_PATH = "/api/auth/google/callback";

export function validateHttpUrl(raw: string, envName: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL for ${envName}: "${raw}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid protocol for ${envName}: "${parsed.protocol}". Expected http: or https:.`
    );
  }

  return trimmed;
}

export function resolveBackendOrigin(rawBackendUrl?: string): string {
  const candidate = rawBackendUrl?.trim() || DEFAULT_BACKEND_URL;
  const validated = validateHttpUrl(candidate, "BACKEND_URL");
  return validated.replace(/\/api$/i, "");
}

export function createUrlConfig(input: UrlConfigInput): UrlConfig {
  const backendUrl = resolveBackendOrigin(input.backendUrl);
  const frontendUrl = validateHttpUrl(
    input.frontendUrl?.trim() || DEFAULT_FRONTEND_URL,
    "FRONTEND_URL"
  );

  // Preserve production OAuth callback host (e.g. frontend proxy origin) so
  // host-only OAuth state cookies and cross-site cookie rules stay intact.
  const googleCallbackUrl = input.googleCallbackUrl?.trim()
    ? validateHttpUrl(input.googleCallbackUrl, "GOOGLE_CALLBACK_URL")
    : `${input.isProduction ? frontendUrl : backendUrl}${GOOGLE_CALLBACK_PATH}`;

  const workerMediaUrl = validateHttpUrl(
    input.workerMediaUrl?.trim() || DEFAULT_WORKER_MEDIA_URL,
    "WORKER_MEDIA_URL"
  );

  return {
    backendUrl,
    apiBaseUrl: `${backendUrl}/api`,
    socketUrl: backendUrl,
    frontendUrl,
    googleCallbackPath: GOOGLE_CALLBACK_PATH,
    googleCallbackUrl,
    workerMediaUrl,
  };
}
