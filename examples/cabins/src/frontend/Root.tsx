import '@devmoods/ui/global.css';
import '@devmoods/ui/styles.css';
import './index.css';
import {
  ErrorBoundary,
  LocaleProvider,
  ThemeProvider,
  ToastProvider,
  createTheme,
} from '@devmoods/ui';
import { Helmet, HelmetProvider } from '@devmoods/ui/helmet';
import { type ComponentProps, type ReactNode, StrictMode } from 'react';

const theme = createTheme({
  fonts: {
    base: "'Figtree', 'Avenir Next', sans-serif",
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

type HelmetServerStateCallback = NonNullable<
  ComponentProps<typeof HelmetProvider>['onServerState']
>;

export type HelmetServerState = Parameters<HelmetServerStateCallback>[0];

interface RootProps {
  onHelmetServerState?: (state: HelmetServerState) => void;
  children: ReactNode;
}

export function Root({ children, onHelmetServerState }: RootProps) {
  return (
    <StrictMode>
      <HelmetProvider onServerState={onHelmetServerState}>
        <ErrorBoundary>
          <Helmet titleTemplate="%s | Varde" />
          <LocaleProvider locale="en-GB">
            <ThemeProvider theme={theme}>
              <ToastProvider>{children}</ToastProvider>
            </ThemeProvider>
          </LocaleProvider>
        </ErrorBoundary>
      </HelmetProvider>
    </StrictMode>
  );
}
