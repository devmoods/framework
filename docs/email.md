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

When `send` is done, the connection to the SMTP server stays open for one
second, and the next email can use it. So many emails in a row, like login codes
from a worker, go out faster. Emails sent at once do not wait for each other. An
email with its own `auth` always gets its own connection. A script that sends
emails can take one second more to end. To end it at once, call
`email.transporter.close()` after the last email. `send` throws after that,
but not for an email with its own `auth`.

If a job sends to a mailbox that does not exist, see how to
[skip retries for a permanent error](jobs.md#skip-retries-for-a-permanent-error).

### Without a mail server

In development, set `EMAIL_DIR` (or pass `dir`) to save the emails in a folder
and not send them:

```bash
EMAIL_DIR=.cache/emails
```

Each email is a text file with the sender, the recipients, the subject and the
text. A relative path starts in the folder the process runs in. An app and a
worker that run in the same folder save to the same place. The log line
`email-sent` has the path of the file. When the file can not be saved, `send`
throws. To read the newest email:

```bash
cat "$(ls .cache/emails/*.txt | tail -1)"
```

- The files can have login codes and links. Put the folder in `.gitignore`.
- Old files are not removed. You can delete the folder at any time.
- HTML and attachments are not saved. To see them, or to test SMTP, leave
  `EMAIL_DIR` empty and run a mail server like
  [Mailpit](https://mailpit.axllent.org).
- With `NODE_ENV=production`, `EMAIL_DIR` is not used, and emails go to SMTP.
- Do not set it on a server without `NODE_ENV=production`, like staging: `send`
  works, but nobody gets the emails.

### In tests

Replace `send` with `vi.spyOn(email, 'send').mockResolvedValue()`. When a job
sends the email, run the job in the test too, see [Testing](jobs.md#testing).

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
