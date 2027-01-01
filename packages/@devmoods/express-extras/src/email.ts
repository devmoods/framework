import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

import { config } from '@devmoods/config';
import * as nodemailer from 'nodemailer';
import SMTPPool from 'nodemailer/lib/smtp-pool';
import SMTPTransport from 'nodemailer/lib/smtp-transport';

import { getLogger } from './logger.js';

const logger = getLogger('email');

/**
 * How long a connection waits for the next email. Short, since a script only
 * ends when its connections are closed, and since mail servers close idle
 * connections too.
 */
const SMTP_IDLE_MS = 1000;

export interface EmailOptions {
  host?: string;
  port?: number;
  user?: string;
  pass?: string;
  senderName?: string;
  senderAddress?: string;
  /**
   * Fail instead of sending without TLS. Defaults to `EMAIL_REQUIRE_TLS`,
   * which is on in production.
   */
  requireTLS?: boolean;
  /**
   * Save each email as a text file in this folder, and do not use SMTP.
   * Defaults to `EMAIL_DIR`. Not used in production.
   */
  dir?: string;
  onEmailSent?: (payload: Record<string, any>) => void | Promise<void>;
}

export interface SendEmailOptions extends nodemailer.SendMailOptions {
  message: string;
}

function createFileTransporter(dir: string) {
  const folder = path.resolve(dir);

  async function save(
    mail: nodemailer.MailMessage<nodemailer.SMTPSentMessageInfo>,
  ): Promise<nodemailer.SMTPSentMessageInfo> {
    const envelope = mail.message.getEnvelope();
    if (envelope.to.length === 0) {
      // SMTP refuses it too, so the mistake is seen before production
      throw new Error('Email: no recipients');
    }

    // One line, so it can not look like another header
    const subject = (mail.data.subject ?? '').replaceAll(/\s+/g, ' ');
    const text = await mail.resolveContent(mail.data, 'text');

    // Starts with the time, so the last file in the list is the newest email
    const time = new Date().toISOString().replaceAll(/[:.]/g, '-');
    const file = path.join(folder, `${time}-${randomUUID()}.txt`);

    const content = [
      `From: ${envelope.from}`,
      `To: ${envelope.to.join(', ')}`,
      `Subject: ${subject}`,
      '',
      text,
      '',
    ].join('\n');

    // Only for the user that runs the app: emails can have login codes
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(file, content, { mode: 0o600 });

    return {
      envelope,
      messageId: mail.message.messageId(),
      accepted: envelope.to,
      rejected: [],
      envelopeTime: 0,
      messageTime: 0,
      messageSize: Buffer.byteLength(content),
      response: `Saved in ${file}`,
    };
  }

  return nodemailer.createTransport<
    nodemailer.SMTPSentMessageInfo,
    nodemailer.SMTPTransportOptions
  >({
    name: 'file',
    version: '1',
    send(mail, callback) {
      save(mail).then((info) => callback(null, info), callback);
    },
  });
}

/**
 * Sends an email on a connection that is open and free, or else on a new one.
 * To connect with TLS and log in takes more round trips than to send a short
 * email, so this helps a worker that sends many in a row.
 */
class ReusedSmtpTransport extends SMTPPool {
  constructor(options: nodemailer.SMTPTransportOptions) {
    super({
      ...options,
      // Emails sent at once do not wait for each other
      maxConnections: Infinity,
      // Once more on a new connection, if the server closes the connection
      // before it gets any of the email
      maxRequeues: 1,
      idleTimeout: SMTP_IDLE_MS,
    });
  }

  override send(...[mail, callback]: Parameters<SMTPPool['send']>) {
    if (!mail.data.auth) {
      return super.send(mail, callback);
    }

    // The pool has one login for all emails, and ignores the one of the email
    const transport = new SMTPTransport(this.options);
    transport.mailer = this.mailer;
    transport.getSocket = this.getSocket;
    transport.send(mail, callback);

    return true;
  }
}

export function createEmail({
  host = config.EMAIL_HOST,
  port = config.EMAIL_PORT,
  user = config.EMAIL_USER,
  pass = config.EMAIL_PASS,
  senderName = config.EMAIL_SENDER_NAME,
  senderAddress = config.EMAIL_SENDER_ADDRESS,
  requireTLS = config.EMAIL_REQUIRE_TLS,
  dir = config.EMAIL_DIR,
  onEmailSent,
}: EmailOptions = {}) {
  const transporter =
    dir && process.env.NODE_ENV !== 'production'
      ? createFileTransporter(dir)
      : nodemailer.createTransport<
          nodemailer.SMTPSentMessageInfo,
          nodemailer.SMTPTransportOptions
        >(
          new ReusedSmtpTransport({
            host,
            port,
            // Port 465 uses TLS from the start. Other ports upgrade with STARTTLS.
            secure: port === 465,
            requireTLS,
            auth: user && pass ? { user, pass } : undefined,
          }),
        );

  if (!senderName || !senderAddress) {
    throw new Error('Email: missing sender name or address');
  }

  const send = async ({ to, subject, message, ...rest }: SendEmailOptions) => {
    const payload = {
      from: `${senderName} <${senderAddress}>`,
      to,
      subject,
      text: message, // plain text,
      ...rest,
    };

    const result = await transporter.sendMail(payload);

    await onEmailSent?.(payload);

    logger.info('email-sent', { email: result });
  };

  return {
    send,
    transporter,
  };
}
