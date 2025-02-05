/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SENTRY_DSN: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface Window {
  readonly store: {
    user:
      | {
          id: string;
          name: string;
          email: string;
          isEmailVerified: boolean;
          isPremium: boolean;
        }
      | undefined;
  };
}
