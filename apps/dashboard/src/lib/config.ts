const env = import.meta.env;

export const API_URL: string = (env.VITE_API_URL || "http://127.0.0.1:8787").replace(/\/$/, "");
export const PRIVY_APP_ID: string | undefined = env.VITE_PRIVY_APP_ID || undefined;
/** pera's key quorum, the only signer auto mode ever adds. It comes with the build, so the API cannot name another. */
export const PRIVY_SIGNER_ID: string | undefined = env.VITE_PRIVY_SIGNER_ID || undefined;
/** Without a Privy app, a development build signs through the dev mock (pnpm dev:mock). Never in production. */
export const USE_MOCK = env.DEV && !PRIVY_APP_ID;
