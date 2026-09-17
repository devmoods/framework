import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';

const packageDirectory = new URL('..', import.meta.url);
const packageJson = JSON.parse(
  await readFile(new URL('package.json', packageDirectory), 'utf8'),
);

const packed = spawnSync('pnpm', ['pack', '--dry-run', '--json'], {
  cwd: packageDirectory,
  encoding: 'utf8',
});

if (packed.status !== 0) {
  throw new Error(packed.stderr || 'Failed to inspect the packed package');
}

const packedFiles = new Set(
  JSON.parse(packed.stdout).files.map(({ path }) => `./${path}`),
);

function exportTargets(value) {
  if (typeof value === 'string') {
    return [value];
  }
  return Object.values(value).flatMap(exportTargets);
}

const missingTargets = exportTargets(packageJson.exports).filter(
  (target) => !packedFiles.has(target),
);

if (missingTargets.length > 0) {
  throw new Error(
    `Package export targets missing from packed artifact:\n${missingTargets.join('\n')}`,
  );
}

process.stdout.write(
  'All package export targets exist in the packed artifact\n',
);
