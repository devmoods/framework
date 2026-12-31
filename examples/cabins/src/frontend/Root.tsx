import '@devmoods/ui/global.css';
import '@devmoods/ui/styles.css';
import '@fontsource-variable/figtree/index.css';
import '@fontsource/young-serif/index.css';
import './index.css';
import {
  ErrorBoundary,
  LocaleProvider,
  ThemeProvider,
  ToastProvider,
  createTheme,
} from '@devmoods/ui';
import { type ReactNode, StrictMode } from 'react';

const theme = createTheme({
  fonts: {
    base: "'Figtree Variable', 'Avenir Next', sans-serif",
    heading: "'Young Serif', Georgia, serif",
  },
  colors: {
    base: '#ffffff',
    primary: '#24483e',
    secondary: '#c9b458',
    linkText: '#24483e',
  },
  borderRadius: { s: '4px', m: '8px' },
});

export function Root({ children }: { children: ReactNode }) {
  return (
    <StrictMode>
      <ErrorBoundary>
        <LocaleProvider locale="en-GB">
          <ThemeProvider theme={theme}>
            <ToastProvider>{children}</ToastProvider>
          </ThemeProvider>
        </LocaleProvider>
      </ErrorBoundary>
    </StrictMode>
  );
}
