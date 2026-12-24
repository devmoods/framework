import { createAdminRouter } from './api/app.js';

export { type AdminAction, type AdminRouterOptions } from './api/app.js';

export const admin = createAdminRouter;
