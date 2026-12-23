import crypto from "crypto";
import { CookieOptions, Response } from "express";
import config from "../config";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export function parseDurationToMs(duration: string): number {
  const match = /^(\d+)([smhd])$/.exec(duration.trim());
  if (!match) {
    return SEVEN_DAYS_MS;
  }

  const amount = Number(match[1]);
  const unit = match[2];

  switch (unit) {
    case "s":
      return amount * 1000;
    case "m":
      return amount * 60 * 1000;
    case "h":
      return amount * 60 * 60 * 1000;
    case "d":
      return amount * 24 * 60 * 60 * 1000;
    default:
      return SEVEN_DAYS_MS;
  }
}

function isCrossSiteDeployment(): boolean {
  try {
    const frontendHost = new URL(config.frontendUrl).hostname;
    const authCallbackHost = new URL(config.google.callbackUrl).hostname;
    return frontendHost !== authCallbackHost;
  } catch {
    return config.isProduction;
  }
}

function getBaseCookieOptions(): CookieOptions {
  const useCrossSiteCookies = config.isProduction && isCrossSiteDeployment();
  return {
    secure: config.isProduction,
    sameSite: useCrossSiteCookies ? "none" : "lax",
    path: "/",
  };
}

const MOBILE_REDIRECT_COOKIE = "callink_oauth_mobile_redirect";

export function setCsrfCookie(res: Response): string {
  const maxAge = parseDurationToMs(config.jwt.expiresIn);
  const csrfToken = crypto.randomBytes(24).toString("hex");

  res.cookie(config.cookie.csrfName, csrfToken, {
    ...getBaseCookieOptions(),
    httpOnly: false,
    maxAge,
  });

  return csrfToken;
}

export function setAuthCookies(res: Response, token: string): string {
  const maxAge = parseDurationToMs(config.jwt.expiresIn);

  res.cookie(config.cookie.authName, token, {
    ...getBaseCookieOptions(),
    httpOnly: true,
    maxAge,
  });

  return setCsrfCookie(res);
}

export function setMobileRedirectCookie(
  res: Response,
  redirectUri: string
): void {
  res.cookie(MOBILE_REDIRECT_COOKIE, redirectUri, {
    ...getBaseCookieOptions(),
    httpOnly: true,
    maxAge: 5 * 60 * 1000,
  });
}

export function clearMobileRedirectCookie(res: Response): void {
  res.clearCookie(MOBILE_REDIRECT_COOKIE, {
    ...getBaseCookieOptions(),
    httpOnly: true,
  });
}

export function clearAuthCookies(res: Response): void {
  res.clearCookie(config.cookie.authName, {
    ...getBaseCookieOptions(),
    httpOnly: true,
  });

  res.clearCookie(config.cookie.csrfName, {
    ...getBaseCookieOptions(),
    httpOnly: false,
  });
}

export function setOAuthStateCookie(res: Response, state: string): void {
  res.cookie(config.cookie.oauthStateName, state, {
    ...getBaseCookieOptions(),
    httpOnly: true,
    maxAge: 10 * 60 * 1000,
  });
}

export function clearOAuthStateCookie(res: Response): void {
  res.clearCookie(config.cookie.oauthStateName, {
    ...getBaseCookieOptions(),
    httpOnly: true,
  });
}
