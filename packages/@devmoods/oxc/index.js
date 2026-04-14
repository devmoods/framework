import { fileURLToPath } from 'node:url';

export const oxfmtConfigPath = fileURLToPath(
  new URL('./oxfmt.json', import.meta.url),
);
export const oxlintConfigPath = fileURLToPath(
  new URL('./oxlint.json', import.meta.url),
);
