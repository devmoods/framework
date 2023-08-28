import * as nodemailer from 'nodemailer';

import { getLogger } from './logger.js';

const logger = getLogger('email');

export interface EmailOptions {
  host?: string;
  port?: string;
  user?: string;
  pass?: string;
  senderName: string;
  senderAddress: string;
}

export interface SendEmailOptions extends nodemailer.SendMailOptions {
  message: string;
}

export function createEmail({
  host,
  port,
  user,
  pass,
  senderName,
  senderAddress,
}: EmailOptions) {
  const transporter = nodemailer.createTransport({
    host,
    port: parseInt(port || '587', 10),
    secure: false,
    auth: { user, pass },
  });

  const outbox: Record<string, any>[] = [];

  const send = async ({ to, subject, message, ...rest }: SendEmailOptions) => {
    const payload = {
      from: `${senderName} <${senderAddress}>`,
      to,
      subject,
      text: message, // plain text,
      ...rest,
    };

    const result = await transporter.sendMail(payload);

    outbox.push(payload);
    if (outbox.length > 5) {
      outbox.shift();
    }

    logger.info('email-sent', { email: result });
  };

  return {
    send,
    transporter,
    get outbox() {
      return outbox;
    },
  };
}
