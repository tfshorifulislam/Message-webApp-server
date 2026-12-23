import crypto from "crypto";
import { Request, Response } from "express";
import config from "../../config";
import { getAuthenticatedUser } from "../../types/auth";
import { AppError } from "../../utils/app-error";
import { asyncHandler } from "../../utils/async-handler";
import {
  clearAuthCookies,
  clearMobileRedirectCookie,
  clearOAuthStateCookie,
  setAuthCookies,
  setCsrfCookie,
  setMobileRedirectCookie,
  setOAuthStateCookie,
} from "../../utils/cookies";
import { signSocketToken } from "../../utils/jwt";
import {
  findOrCreateGoogleUser,
  getAuthenticatedUserProfile,
  getGoogleAuthUrl,
  verifyGoogleCodeAndGetProfile,
  verifyGoogleIdTokenAndGetProfile,
} from "./auth.service";

function isMatchingState(cookieState: string, queryState: string): boolean {
  const bufA = Buffer.from(cookieState, "utf8");
  const bufB = Buffer.from(queryState, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAllowedMobileRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) {
    return false;
  }
  try {
    const parsed = new URL(raw.trim());
    return (
      parsed.protocol === "callink:" ||
      parsed.protocol === "exp:" ||
      parsed.protocol === "exps:"
    );
  } catch {
    return false;
  }
}

function appendRedirectParam(baseUri: string, key: string, value: string): string {
  const url = new URL(baseUri);
  url.searchParams.set(key, value);
  return url.toString();
}

const MOBILE_REDIRECT_COOKIE = "callink_oauth_mobile_redirect";

export const initiateGoogleAuth = asyncHandler(async (req: Request, res: Response) => {
  const requestId = crypto.randomBytes(4).toString("hex");
  const state = crypto.randomBytes(32).toString("hex");
  setOAuthStateCookie(res, state);

  const redirectUri = req.query.redirectUri;
  if (isAllowedMobileRedirectUri(redirectUri)) {
    setMobileRedirectCookie(res, redirectUri.trim());
  } else {
    clearMobileRedirectCookie(res);
  }

  console.info("[OAuth] Initiating Google auth", {
    requestId,
    stateCookieSet: Boolean(res.getHeader("set-cookie")),
    frontendUrl: config.frontendUrl,
    backendUrl: config.backendUrl,
    callbackUrl: config.google.callbackUrl,
    isProduction: config.isProduction,
  });

  const authUrl = getGoogleAuthUrl(state);
  res.redirect(authUrl);
});

export const handleGoogleCallback = asyncHandler(async (req: Request, res: Response) => {
  const requestId = crypto.randomBytes(4).toString("hex");
  const { code, state, error } = req.query;
  const storedState = req.cookies?.[config.cookie.oauthStateName];
  const mobileRedirect = req.cookies?.[MOBILE_REDIRECT_COOKIE];

  console.info("[OAuth] Callback received", {
    requestId,
    hasCode: typeof code === "string" && code.length > 0,
    hasStateQuery: typeof state === "string" && state.length > 0,
    hasStateCookie: typeof storedState === "string" && storedState.length > 0,
    hasErrorQuery: typeof error === "string" && error.length > 0,
    hasMobileRedirect: isAllowedMobileRedirectUri(mobileRedirect),
    cookieNames: req.cookies ? Object.keys(req.cookies) : [],
    host: req.headers.host ?? null,
  });

  clearOAuthStateCookie(res);
  clearMobileRedirectCookie(res);

  if (typeof error === "string" && error.length > 0) {
    console.warn("[OAuth] Callback denied by user/provider", { requestId, error });
    if (isAllowedMobileRedirectUri(mobileRedirect)) {
      res.redirect(appendRedirectParam(mobileRedirect, "error", "oauth_denied"));
      return;
    }
    res.redirect(`${config.frontendUrl}/login?error=oauth_denied`);
    return;
  }

  const stateMatches =
    typeof state === "string" &&
    typeof storedState === "string" &&
    Boolean(state) &&
    Boolean(storedState) &&
    isMatchingState(storedState, state);

  console.info("[OAuth] State validation result", {
    requestId,
    hasStateQuery: typeof state === "string" && state.length > 0,
    hasStateCookie: typeof storedState === "string" && storedState.length > 0,
    stateMatches,
  });

  if (!stateMatches) {
    throw new AppError("Invalid OAuth state parameter", 400, "INVALID_OAUTH_STATE");
  }

  if (typeof code !== "string" || code.trim().length === 0) {
    throw new AppError("Missing Google authorization code", 400, "MISSING_OAUTH_CODE");
  }

  try {
    const profile = await verifyGoogleCodeAndGetProfile(code);
    const { token } = await findOrCreateGoogleUser(profile);

    if (isAllowedMobileRedirectUri(mobileRedirect)) {
      res.redirect(appendRedirectParam(mobileRedirect, "token", token));
      return;
    }

    setAuthCookies(res, token);

    console.info("[OAuth] Callback succeeded, redirecting to frontend", {
      redirectTarget: config.frontendUrl,
      setCookieHeaderCount: Array.isArray(res.getHeader("set-cookie"))
        ? (res.getHeader("set-cookie") as string[]).length
        : res.getHeader("set-cookie")
          ? 1
          : 0,
    });

    res.redirect(config.frontendUrl);
  } catch (err) {
    const errorCode =
      err instanceof AppError
        ? err.code === "EMAIL_NOT_VERIFIED"
          ? "email_not_verified"
          : err.code === "ACCOUNT_INACTIVE"
            ? "account_inactive"
            : "oauth_failed"
        : "oauth_failed";

    console.error("[OAuth] Callback failed", {
      errorCode,
      message: err instanceof Error ? err.message : "Unknown error",
    });

    if (isAllowedMobileRedirectUri(mobileRedirect)) {
      res.redirect(appendRedirectParam(mobileRedirect, "error", errorCode));
      return;
    }

    res.redirect(`${config.frontendUrl}/login?error=${errorCode}`);
  }
});

export const handleGoogleMobileAuth = asyncHandler(
  async (req: Request, res: Response) => {
    const idToken =
      typeof req.body?.idToken === "string" ? req.body.idToken : "";
    const profile = await verifyGoogleIdTokenAndGetProfile(idToken);
    const { user, token } = await findOrCreateGoogleUser(profile);

    res.status(200).json({
      success: true,
      data: {
        token,
        user,
      },
    });
  }
);

export const logout = asyncHandler(async (_req: Request, res: Response) => {
  clearAuthCookies(res);
  res.status(200).json({
    success: true,
    message: "Logged out successfully",
  });
});

export const getCurrentAuthUser = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const user = await getAuthenticatedUserProfile(authUser.id);

  let csrfToken = req.cookies?.[config.cookie.csrfName];
  if (typeof csrfToken !== "string" || !csrfToken) {
    csrfToken = setCsrfCookie(res);
  }

  res.status(200).json({
    success: true,
    data: user,
    csrfToken,
  });
});

export const getSocketToken = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const token = signSocketToken({
    sub: authUser.id,
    email: authUser.email,
  });

  res.status(200).json({
    success: true,
    data: { token },
  });
});
