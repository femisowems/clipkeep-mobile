/**
 * ClipKeep Cloud configuration for the mobile app.
 *
 * The Android app client was minted Dec 4, 2026 (backend change set
 * android-client-1204) in the same pool the Mac app uses, so one
 * account works on both. The API's JWT authorizer accepts tokens
 * from either client.
 */
export const REGION = 'us-east-1';
export const USER_POOL_ID = 'us-east-1_JvBBixLP9';
export const CLIENT_ID = '7fa7c91g8ggskog7s71t0fa764';
export const HOSTED_DOMAIN = 'auth.starterdev.com';

/** The Cognito IDP API endpoint for the native email-code flow —
 *  a regional host, not the custom domain (same as the Mac). */
export const IDP_ENDPOINT = `https://cognito-idp.${REGION}.amazonaws.com/`;
export const TOKEN_ENDPOINT = `https://${HOSTED_DOMAIN}/oauth2/token`;
export const REVOKE_ENDPOINT = `https://${HOSTED_DOMAIN}/oauth2/revoke`;

/** The hosted-UI authorize endpoint (Google sign-in) and the app
 *  callback the Android client was minted with. */
export const AUTHORIZE_ENDPOINT = `https://${HOSTED_DOMAIN}/oauth2/authorize`;
export const REDIRECT_URI = 'clipkeep://auth';

/** The sync API (HTTP API, us-east-1). */
export const API_BASE = 'https://ajiilxo2e6.execute-api.us-east-1.amazonaws.com';
