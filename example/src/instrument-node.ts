import * as Sentry from '@sentry/node';

import { sentryOptions } from '../../dist/sentry.js';

Sentry.init(sentryOptions());
