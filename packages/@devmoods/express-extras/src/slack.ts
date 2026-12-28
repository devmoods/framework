import { config } from '@devmoods/config';
import { createFetch, HttpError } from '@devmoods/fetch';

import { getLogger } from './logger.js';

const logger = getLogger('slack');

export interface SlackOptions {
  webhookUrl?: string;
  dryRun?: boolean;
}

/**
 * Thrown when a message could not be posted. The webhook URL is a secret, and
 * the error from `fetch` can have it in the message, the stack, the cause and
 * the response. So nothing is copied from that error but the HTTP status, or
 * a code like `ECONNREFUSED`, which is put in the message.
 */
export class SlackError extends Error {
  /**
   * The HTTP status the webhook answered with. `undefined` when there was no
   * answer, or a good answer that broke off. It is not named `status`, as the
   * router answers with the `status` of an error: a 404 from Slack is not a
   * 404 from the app.
   */
  readonly httpStatus: number | undefined;

  constructor(message: string, httpStatus?: number) {
    super(message);
    this.name = 'SlackError';
    this.httpStatus = httpStatus;
  }
}

function toSlackError(error: any): SlackError {
  if (error instanceof HttpError) {
    const { status } = error.response;
    return new SlackError(
      `Slack: the webhook answered with HTTP ${status}`,
      status,
    );
  }

  // `fetch` puts the reason in the cause. Only a plain code is safe to show.
  const code = error?.cause?.code;
  const reason =
    typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code)
      ? ` (${code})`
      : '';
  return new SlackError(`Slack: the request to the webhook failed${reason}`);
}

type Message = string;
type Blocks = unknown[];

/**
 * Send messages to Slack using Incoming Webhooks
 *
 * This can also be used to post messages to Discord
 * as they have more or less compatible webhooks.
 * Just append `/slack` after the webhook url for your channel.
 *
 * Returns a HTTP Client wrapper with a function
 * `postMessage` that can be used to send a message
 * to the channel configured for the webhook.
 *
 * See https://api.slack.com/messaging/webhooks
 */
export function createSlack({
  webhookUrl = config.SLACK_WEBHOOK_URL,
  dryRun = process.env.NODE_ENV !== 'production',
}: SlackOptions = {}) {
  const fetch = createFetch();

  /**
   * Post a message to Slack
   *
   * `message` can be formatted using [mrkdown](https://api.slack.com/reference/surfaces/formatting#basics).
   *
   * Rejects with a `SlackError`, without the webhook URL, when the request
   * fails or the webhook answers with an error.
   *
   * @param message
   */
  async function postMessage(message: Message, blocks?: Blocks) {
    if (dryRun) {
      logger.info('slack post message (dry run)', { message });
      return;
    }

    if (!webhookUrl) {
      throw new Error('Slack: missing webhook URL');
    }

    const body = JSON.stringify({ text: message, blocks });

    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body,
      });

      return response.jsonData;
    } catch (error) {
      const slackError = toSlackError(error);
      logger.error(slackError);
      throw slackError;
    }
  }

  return {
    postMessage,
  };
}
