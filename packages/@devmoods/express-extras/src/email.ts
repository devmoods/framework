import { config } from '@devmoods/config';
import * as nodemailer from 'nodemailer';

import { getLogger } from './logger.js';

const logger = getLogger('email');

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
  onEmailSent?: (payload: Record<string, any>) => void | Promise<void>;
}

export interface SendEmailOptions extends nodemailer.SendMailOptions {
  message: string;
}

export function createEmail({
  host = config.EMAIL_HOST,
  port = config.EMAIL_PORT,
  user = config.EMAIL_USER,
  pass = config.EMAIL_PASS,
  senderName = config.EMAIL_SENDER_NAME,
  senderAddress = config.EMAIL_SENDER_ADDRESS,
  requireTLS = config.EMAIL_REQUIRE_TLS,
  onEmailSent,
}: EmailOptions = {}) {
  const transporter = nodemailer.createTransport({
    host,
    port,
    // Port 465 uses TLS from the start. Other ports upgrade with STARTTLS.
    secure: port === 465,
    requireTLS,
    auth: user && pass ? { user, pass } : undefined,
  });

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
