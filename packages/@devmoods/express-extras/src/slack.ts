import { config } from '@devmoods/config';
import { createFetch } from '@devmoods/fetch';

import { getLogger } from './logger.js';

const logger = getLogger('slack');

export interface SlackOptions {
  webhookUrl?: string;
  dryRun?: boolean;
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

    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: message,
          blocks,
        }),
      });

      return response.jsonData;
    } catch (error: any) {
      logger.error(error);
      throw error;
    }
  }

  return {
    postMessage,
  };
}
