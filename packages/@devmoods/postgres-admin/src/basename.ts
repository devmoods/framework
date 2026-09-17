export function normalizeBasename(basename: string): string {
  return basename.replace(/^\/+|\/+$/g, '');
}

export function getApiRootUrl(basename: string): string {
  const normalized = normalizeBasename(basename);
  return `${normalized ? `/${normalized}` : ''}/api`;
}

export function getRouterBasename(basename: string): string {
  const normalized = normalizeBasename(basename);
  return normalized ? `/${normalized}` : '/';
}
