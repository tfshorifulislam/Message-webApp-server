import crypto from "crypto";
import { Request, Response } from "express";
import config from "../../config";
import { AppError } from "../../utils/app-error";
import { asyncHandler } from "../../utils/async-handler";
import {
  clearAuthCookies,
  clearOAuthStateCookie,
  setAuthCookies,
  setOAuthStateCookie,
} from "../../utils/cookies";
import {
  findOrCreateGoogleUser,
  getAuthenticatedUserProfile,
  getGoogleAuthUrl,
  verifyGoogleCodeAndGetProfile,
} from "./auth.service";

function isMatchingState(cookieState: string, queryState: string): boolean {
  const bufA = Buffer.from(cookieState, "utf8");
  const bufB = Buffer.from(queryState, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export const initiateGoogleAuth = asyncHandler(async (_req: Request, res: Response) => {
  const state = crypto.randomBytes(32).toString("hex");
  setOAuthStateCookie(res, state);

  const authUrl = getGoogleAuthUrl(state);
  res.redirect(authUrl);
});

export const handleGoogleCallback = asyncHandler(async (req: Request, res: Response) => {
  const { code, state, error } = req.query;
  const storedState = req.cookies?.[config.cookie.oauthStateName];

  clearOAuthStateCookie(res);

  if (typeof error === "string" && error.length > 0) {
    res.redirect(`${config.frontendUrl}/login?error=oauth_denied`);
    return;
  }

  if (
    typeof state !== "string" ||
    typeof storedState !== "string" ||
    !state ||
    !storedState ||
    !isMatchingState(storedState, state)
  ) {
    throw new AppError("Invalid OAuth state parameter", 400, "INVALID_OAUTH_STATE");
  }

  if (typeof code !== "string" || code.trim().length === 0) {
    throw new AppError("Missing Google authorization code", 400, "MISSING_OAUTH_CODE");
  }

  const profile = await verifyGoogleCodeAndGetProfile(code);
  const { token } = await findOrCreateGoogleUser(profile);

  setAuthCookies(res, token);

  res.redirect(config.frontendUrl);
});

export const logout = asyncHandler(async (_req: Request, res: Response) => {
  clearAuthCookies(res);
  res.status(200).json({
    success: true,
    message: "Logged out successfully",
  });
});

export const getCurrentAuthUser = asyncHandler(async (req: Request, res: Response) => {
  if (!req.user) {
    throw new AppError("Authentication required", 401, "UNAUTHORIZED");
  }

  const user = await getAuthenticatedUserProfile(req.user.id);

  let csrfToken = req.cookies?.[config.cookie.csrfName];
  if (typeof csrfToken !== "string" || !csrfToken) {
    csrfToken = crypto.randomBytes(24).toString("hex");
    res.cookie(config.cookie.csrfName, csrfToken, {
      secure: config.isProduction,
      sameSite: "lax",
      httpOnly: false,
      path: "/",
    });
  }

  res.status(200).json({
    success: true,
    data: user,
    csrfToken,
  });
});
