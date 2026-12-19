import {
  defineViteConfig,
  getAllowedHosts,
} from '@devmoods/express-extras/vite';

export default defineViteConfig({ ssr: true, allowedHosts: getAllowedHosts() });
