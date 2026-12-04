import { OAuth2Client } from "google-auth-library";
import config from "./index";

export const googleRedirectUri = `${config.backendUrl}${config.google.callbackPath}`;

export const googleOAuthClient = new OAuth2Client(
  config.google.clientId,
  config.google.clientSecret,
  googleRedirectUri
);
