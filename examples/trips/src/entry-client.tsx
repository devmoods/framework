import { createRoot } from 'react-dom/client';

import { App } from './frontend/App.js';

createRoot(document.getElementById('root')!).render(<App />);

// Only in production: in development it would hide changes.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/service-worker.js');
}
