import '@devmoods/ui/global.css';
import '@devmoods/ui/styles.css';

import './index.scss';

import {
  ErrorBoundary,
  ThemeProvider,
  ToastProvider,
  createTheme,
} from '@devmoods/ui';
import { FormConfigProvider } from '@devmoods/ui/forms';
import { widgets as defaultWidgets } from '@devmoods/ui/forms/widgets';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';

import { ForeignKeyWidget } from './ForeignKeyWidget.js';

const theme = createTheme({
  colors: {
    primary: '#2a2f3b',
  },
});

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
            <ThemeProvider theme={theme}>
              <ToastProvider>{children}</ToastProvider>
            </ThemeProvider>
          </QueryClientProvider>
        </FormConfigProvider>
      </ErrorBoundary>
    </StrictMode>
  );
}
