/**
 * Runs the proofs, or the conformance checks. See README.md.
 *
 * Usage: node specs/smt/check.ts prove|conformance
 */
// oxlint-disable no-console -- A command line tool, it prints the result

import { proofs as csrfProofs } from './csrf.ts';
import { finish } from './lib.ts';
import { proofs as rateLimitProofs } from './rate-limit.ts';
import { proofs as tokenStorageProofs } from './token-storage.ts';
import { proofs as trustProxyProofs } from './trust-proxy.ts';

const step = process.argv[2] ?? 'prove';
if (step === 'prove') {
  await csrfProofs();
  await trustProxyProofs();
  await rateLimitProofs();
  await tokenStorageProofs();
} else if (step === 'conformance') {
  // Imports the built packages, so only here
  const { conformance } = await import('./conformance.ts');
  await conformance();
} else {
  console.error(`Unknown step: ${step}. Use prove or conformance.`);
  process.exit(2);
}
finish();
