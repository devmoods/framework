/// <reference types="vite/client" />

import { type User } from './types/api.js';

interface ImportMetaEnv {
  readonly VITE_SENTRY_DSN: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

interface Window {
  readonly store: {
    user: User | undefined;
  };
}
