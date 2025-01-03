import * as nodemailer from 'nodemailer';

import { config } from './config.js';
import { getLogger } from './logger.js';

const logger = getLogger('email');

export interface EmailOptions {
  host?: string;
  port?: string;
  user?: string;
  pass?: string;
  senderName?: string;
  senderAddress?: string;
  onEmailSent?: (payload: Record<string, any>) => void | Promise<void>;
}

export interface SendEmailOptions extends nodemailer.SendMailOptions {
  message: string;
}

export function createEmail({
  host = config.value.EMAIL_HOST,
  port = config.value.EMAIL_PORT,
  user = config.value.EMAIL_USER,
  pass = config.value.EMAIL_PASS,
  senderName = config.value.EMAIL_SENDER_NAME,
  senderAddress = config.value.EMAIL_SENDER_ADDRESS,
  onEmailSent,
}: EmailOptions = {}) {
  const transporter = nodemailer.createTransport({
    host,
    port: parseInt(port || '587', 10),
    secure: false,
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
