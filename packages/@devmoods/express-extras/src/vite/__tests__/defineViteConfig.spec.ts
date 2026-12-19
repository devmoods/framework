import {
  defineViteConfig,
  getAllowedHosts,
  getReactCompilerPreset,
  getWatchIgnored,
} from '../defineViteConfig.js';

test.each([true, false])('defineViteConfig', (ssr) => {
  expect(defineViteConfig({ ssr })).toBeDefined();
});

test('defineViteConfig uses absolute asset paths unless base is given', () => {
  // Relative paths give a blank page on nested URLs like /trips/1
  for (const ssr of [true, false]) {
    expect(defineViteConfig({ ssr }).base).toBe('/');
    expect(defineViteConfig({ ssr, base: '' }).base).toBe('');
  }
});

test('defineViteConfig loads sonda only when analyzing', async () => {
  expect(defineViteConfig({}).plugins).toContain(false);

  const { plugins = [] } = defineViteConfig({ analyze: true });
  // A PluginOption can be a promise, but tsgolint does not see it.
  // oxlint-disable-next-line typescript/await-thenable
  const resolved = await Promise.all(plugins);
  expect(resolved.flat()).toContainEqual(
    expect.objectContaining({ name: 'sonda/vite' }),
  );
});

test('getAllowedHosts allows the project folder and its subdomains', () => {
  expect(getAllowedHosts('/home/me/dev/myapp')).toEqual([
    'localhost',
    '127.0.0.1',
    '.myapp.local',
    '.myapp.test',
    '.ts.net',
  ]);
  expect(getAllowedHosts('/home/me/dev/myapp/')).toEqual([
    'localhost',
    '127.0.0.1',
    '.myapp.local',
    '.myapp.test',
    '.ts.net',
  ]);
});

test('allowedHosts is the Vite default unless given, in both ssr and non-ssr', () => {
  for (const ssr of [true, false]) {
    expect(defineViteConfig({ ssr }).server?.allowedHosts).toBeUndefined();
    expect(
      defineViteConfig({ ssr, allowedHosts: getAllowedHosts() }).server
        ?.allowedHosts,
    ).toEqual(getAllowedHosts());
    expect(
      defineViteConfig({ ssr, allowedHosts: true }).server?.allowedHosts,
    ).toBe(true);
  }
});

test('defineViteConfig proxies /api, or the paths given, to the app', () => {
  const target = `http://localhost:${process.env.PORT ?? 4000}`;
  expect(defineViteConfig({}).server?.proxy).toEqual({ '/api': target });
  expect(
    defineViteConfig({ proxy: ['/api', '/analytics.js'] }).server?.proxy,
  ).toEqual({ '/api': target, '/analytics.js': target });
  expect(defineViteConfig({ proxy: [] }).server?.proxy).toEqual({});
  expect(defineViteConfig({ ssr: true }).server?.proxy).toBeUndefined();
});

test('getAllowedHosts uses the project folder in a git worktree', () => {
  expect(getAllowedHosts('/home/me/dev/myapp/.worktrees/my-task')).toContain(
    '.myapp.local',
  );
  // Only the folder right under .worktrees is a worktree root
  expect(
    getAllowedHosts('/home/me/dev/myapp/.worktrees/my-task/example'),
  ).toContain('.example.local');
});

test('getWatchIgnored ignores the worktrees of the project only', () => {
  const [ignored] = getWatchIgnored('/home/me/dev/my(app)');

  expect(ignored('/home/me/dev/my(app)/.worktrees')).toBe(true);
  expect(ignored('/home/me/dev/my(app)/.worktrees/my-task/tsconfig.json')).toBe(
    true,
  );
  expect(ignored('/home/me/dev/my(app)/tsconfig.json')).toBe(false);
  expect(ignored('/home/me/dev/my(app)/.worktrees-old/a.ts')).toBe(false);
  expect(ignored('/home/me/dev/other/.worktrees/my-task/a.ts')).toBe(false);

  for (const ssr of [true, false]) {
    expect(defineViteConfig({ ssr }).server?.watch).toEqual({
      ignored: [expect.any(Function)],
    });
  }
});

test('getWatchIgnored watches the files when run inside a worktree', () => {
  const [ignored] = getWatchIgnored('/home/me/dev/myapp/.worktrees/my-task');

  expect(ignored('/home/me/dev/myapp/.worktrees/my-task/src/a.ts')).toBe(false);
  expect(ignored('/home/me/dev/myapp/.worktrees/my-task/tsconfig.json')).toBe(
    false,
  );
});

test('getReactCompilerPreset gives Babel an inline preset, not a file path', () => {
  const { preset, rolldown } = getReactCompilerPreset();

  // A path would be loaded with require(), which breaks under tsx
  expect(preset).toBeTypeOf('function');
  expect(preset()).toEqual({
    plugins: [[expect.stringContaining('babel-plugin-react-compiler'), {}]],
  });
  expect(rolldown).toBeDefined();
});
