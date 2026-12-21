import { hexToRGBA, isDarkTheme } from '@devmoods/ui';

import { postgresAdminDarkTheme, postgresAdminTheme } from './theme.js';

function relativeLuminance(hex: string) {
  const [r, g, b] = hexToRGBA(hex)
    .slice(0, 3)
    .map((channel) => {
      const s = channel / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string) {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('defines paired light and dark themes with matching density tokens', () => {
  expect(isDarkTheme(postgresAdminTheme)).toBe(false);
  expect(isDarkTheme(postgresAdminDarkTheme)).toBe(true);

  expect(postgresAdminTheme.tokens.typography).toEqual(
    postgresAdminDarkTheme.tokens.typography,
  );
  expect(postgresAdminTheme.tokens.spacing).toEqual(
    postgresAdminDarkTheme.tokens.spacing,
  );
  expect(postgresAdminTheme.tokens.borderRadius).toEqual(
    postgresAdminDarkTheme.tokens.borderRadius,
  );
  expect(postgresAdminTheme.tokens.button).toEqual(
    postgresAdminDarkTheme.tokens.button,
  );
});

test('light and dark themes meet WCAG AA contrast for key text pairs', () => {
  for (const theme of [postgresAdminTheme, postgresAdminDarkTheme]) {
    const { colors } = theme.tokens;

    expect(
      contrastRatio(colors.primaryText, colors.surface),
    ).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colors.baseText, colors.base)).toBeGreaterThanOrEqual(
      4.5,
    );
    expect(
      contrastRatio(colors.onPrimary, colors.primary),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(colors.primary, colors.surface),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(colors.linkText, colors.surface),
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrastRatio(colors.formsText, colors.formsBackground),
    ).toBeGreaterThanOrEqual(4.5);
  }
});
