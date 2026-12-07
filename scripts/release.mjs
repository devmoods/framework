// Helpers for the Release and Publish workflows in .github/workflows. Only
// Node.js and git, no dependencies, so the workflows can run this before
// `pnpm install`. See CONTRIBUTING.md.
//
//   node scripts/release.mjs check-packages "<PACKAGES from publish.yml>"
//   node scripts/release.mjs bump "<packages>" <default bump> <out dir>
//   node scripts/release.mjs notes <package dir> <version> <commit>

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PACKAGES_DIR = 'packages/@devmoods';
const REPOSITORY_URL = 'https://github.com/devmoods/express-extras.git';
const BUMPS = ['patch', 'minor', 'major'];
// Fields where a "workspace:" version ends up in the published package
const RUNTIME_FIELDS = [
  'dependencies',
  'peerDependencies',
  'optionalDependencies',
];
const ALL_FIELDS = [...RUNTIME_FIELDS, 'devDependencies'];
// Starts the subject of the bump commit, so the release notes can leave it
// out
const RELEASE_SUBJECT = 'Release @devmoods/';
// GitHub allows 65536 characters in a PR body
const PR_NOTES_LIMIT = 30;

export class ReleaseError extends Error {}

/** The packages in packages/@devmoods that are published to npm */
export function readPackages(root) {
  const base = path.join(root, PACKAGES_DIR);
  return fs
    .readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const dir = `${PACKAGES_DIR}/${entry.name}`;
      const file = path.join(root, dir, 'package.json');
      if (!fs.existsSync(file)) {
        return null;
      }
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
      return { dir, name: pkg.name, version: pkg.version, pkg };
    })
    .filter((p) => p && !p.pkg.private)
    .sort((a, b) => a.dir.localeCompare(b.dir));
}

function workspaceDeps(pkg, fields) {
  return fields.flatMap((field) =>
    Object.entries(pkg[field] ?? {})
      .filter(([, spec]) => String(spec).startsWith('workspace:'))
      .map(([name]) => name),
  );
}

/**
 * Checks that PACKAGES in publish.yml has every published package once, and
 * each one after the packages it uses, so they are published in that order.
 */
export function checkPackageList(packages, list) {
  const dirs = list.split(/\s+/).filter(Boolean);
  const errors = [];
  const known = new Set(packages.map((p) => p.dir));
  for (const p of packages) {
    if (!dirs.includes(p.dir)) {
      errors.push(`${p.dir} is missing in PACKAGES in publish.yml`);
    }
    if (p.name !== `@devmoods/${path.basename(p.dir)}`) {
      errors.push(`${p.dir} is named ${p.name}, not after its folder`);
    }
    // npm checks this against the repo when it makes a provenance statement
    if (
      p.pkg.repository?.url !== REPOSITORY_URL ||
      p.pkg.repository?.directory !== p.dir
    ) {
      errors.push(
        `${p.dir}/package.json needs "repository": ${JSON.stringify({ type: 'git', url: REPOSITORY_URL, directory: p.dir })}`,
      );
    }
  }
  const seen = new Set();
  for (const dir of dirs) {
    if (seen.has(dir)) {
      errors.push(`${dir} is in PACKAGES in publish.yml twice`);
    } else if (!known.has(dir)) {
      errors.push(
        `${dir} is in PACKAGES in publish.yml, but is not a published package`,
      );
    } else {
      const p = packages.find((q) => q.dir === dir);
      for (const dep of workspaceDeps(p.pkg, ALL_FIELDS)) {
        const d = packages.find((q) => q.name === dep);
        if (d && !seen.has(d.dir)) {
          errors.push(`${d.dir} must come before ${dir} in PACKAGES`);
        }
      }
    }
    seen.add(dir);
  }
  if (errors.length > 0) {
    throw new ReleaseError(errors.join('\n'));
  }
}

export function incVersion(version, bump) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '');
  if (!match) {
    throw new ReleaseError(
      `Can not bump the version ${version}. Only x.y.z versions are supported.`,
    );
  }
  const [major, minor, patch] = match.slice(1).map(Number);
  switch (bump) {
    case 'major':
      return `${major + 1}.0.0`;
    case 'minor':
      return `${major}.${minor + 1}.0`;
    case 'patch':
      return `${major}.${minor}.${patch + 1}`;
    default:
      throw new ReleaseError(`Unknown bump ${bump}. Use ${BUMPS.join(', ')}.`);
  }
}

function tokenBump(token, bump) {
  if (!BUMPS.includes(bump)) {
    throw new ReleaseError(
      `Unknown bump in ${JSON.stringify(token)}. Use ${BUMPS.join(', ')}.`,
    );
  }
  return bump;
}

/**
 * Reads the packages input of the Release workflow, like
 * "express-extras config:patch" or "@devmoods/postgres, sentry:minor".
 * "changed" (or "changed:patch") adds the packages in changed, the
 * packages with commits since their last release, from changedPackages(). A
 * package named in the input keeps its own bump. Returns a Map from package
 * name to { bump, reason }.
 */
export function parseRequest(input, defaultBump, packages, changed = []) {
  if (!BUMPS.includes(defaultBump)) {
    throw new ReleaseError(
      `Unknown bump ${defaultBump}. Use ${BUMPS.join(', ')}.`,
    );
  }
  const names = packages.map((p) => p.name).join(', ');
  const tokens = String(input ?? '')
    .split(/[\s,]+/)
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new ReleaseError(
      `Say which packages to release, or "changed". One of: ${names}`,
    );
  }
  const request = new Map();
  let changedBump = null;
  for (const token of tokens) {
    const all = /^changed(?::([a-z]+))?$/.exec(token);
    if (all) {
      if (changedBump) {
        throw new ReleaseError('changed is in the list twice');
      }
      changedBump = tokenBump(token, all[1] ?? defaultBump);
      continue;
    }
    const match = /^(?:@devmoods\/)?([a-z0-9-]+)(?::([a-z]+))?$/.exec(token);
    const name = match && `@devmoods/${match[1]}`;
    if (!match || !packages.some((p) => p.name === name)) {
      throw new ReleaseError(
        `Unknown package ${JSON.stringify(token)}. Use one of: ${names}`,
      );
    }
    const bump = tokenBump(token, match[2] ?? defaultBump);
    if (request.has(name)) {
      throw new ReleaseError(`${name} is in the list twice`);
    }
    request.set(name, { bump, reason: `asked for (${bump})` });
  }
  if (changedBump) {
    for (const { name, count } of changed) {
      if (!request.has(name)) {
        request.set(name, {
          bump: changedBump,
          reason: `changed, ${count} ${count === 1 ? 'commit' : 'commits'} (${changedBump})`,
        });
      }
    }
    if (request.size === 0) {
      throw new ReleaseError('No package changed since its last release.');
    }
  }
  return request;
}

/**
 * The new versions. A package that uses a bumped package with "workspace:"
 * gets a patch bump too, since the published package has the exact version
 * of the other one.
 */
export function planBumps(packages, request) {
  const bumps = new Map(request);
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of packages) {
      if (bumps.has(p.name)) {
        continue;
      }
      const dep = workspaceDeps(p.pkg, RUNTIME_FIELDS).find((d) =>
        bumps.has(d),
      );
      if (dep) {
        bumps.set(p.name, { bump: 'patch', reason: `uses \`${dep}\`` });
        changed = true;
      }
    }
  }
  return packages
    .filter((p) => bumps.has(p.name))
    .map((p) => ({
      dir: p.dir,
      name: p.name,
      from: p.version,
      to: incVersion(p.version, bumps.get(p.name).bump),
      reason: bumps.get(p.name).reason,
    }));
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

/**
 * The newest tag of this package at or before commit, or null. Leaves out
 * the tag of version, so it also works when that tag is made already.
 */
export function previousTag(root, name, version, commit) {
  const exclude = version ? ['--exclude', `${name}@${version}`] : [];
  try {
    return git(root, [
      'describe',
      '--tags',
      '--abbrev=0',
      '--match',
      `${name}@*`,
      ...exclude,
      commit,
    ]);
  } catch {
    return null;
  }
}

/** The commits from (not included) to commit that change dir */
export function commitsSince(root, dir, from, commit) {
  const out = git(root, [
    'log',
    '--format=%h%x00%s',
    `${from}..${commit}`,
    '--',
    dir,
  ]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, subject] = line.split('\0');
      return { sha, subject };
    })
    .filter((c) => !c.subject.startsWith(RELEASE_SUBJECT));
}

/**
 * The packages with commits since their last tag, with the number of
 * commits. A package without a tag is not in the list.
 */
export function changedPackages(root, packages, commit) {
  return packages
    .map((p) => {
      const tag = previousTag(root, p.name, null, commit);
      const count = tag ? commitsSince(root, p.dir, tag, commit).length : 0;
      return { name: p.name, count };
    })
    .filter((p) => p.count > 0);
}

/** Markdown with the commits that changed the package since its last tag */
export function releaseNotes(root, { dir, name, version }, commit, limit) {
  const tag = previousTag(root, name, version, commit);
  if (!tag) {
    return `First release of \`${name}\`.`;
  }
  const commits = commitsSince(root, dir, tag, commit);
  if (commits.length === 0) {
    return `No commits changed \`${dir}\` since \`${tag}\`.`;
  }
  const shown = limit ? commits.slice(0, limit) : commits;
  const lines = shown.map((c) => `- ${c.subject} (${c.sha})`);
  if (shown.length < commits.length) {
    lines.push(`- and ${commits.length - shown.length} more`);
  }
  return [`Changes in \`${dir}\` since \`${tag}\`:`, '', ...lines].join('\n');
}

/**
 * Bumps the versions in package.json, and returns the branch, the title and
 * the body of the bump PR.
 */
export function bumpVersions(root, input, defaultBump) {
  const packages = readPackages(root);
  const head = git(root, ['rev-parse', 'HEAD']);
  const changed = changedPackages(root, packages, head);
  const request = parseRequest(input, defaultBump, packages, changed);
  const plan = planBumps(packages, request);

  const tags = plan.map((b) => `${b.name}@${b.to}`);
  const branch = `release/${plan
    .filter((b) => request.has(b.name))
    .map((b) => `${path.basename(b.dir)}-${b.to}`)
    .join('+')}`;
  const title = `Release ${tags.join(', ')}`;

  const notReleased = changed.filter(
    (p) => !plan.some((b) => b.name === p.name),
  );

  const body = [
    'Merge this PR to publish these packages to npm. Each gets a tag and a GitHub release with the notes below.',
    '',
    '| Package | From | To | Why |',
    '| --- | --- | --- | --- |',
    ...plan.map((b) => `| \`${b.name}\` | ${b.from} | ${b.to} | ${b.reason} |`),
  ];
  if (notReleased.length > 0) {
    body.push(
      '',
      `Changed since their last release, but not in this one: ${notReleased
        .map(
          (p) =>
            `\`${p.name}\` (${p.count} ${p.count === 1 ? 'commit' : 'commits'})`,
        )
        .join(', ')}.`,
    );
  }
  for (const b of plan) {
    body.push(
      '',
      `## \`${b.name}@${b.to}\``,
      '',
      releaseNotes(root, { ...b, version: b.to }, head, PR_NOTES_LIMIT),
    );
  }

  // Last, so nothing is changed when a step above fails
  for (const b of plan) {
    const p = packages.find((q) => q.name === b.name);
    fs.writeFileSync(
      path.join(root, b.dir, 'package.json'),
      `${JSON.stringify({ ...p.pkg, version: b.to }, null, 2)}\n`,
    );
  }

  return { branch, title, tags, body: `${body.join('\n')}\n` };
}

function main([command, ...args]) {
  const root = process.cwd();
  switch (command) {
    case 'check-packages': {
      checkPackageList(readPackages(root), args[0] ?? '');
      return;
    }
    case 'bump': {
      const [input, defaultBump, out] = args;
      if (!out) {
        throw new ReleaseError('Say which folder to write the PR to.');
      }
      const result = bumpVersions(root, input, defaultBump);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'branch'), result.branch);
      fs.writeFileSync(path.join(out, 'title'), result.title);
      fs.writeFileSync(path.join(out, 'body.md'), result.body);
      process.stdout.write(`${result.title}\n`);
      return;
    }
    case 'notes': {
      const [dir, version, commit] = args;
      const pkg = JSON.parse(
        fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8'),
      );
      process.stdout.write(
        `${releaseNotes(root, { dir, name: pkg.name, version }, commit)}\n`,
      );
      return;
    }
    default:
      throw new ReleaseError(
        `Unknown command ${command}. Use check-packages, bump or notes.`,
      );
  }
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    if (error instanceof ReleaseError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }
}
