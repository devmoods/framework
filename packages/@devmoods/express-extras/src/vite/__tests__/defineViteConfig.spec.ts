import {
  defineViteConfig,
  getAllowedHosts,
  getReactCompilerPreset,
  getWatchIgnored,
} from '../defineViteConfig.js';

test.each([true, false])('defineViteConfig', (ssr) => {
  expect(defineViteConfig({ ssr })).toBeDefined();
});

test('defineViteConfig loads sonda only when analyzing', async () => {
  expect(defineViteConfig({}).plugins).toContain(false);

  const plugins = await Promise.all(
    defineViteConfig({ analyze: true }).plugins ?? [],
  );
  expect(plugins.flat()).toContainEqual(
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
  expect(defineViteConfig({ ssr: true }).server?.allowedHosts).toEqual(
    getAllowedHosts(),
  );
});

test('getAllowedHosts allows tailnet hosts in both ssr and non-ssr', () => {
  expect(defineViteConfig({ ssr: true }).server?.allowedHosts).toContain(
    '.ts.net',
  );
  expect(defineViteConfig({ ssr: false }).server?.allowedHosts).toContain(
    '.ts.net',
  );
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
