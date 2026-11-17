import {
  defineViteConfig,
  getAllowedHosts,
  getReactCompilerPreset,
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
  ]);
  expect(defineViteConfig({ ssr: true }).server?.allowedHosts).toEqual(
    getAllowedHosts(),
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

test('getReactCompilerPreset gives Babel an inline preset, not a file path', () => {
  const { preset, rolldown } = getReactCompilerPreset();

  // A path would be loaded with require(), which breaks under tsx
  expect(preset).toBeTypeOf('function');
  expect(preset()).toEqual({
    plugins: [[expect.stringContaining('babel-plugin-react-compiler'), {}]],
  });
  expect(rolldown).toBeDefined();
});
