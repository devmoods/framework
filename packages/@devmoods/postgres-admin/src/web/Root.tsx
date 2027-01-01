import '@devmoods/ui/global.css';
import '@devmoods/ui/styles.css';
import './index.scss';
import { ErrorBoundary, ThemeProvider, ToastProvider } from '@devmoods/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';

import { postgresAdminDarkTheme, postgresAdminTheme } from './theme.js';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

export function Root({ children }: { children: React.ReactNode }) {
  return (
    <StrictMode>
      <ErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <ThemeProvider
            theme={postgresAdminTheme}
            darkTheme={postgresAdminDarkTheme}
            allowDarkMode
            respectDefaultDarkMode
          >
            <ToastProvider>{children}</ToastProvider>
          </ThemeProvider>
        </QueryClientProvider>
      </ErrorBoundary>
    </StrictMode>
  );
}
