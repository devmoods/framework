// The first match counts: Edge also says Chrome, and Chrome also says Safari.
const BROWSERS = [
  [/\bEdg/, 'Edge'],
  [/\b(Firefox|FxiOS)\//, 'Firefox'],
  [/\b(Chrome|CriOS)\//, 'Chrome'],
  [/\bSafari\//, 'Safari'],
] as const;

// Android also says Linux, and an iPhone also says Mac OS X.
const SYSTEMS = [
  [/\bAndroid\b/, 'Android'],
  [/\biPhone\b/, 'iPhone'],
  [/\biPad\b/, 'iPad'],
  [/\bWindows\b/, 'Windows'],
  [/\bMac OS X\b/, 'Mac'],
  [/\bLinux\b/, 'Linux'],
] as const;

/** Like "Safari on iPhone", so a user knows which device it is. */
export function describeUserAgent(userAgent = '') {
  const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1];
  if (!browser && !system) {
    return 'Unknown device';
  }
  return browser && system ? `${browser} on ${system}` : (browser ?? system)!;
}
