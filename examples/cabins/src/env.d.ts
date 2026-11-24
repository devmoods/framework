/// <reference types="vite/client" />

declare module 'vite/modulepreload-polyfill';

interface ImportMetaEnv {
  readonly VITE_SENTRY_DSN: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
