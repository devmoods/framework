# Email and Slack

## Email

`createEmail()` makes an SMTP client from the `EMAIL_*` config. It throws when
the sender name or address is missing.

```typescript
const email = createEmail();
await email.send({ to: 'ola@example.com', subject: 'Hi', message: 'Hello' });
```

In production (`NODE_ENV=production`) it only sends over TLS. It uses
STARTTLS, or TLS from the start on port 465. When the SMTP server does not offer
TLS, `send` throws, and no login or mail is sent.

Set `EMAIL_REQUIRE_TLS` to `true` or `false` (or pass `requireTLS`) to choose
yourself, like `false` for Mailpit or a mail relay on localhost.

## Slack

`createSlack()` posts messages to a Slack webhook, for example for alerts. It
also works with Discord: add `/slack` to the end of the webhook URL.

```typescript
const slack = createSlack(); // webhookUrl defaults to SLACK_WEBHOOK_URL
await slack.postMessage('A new booking :tada:');
```

Outside production, `dryRun` is on by default, and messages are only logged.
When `dryRun` is off and there is no `webhookUrl`, `postMessage()` throws.

When the webhook answers with an error, or the request fails, `postMessage()`
logs and throws a `SlackError`. The webhook URL is a secret, so the error does
not have the URL, the request, the response or the error from `fetch`. It has:

- `httpStatus`: the HTTP status, like `404`. It is `undefined` when there was no
  answer, or when a good answer broke off. The message may still be posted then.
- `message`: with the status, or a code like `ECONNREFUSED` if there is one.

`@devmoods/sentry` does not record requests to Slack and Discord webhooks, see
[Logging](logging.md#webhook-urls).
