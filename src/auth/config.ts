const env = (import.meta as any).env ?? {};

/** OAuth client id for "Sign in with Google". Empty when not configured. */
export const GOOGLE_CLIENT_ID: string =
  env.VITE_GOOGLE_CLIENT_ID && env.VITE_GOOGLE_CLIENT_ID !== "dummy_client_id" ? env.VITE_GOOGLE_CLIENT_ID : "";

/** Hide the Google button instead of rendering one that can only fail. */
export const GOOGLE_ENABLED = GOOGLE_CLIENT_ID.length > 0;
