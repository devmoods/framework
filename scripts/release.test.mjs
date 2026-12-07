import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  bumpVersions,
  changedPackages,
  checkPackageList,
  commitsSince,
  incVersion,
  parseRequest,
  planBumps,
  readPackages,
  releaseNotes,
} from './release.mjs';

const SCRIPT = path.join(import.meta.dirname, 'release.mjs');
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

let root;

function git(...args) {
  return execFileSync('git', args, {
    cwd: root,
    env: ENV,
    encoding: 'utf8',
  }).trim();
}

function write(file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

function writePackage(name, pkg) {
  write(
    `packages/@devmoods/${name}/package.json`,
    `${JSON.stringify(
      {
        name: `@devmoods/${name}`,
        version: '0.1.0',
        repository: {
          type: 'git',
          url: 'https://github.com/devmoods/express-extras.git',
          directory: `packages/@devmoods/${name}`,
        },
        ...pkg,
      },
      null,
      2,
    )}\n`,
  );
}

function commit(message) {
  git('add', '-A');
  git('commit', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
}

function readVersion(name) {
  return JSON.parse(
    fs.readFileSync(
      path.join(root, `packages/@devmoods/${name}/package.json`),
      'utf8',
    ),
  ).version;
}

// config <- postgres <- express-extras, and sync-engine with
// express-extras as a dev dependency and a plain peer dependency
function setUpRepo() {
  git('init', '-q', '-b', 'main');
  writePackage('config', { version: '0.3.0' });
  writePackage('postgres', {
    version: '0.10.0',
    dependencies: { '@devmoods/config': 'workspace:*' },
  });
  writePackage('express-extras', {
    version: '0.78.2',
    dependencies: {
      '@devmoods/postgres': 'workspace:*',
      '@devmoods/fetch': '^4.3.1',
    },
  });
  writePackage('sync-engine', {
    version: '0.2.2',
    peerDependencies: { '@devmoods/express-extras': '>=0.77.0' },
    devDependencies: { '@devmoods/express-extras': 'workspace:*' },
  });
  write('examples/cabins/package.json', '{ "private": true }\n');
  writePackage('example', { private: true, version: '1.0.0' });
  fs.mkdirSync(path.join(root, 'packages/@devmoods/empty'));
  commit('Initial');
  for (const [name, version] of [
    ['config', '0.3.0'],
    ['postgres', '0.10.0'],
    ['express-extras', '0.78.2'],
    ['sync-engine', '0.2.2'],
  ]) {
    git('tag', '-a', '-m', 'tag', `@devmoods/${name}@${version}`);
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-test-'));
  setUpRepo();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('readPackages', () => {
  test('lists the published packages, not private ones', () => {
    assert.deepEqual(
      readPackages(root).map((p) => [p.dir, p.name, p.version]),
      [
        ['packages/@devmoods/config', '@devmoods/config', '0.3.0'],
        [
          'packages/@devmoods/express-extras',
          '@devmoods/express-extras',
          '0.78.2',
        ],
        ['packages/@devmoods/postgres', '@devmoods/postgres', '0.10.0'],
        ['packages/@devmoods/sync-engine', '@devmoods/sync-engine', '0.2.2'],
      ],
    );
  });
});

describe('checkPackageList', () => {
  const ok =
    'packages/@devmoods/config packages/@devmoods/postgres packages/@devmoods/express-extras packages/@devmoods/sync-engine';

  test('passes for all packages in dependency order', () => {
    checkPackageList(readPackages(root), ok);
    checkPackageList(readPackages(root), `\n  ${ok.replaceAll(' ', '\n  ')}\n`);
  });

  test('fails when a package is missing', () => {
    assert.throws(
      () =>
        checkPackageList(
          readPackages(root),
          ok.replace('packages/@devmoods/postgres ', ''),
        ),
      /postgres is missing in PACKAGES[\s\S]*postgres must come before packages\/@devmoods\/express-extras/,
    );
    assert.throws(
      () => checkPackageList(readPackages(root), ''),
      /config is missing/,
    );
  });

  test('fails for unknown, private and repeated folders', () => {
    assert.throws(
      () =>
        checkPackageList(
          readPackages(root),
          `${ok} packages/@devmoods/example packages/@devmoods/nope`,
        ),
      /example is in PACKAGES in publish.yml, but is not a published package\n.*nope is in PACKAGES/,
    );
    assert.throws(
      () =>
        checkPackageList(readPackages(root), `${ok} packages/@devmoods/config`),
      /config is in PACKAGES in publish.yml twice/,
    );
  });

  test('fails when a package comes before one it uses', () => {
    assert.throws(
      () =>
        checkPackageList(
          readPackages(root),
          'packages/@devmoods/config packages/@devmoods/postgres packages/@devmoods/sync-engine packages/@devmoods/express-extras',
        ),
      /express-extras must come before packages\/@devmoods\/sync-engine/,
    );
  });

  test('fails when a package is not named after its folder', () => {
    writePackage('config', { name: '@devmoods/settings' });
    assert.throws(
      () => checkPackageList(readPackages(root), ok),
      /config is named @devmoods\/settings, not after its folder/,
    );
  });

  test('fails when a package has no repository, or the wrong one', () => {
    writePackage('config', { repository: undefined });
    writePackage('postgres', {
      repository: {
        type: 'git',
        url: 'https://github.com/devmoods/express-extras.git',
        directory: 'packages/@devmoods/config',
      },
    });
    writePackage('sync-engine', {
      repository: {
        type: 'git',
        url: 'https://github.com/devmoods/other.git',
        directory: 'packages/@devmoods/sync-engine',
      },
    });
    assert.throws(
      () => checkPackageList(readPackages(root), ok),
      (error) => {
        assert.match(
          error.message,
          /^packages\/@devmoods\/config\/package.json needs "repository": \{"type":"git","url":"https:\/\/github.com\/devmoods\/express-extras.git","directory":"packages\/@devmoods\/config"\}$/m,
        );
        assert.match(
          error.message,
          /postgres\/package.json needs "repository"/,
        );
        assert.match(
          error.message,
          /sync-engine\/package.json needs "repository"/,
        );
        assert.doesNotMatch(error.message, /express-extras\/package.json/);
        return true;
      },
    );
  });
});

describe('incVersion', () => {
  test('bumps each part', () => {
    assert.equal(incVersion('0.78.2', 'patch'), '0.78.3');
    assert.equal(incVersion('0.78.2', 'minor'), '0.79.0');
    assert.equal(incVersion('0.78.2', 'major'), '1.0.0');
    assert.equal(incVersion('9.99.9', 'patch'), '9.99.10');
    assert.equal(incVersion('1.9.0', 'minor'), '1.10.0');
  });

  test('fails for other versions and bumps', () => {
    assert.throws(() => incVersion('1.0.0-beta.1', 'patch'), /1.0.0-beta.1/);
    assert.throws(() => incVersion(undefined, 'patch'), /undefined/);
    assert.throws(() => incVersion('1.0.0', 'huge'), /Unknown bump huge/);
  });
});

// The bump of each package in a request from parseRequest
function bumpsOf(request) {
  return Object.fromEntries(
    [...request].map(([name, { bump }]) => [name, bump]),
  );
}

describe('parseRequest', () => {
  test('reads short and long names, with or without a bump', () => {
    const request = parseRequest(
      ' express-extras, @devmoods/config:patch\npostgres:major ',
      'minor',
      readPackages(root),
    );
    assert.deepEqual(bumpsOf(request), {
      '@devmoods/express-extras': 'minor',
      '@devmoods/config': 'patch',
      '@devmoods/postgres': 'major',
    });
  });

  test('changed adds the changed packages, and named ones keep their bump', () => {
    const packages = readPackages(root);
    const changed = [
      { name: '@devmoods/config', count: 1 },
      { name: '@devmoods/sync-engine', count: 3 },
    ];
    assert.deepEqual(
      Object.fromEntries(parseRequest('changed', 'minor', packages, changed)),
      {
        '@devmoods/config': {
          bump: 'minor',
          reason: 'changed, 1 commit (minor)',
        },
        '@devmoods/sync-engine': {
          bump: 'minor',
          reason: 'changed, 3 commits (minor)',
        },
      },
    );
    assert.deepEqual(
      bumpsOf(
        parseRequest(
          'sync-engine:major changed:patch express-extras',
          'minor',
          packages,
          changed,
        ),
      ),
      {
        '@devmoods/sync-engine': 'major',
        '@devmoods/express-extras': 'minor',
        '@devmoods/config': 'patch',
      },
    );
    assert.deepEqual(
      bumpsOf(parseRequest('changed config', 'minor', packages, [])),
      { '@devmoods/config': 'minor' },
    );
  });

  test('fails for bad use of changed', () => {
    const packages = readPackages(root);
    assert.throws(
      () => parseRequest('changed', 'minor', packages, []),
      /No package changed since its last release/,
    );
    assert.throws(
      () => parseRequest('changed', 'minor', packages),
      /No package changed/,
    );
    assert.throws(
      () => parseRequest('changed changed:patch', 'minor', packages),
      /changed is in the list twice/,
    );
    assert.throws(
      () => parseRequest('changed:huge', 'minor', packages),
      /Unknown bump in "changed:huge"/,
    );
  });

  test('fails for bad input', () => {
    const packages = readPackages(root);
    assert.throws(
      () => parseRequest('', 'minor', packages),
      /Say which packages to release, or "changed". One of: @devmoods\/config,/,
    );
    assert.throws(
      () => parseRequest(' , ', 'minor', packages),
      /Say which packages/,
    );
    assert.throws(
      () => parseRequest('nope', 'minor', packages),
      /Unknown package "nope"/,
    );
    assert.throws(
      () => parseRequest('example', 'minor', packages),
      /Unknown package "example"/,
    );
    assert.throws(
      () => parseRequest('@other/config', 'minor', packages),
      /Unknown package "@other\/config"/,
    );
    assert.throws(
      () => parseRequest('config:huge', 'minor', packages),
      /Unknown bump in "config:huge"/,
    );
    assert.throws(
      () => parseRequest('config config:patch', 'minor', packages),
      /@devmoods\/config is in the list twice/,
    );
    assert.throws(
      () => parseRequest('config', 'huge', packages),
      /Unknown bump huge/,
    );
  });
});

describe('planBumps', () => {
  test('bumps the packages that use a bumped package, also through others', () => {
    const packages = readPackages(root);
    assert.deepEqual(
      planBumps(packages, parseRequest('config', 'minor', packages)),
      [
        {
          dir: 'packages/@devmoods/config',
          name: '@devmoods/config',
          from: '0.3.0',
          to: '0.4.0',
          reason: 'asked for (minor)',
        },
        {
          dir: 'packages/@devmoods/express-extras',
          name: '@devmoods/express-extras',
          from: '0.78.2',
          to: '0.78.3',
          reason: 'uses `@devmoods/postgres`',
        },
        {
          dir: 'packages/@devmoods/postgres',
          name: '@devmoods/postgres',
          from: '0.10.0',
          to: '0.10.1',
          reason: 'uses `@devmoods/config`',
        },
      ],
    );
  });

  test('keeps the asked bump of a package that also uses a bumped one', () => {
    const packages = readPackages(root);
    const plan = planBumps(
      packages,
      parseRequest('config:patch express-extras', 'minor', packages),
    );
    assert.deepEqual(
      plan.map((b) => [b.name, b.to]),
      [
        ['@devmoods/config', '0.3.1'],
        ['@devmoods/express-extras', '0.79.0'],
        ['@devmoods/postgres', '0.10.1'],
      ],
    );
  });

  test('does not bump for dev dependencies or plain versions', () => {
    const packages = readPackages(root);
    const plan = planBumps(
      packages,
      parseRequest('express-extras', 'patch', packages),
    );
    assert.deepEqual(
      plan.map((b) => b.name),
      ['@devmoods/express-extras'],
    );
  });
});

describe('releaseNotes', () => {
  test('lists the commits that changed the package since its last tag', () => {
    write('packages/@devmoods/config/src/a.ts', 'a');
    commit('config: add a (#1)');
    write('packages/@devmoods/postgres/src/b.ts', 'b');
    commit('postgres: add b (#2)');
    write('packages/@devmoods/config/src/c.ts', 'c');
    commit('config: add c (#3)\n\nRelease @devmoods/ in the body');
    writePackage('config', { version: '0.3.1' });
    const head = commit('Release @devmoods/config@0.3.1 (#4)');

    const notes = releaseNotes(
      root,
      {
        dir: 'packages/@devmoods/config',
        name: '@devmoods/config',
        version: '0.3.1',
      },
      head,
    );
    assert.match(
      notes,
      /^Changes in `packages\/@devmoods\/config` since `@devmoods\/config@0.3.0`:\n\n- config: add c \(#3\) \([0-9a-f]+\)\n- config: add a \(#1\) \([0-9a-f]+\)$/,
    );
  });

  test('leaves out its own tag, when it is made already', () => {
    write('packages/@devmoods/config/src/a.ts', 'a');
    const head = commit('config: add a');
    git('tag', '@devmoods/config@0.3.1');
    const notes = releaseNotes(
      root,
      {
        dir: 'packages/@devmoods/config',
        name: '@devmoods/config',
        version: '0.3.1',
      },
      head,
    );
    assert.match(notes, /since `@devmoods\/config@0.3.0`:\n\n- config: add a/);
  });

  test('does not mix up packages where one name starts with the other', () => {
    writePackage('config-extra', { version: '2.0.0' });
    commit('config-extra');
    git('tag', '@devmoods/config-extra@2.0.0');
    write('packages/@devmoods/config/src/a.ts', 'a');
    const head = commit('config: add a');
    assert.match(
      releaseNotes(
        root,
        {
          dir: 'packages/@devmoods/config',
          name: '@devmoods/config',
          version: '0.3.1',
        },
        head,
      ),
      /since `@devmoods\/config@0.3.0`/,
    );
  });

  test('says so when nothing changed, or there is no tag', () => {
    const head = commit('Something else');
    const pkg = {
      dir: 'packages/@devmoods/config',
      name: '@devmoods/config',
      version: '0.3.1',
    };
    assert.equal(
      releaseNotes(root, pkg, head),
      'No commits changed `packages/@devmoods/config` since `@devmoods/config@0.3.0`.',
    );
    assert.equal(
      releaseNotes(root, { ...pkg, name: '@devmoods/new' }, head),
      'First release of `@devmoods/new`.',
    );
  });

  test('shows at most limit commits', () => {
    for (let i = 0; i < 5; i++) {
      write('packages/@devmoods/config/src/a.ts', String(i));
      commit(`config: change ${i}`);
    }
    const notes = releaseNotes(
      root,
      {
        dir: 'packages/@devmoods/config',
        name: '@devmoods/config',
        version: '0.3.1',
      },
      'HEAD',
      2,
    );
    assert.match(notes, /change 4.*\n- config: change 3.*\n- and 3 more$/);
  });

  test('changedPackages counts commits since the last tag', () => {
    write('packages/@devmoods/config/src/a.ts', 'a');
    commit('config: add a');
    write('packages/@devmoods/postgres/src/a.ts', 'a');
    commit('postgres: add a');
    write('packages/@devmoods/postgres/src/b.ts', 'b');
    commit('postgres: add b');
    writePackage('config', { version: '0.3.1' });
    commit('Release @devmoods/config@0.3.1');
    git('tag', '@devmoods/config@0.3.1');
    writePackage('new', { version: '0.1.0' });
    commit('new: add');
    assert.deepEqual(changedPackages(root, readPackages(root), 'HEAD'), [
      { name: '@devmoods/postgres', count: 2 },
    ]);
  });

  test('commitsSince keeps text from commits as it is', () => {
    write('packages/@devmoods/config/src/a.ts', 'a');
    commit('config: `$(whoami)` | <b> \t "quotes"');
    assert.deepEqual(
      commitsSince(
        root,
        'packages/@devmoods/config',
        '@devmoods/config@0.3.0',
        'HEAD',
      ).map((c) => c.subject),
      ['config: `$(whoami)` | <b> \t "quotes"'],
    );
  });
});

describe('bumpVersions', () => {
  test('writes the new versions and makes the PR', () => {
    write('packages/@devmoods/config/src/a.ts', 'a');
    commit('config: add a (#1)');
    write('packages/@devmoods/sync-engine/src/a.ts', 'a');
    commit('sync-engine: add a (#2)');
    write('packages/@devmoods/sync-engine/src/b.ts', 'b');
    commit('sync-engine: add b (#3)');

    const result = bumpVersions(root, 'config:patch', 'minor');

    assert.equal(readVersion('config'), '0.3.1');
    assert.equal(readVersion('postgres'), '0.10.1');
    assert.equal(readVersion('express-extras'), '0.78.3');
    assert.equal(readVersion('sync-engine'), '0.2.2');
    // Only the version line changes
    assert.deepEqual(
      git('diff', '--unified=0', '--', 'packages/@devmoods/express-extras')
        .split('\n')
        .filter((line) => /^[-+](?![-+])/.test(line)),
      ['-  "version": "0.78.2",', '+  "version": "0.78.3",'],
    );

    assert.equal(result.branch, 'release/config-0.3.1');
    assert.equal(
      result.title,
      'Release @devmoods/config@0.3.1, @devmoods/express-extras@0.78.3, @devmoods/postgres@0.10.1',
    );
    assert.match(
      result.body,
      /\| `@devmoods\/config` \| 0.3.0 \| 0.3.1 \| asked for \(patch\) \|\n\| `@devmoods\/express-extras` \| 0.78.2 \| 0.78.3 \| uses `@devmoods\/postgres` \|/,
    );
    assert.match(
      result.body,
      /not in this one: `@devmoods\/sync-engine` \(2 commits\)\./,
    );
    assert.match(
      result.body,
      /## `@devmoods\/config@0.3.1`\n\nChanges in `packages\/@devmoods\/config` since `@devmoods\/config@0.3.0`:\n\n- config: add a \(#1\)/,
    );
    assert.match(
      result.body,
      /## `@devmoods\/postgres@0.10.1`\n\nNo commits changed/,
    );
  });

  test('names the branch after the asked packages only', () => {
    const result = bumpVersions(root, 'express-extras config:patch', 'minor');
    assert.equal(result.branch, 'release/config-0.3.1+express-extras-0.79.0');
    assert.doesNotMatch(result.body, /not in this one/);
  });

  test('releases the changed packages and the ones that use them', () => {
    write('packages/@devmoods/postgres/src/a.ts', 'a');
    commit('postgres: add a (#1)');
    write('packages/@devmoods/sync-engine/src/a.ts', 'a');
    commit('sync-engine: add a (#2)');

    const result = bumpVersions(root, 'changed', 'minor');

    assert.equal(readVersion('config'), '0.3.0');
    assert.equal(readVersion('postgres'), '0.11.0');
    assert.equal(readVersion('express-extras'), '0.78.3');
    assert.equal(readVersion('sync-engine'), '0.3.0');
    assert.equal(result.branch, 'release/postgres-0.11.0+sync-engine-0.3.0');
    assert.match(
      result.body,
      /\| `@devmoods\/postgres` \| 0.10.0 \| 0.11.0 \| changed, 1 commit \(minor\) \|\n\| `@devmoods\/sync-engine` \| 0.2.2 \| 0.3.0 \| changed, 1 commit \(minor\) \|/,
    );
    assert.doesNotMatch(result.body, /not in this one/);
  });

  test('fails and changes nothing when changed finds nothing', () => {
    assert.throws(
      () => bumpVersions(root, 'changed', 'minor'),
      /No package changed since its last release/,
    );
    assert.equal(git('status', '--porcelain'), '');
  });

  test('changes nothing when the input is bad', () => {
    assert.throws(
      () => bumpVersions(root, 'config nope', 'minor'),
      /Unknown package/,
    );
    assert.equal(git('status', '--porcelain'), '');
  });
});

describe('command line', () => {
  function run(...args) {
    try {
      return {
        status: 0,
        stdout: execFileSync('node', [SCRIPT, ...args], {
          cwd: root,
          env: ENV,
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      };
    } catch (error) {
      return { status: error.status, stderr: error.stderr };
    }
  }

  test('bump writes the branch, title and body', () => {
    const out = path.join(root, '.out');
    const result = run('bump', 'config', 'patch', out);
    assert.equal(result.status, 0);
    assert.equal(
      fs.readFileSync(path.join(out, 'branch'), 'utf8'),
      'release/config-0.3.1',
    );
    assert.match(
      fs.readFileSync(path.join(out, 'title'), 'utf8'),
      /^Release @devmoods\/config@0.3.1, /,
    );
    assert.match(
      fs.readFileSync(path.join(out, 'body.md'), 'utf8'),
      /^Merge this PR/,
    );
  });

  test('notes prints the release notes', () => {
    write('packages/@devmoods/config/src/a.ts', 'a');
    commit('config: add a');
    const result = run('notes', 'packages/@devmoods/config', '0.3.1', 'HEAD');
    assert.match(result.stdout, /since `@devmoods\/config@0.3.0`/);
  });

  test('check-packages fails with a message', () => {
    const result = run('check-packages', 'packages/@devmoods/config');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /postgres is missing in PACKAGES/);
  });

  test('bump changes nothing without an out folder', () => {
    const result = run('bump', 'config', 'patch');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Say which folder/);
    assert.equal(git('status', '--porcelain'), '');
  });

  test('bump changes nothing when git fails', () => {
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    assert.throws(() => bumpVersions(root, 'config', 'patch'));
    assert.equal(readVersion('config'), '0.3.0');
  });

  test('fails with a message for an unknown command', () => {
    const result = run('nope');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown command nope/);
  });
});
