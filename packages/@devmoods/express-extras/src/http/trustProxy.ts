import { type IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';

import { type TrustProxyFn, type TrustProxyOption } from './types.js';

/**
 * Default `trust proxy`: loopback and private addresses. Add the ranges of a
 * public proxy to it, like `${DEFAULT_TRUST_PROXY}, 173.245.48.0/20`.
 */
export const DEFAULT_TRUST_PROXY = 'loopback, uniquelocal';

const PREDEFINED_SUBNETS: Record<
  string,
  Array<[string, number, 'ipv4' | 'ipv6']>
> = {
  loopback: [
    ['127.0.0.1', 8, 'ipv4'],
    ['::1', 128, 'ipv6'],
  ],
  linklocal: [
    ['169.254.0.0', 16, 'ipv4'],
    ['fe80::', 10, 'ipv6'],
  ],
  uniquelocal: [
    ['10.0.0.0', 8, 'ipv4'],
    ['172.16.0.0', 12, 'ipv4'],
    ['192.168.0.0', 16, 'ipv4'],
    ['fc00::', 7, 'ipv6'],
  ],
};

function normalizeIp(
  raw: string,
): { ip: string; family: 'ipv4' | 'ipv6' } | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  // Unwrap IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1) so IPv4 rules match.
  if (trimmed.toLowerCase().startsWith('::ffff:')) {
    const v4 = trimmed.slice(7);
    if (isIP(v4) === 4) {
      return { ip: v4, family: 'ipv4' };
    }
  }

  const version = isIP(trimmed);
  if (version === 4) {
    return { ip: trimmed, family: 'ipv4' };
  }
  if (version === 6) {
    return { ip: trimmed, family: 'ipv6' };
  }
  return null;
}

function addEntryToBlockList(blockList: BlockList, entry: string) {
  const lower = entry.toLowerCase();
  const preset = PREDEFINED_SUBNETS[lower];
  if (preset) {
    for (const [ip, prefix, family] of preset) {
      blockList.addSubnet(ip, prefix, family);
    }
    return;
  }

  const slashIndex = entry.indexOf('/');
  if (slashIndex !== -1) {
    const addr = entry.slice(0, slashIndex).trim();
    const prefixText = entry.slice(slashIndex + 1).trim();
    const normalized = normalizeIp(addr);
    let prefix = /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : NaN;
    // ::ffff:10.0.0.0/104 is 10.0.0.0/8. A prefix of 32 or less was read
    // as an IPv4 prefix before, so it still is.
    if (normalized?.family === 'ipv4' && isIP(addr) === 6 && prefix >= 96) {
      prefix -= 96;
    }
    const max = normalized?.family === 'ipv4' ? 32 : 128;
    if (!normalized || !(prefix <= max)) {
      throw new TypeError(`Invalid trustProxy subnet: ${entry}`);
    }
    blockList.addSubnet(normalized.ip, prefix, normalized.family);
    return;
  }

  const normalized = normalizeIp(entry);
  if (!normalized) {
    throw new TypeError(`Invalid trustProxy address: ${entry}`);
  }
  blockList.addAddress(normalized.ip, normalized.family);
}

export function compileTrustProxy(option: TrustProxyOption): TrustProxyFn {
  if (typeof option === 'function') {
    return option;
  }
  if (option === true) {
    return () => true;
  }
  if (option === false) {
    return () => false;
  }
  if (typeof option === 'number') {
    return (_ip, hopIndex) => hopIndex < option;
  }

  const entries = (Array.isArray(option) ? option : option.split(','))
    .map((s) => s.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    return () => false;
  }

  const blockList = new BlockList();

  for (const entry of entries) {
    addEntryToBlockList(blockList, entry);
  }

  // The rules are fixed. Keep one result for the socket peer (hop 0),
  // so checking X-Forwarded-For never replaces it.
  let lastPeer: string | undefined;
  let lastTrusted = false;

  return (ip, hop) => {
    if (hop === 0 && ip === lastPeer) {
      return lastTrusted;
    }
    const normalized = normalizeIp(ip);
    if (!normalized) {
      return false;
    }
    const trusted = blockList.check(normalized.ip, normalized.family);
    if (hop === 0) {
      lastPeer = ip;
      lastTrusted = trusted;
    }
    return trusted;
  };
}

function parseForwardedFor(header: string | string[] | undefined): string[] {
  if (!header) {
    return [];
  }
  const value = Array.isArray(header) ? header.join(',') : header;
  return value
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

export function resolveClientIp(
  req: IncomingMessage,
  trust: TrustProxyFn,
): string | undefined {
  const remoteAddress = req.socket?.remoteAddress;
  if (!remoteAddress) {
    return undefined;
  }

  if (!trust(remoteAddress, 0)) {
    return remoteAddress;
  }

  const forwarded = parseForwardedFor(req.headers['x-forwarded-for']);
  if (forwarded.length === 0) {
    return remoteAddress;
  }

  let hop = 1;

  for (let i = forwarded.length - 1; i >= 0; i--) {
    const addr = forwarded[i];
    if (!trust(addr, hop)) {
      return addr;
    }
    hop++;
  }

  return forwarded[0];
}

export function resolveProtocol(
  req: IncomingMessage,
  trust: TrustProxyFn,
): string {
  const encrypted = (req.socket as { encrypted?: boolean } | null)?.encrypted;
  const baseProto = encrypted ? 'https' : 'http';
  const remoteAddress = req.socket?.remoteAddress;

  if (!remoteAddress || !trust(remoteAddress, 0)) {
    return baseProto;
  }

  const header = req.headers['x-forwarded-proto'];
  if (!header) {
    return baseProto;
  }
  const raw = Array.isArray(header) ? header[0] : header;
  const comma = raw.indexOf(',');
  const proto = (comma === -1 ? raw : raw.slice(0, comma)).trim().toLowerCase();
  return proto || baseProto;
}

export function resolveHost(req: IncomingMessage, trust: TrustProxyFn): string {
  const remoteAddress = req.socket?.remoteAddress;

  if (remoteAddress && trust(remoteAddress, 0)) {
    const header = req.headers['x-forwarded-host'];
    if (header) {
      const raw = Array.isArray(header) ? header[0] : header;
      const comma = raw.indexOf(',');
      const host = (comma === -1 ? raw : raw.slice(0, comma)).trim();
      if (host) {
        return host;
      }
    }
  }

  return req.headers.host ?? '';
}
