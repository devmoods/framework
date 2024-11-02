import * as Sentry from '@sentry/node';

import { sentryOptions } from '../../src/sentry.js';

Sentry.init(sentryOptions());
