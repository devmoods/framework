import '@devmoods/ui/global.css';
import '@devmoods/ui/styles.css';
import './index.scss';
import { FormConfigProvider } from '@devmoods/forms';
import { widgets as defaultWidgets } from '@devmoods/forms-ui';
import { ErrorBoundary, ThemeProvider, ToastProvider } from '@devmoods/ui';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';

import { ForeignKeyWidget } from './ForeignKeyWidget.js';
import { postgresAdminDarkTheme, postgresAdminTheme } from './theme.js';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: false,
      refetchOnWindowFocus: false,
    },
  },
});

const widgets = {
  ...defaultWidgets,
  ForeignKeyWidget,
};

export function Root({ children }: { children: React.ReactNode }) {
  return (
    <StrictMode>
      <ErrorBoundary>
        <FormConfigProvider widgets={widgets}>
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
        </FormConfigProvider>
      </ErrorBoundary>
    </StrictMode>
  );
}
