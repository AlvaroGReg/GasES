import { createTransport } from 'nodemailer';

export interface SmtpConfig {
  username: string;
  password: string;
  from: string;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

export type MailOutcome =
  | { status: 'accepted' }
  | { status: 'rejected'; responseCode: number }
  | { status: 'uncertain' };

interface SendResult {
  accepted: unknown[];
  rejected: unknown[];
  response?: string;
}

export interface MailTransport {
  sendMail(message: {
    from: string;
    to: string;
    subject: string;
    text: string;
  }): Promise<SendResult>;
}

function mailbox(value: string | undefined, name: string): string {
  const result = value?.trim();
  if (!result || !/^[^\s@<>,";]+@[^\s@<>,";]+\.[^\s@<>,";]+$/.test(result)) {
    throw new Error(`${name} must be a mailbox address`);
  }
  return result;
}

/** Read only when explicitly enabling the adapter; never include secrets in errors. */
export function readIonosSmtpConfig(env: NodeJS.ProcessEnv): SmtpConfig {
  const username = mailbox(env.SMTP_USERNAME, 'SMTP_USERNAME');
  const from = mailbox(env.SMTP_FROM, 'SMTP_FROM');
  const password = env.SMTP_PASSWORD;
  if (!password || !password.trim()) {
    throw new Error('SMTP_PASSWORD is required');
  }
  if (username.toLowerCase() !== from.toLowerCase()) {
    throw new Error('SMTP_FROM must match SMTP_USERNAME');
  }
  return { username, password, from };
}

export function createIonosSmtpAdapter(config: SmtpConfig): IonosSmtpAdapter {
  const transport = createTransport({
    host: 'smtp.ionos.es',
    port: 465,
    secure: true,
    auth: { user: config.username, pass: config.password },
  });
  return new IonosSmtpAdapter(config.from, transport);
}

/** One envelope recipient per send; acceptance means SMTP acceptance, not delivery. */
export class IonosSmtpAdapter {
  constructor(
    private readonly from: string,
    private readonly transport: MailTransport,
  ) {}

  async send(message: MailMessage): Promise<MailOutcome> {
    const to = mailbox(message.to, 'to');
    try {
      const result = await this.transport.sendMail({ ...message, to, from: this.from });
      if (
        result.accepted.length === 1 &&
        typeof result.accepted[0] === 'string' &&
        result.accepted[0].toLowerCase() === to.toLowerCase() &&
        result.rejected.length === 0 &&
        /^2\d\d(?:[ -]|$)/.test(result.response ?? '')
      ) {
        return { status: 'accepted' };
      }
      return { status: 'uncertain' };
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null) {
        const smtpError = error as { responseCode?: unknown; response?: unknown; command?: unknown };
        const code = smtpError.responseCode;
        if (
          typeof code === 'number' &&
          Number.isInteger(code) &&
          code >= 400 &&
          code <= 599 &&
          typeof smtpError.response === 'string' &&
          smtpError.response.startsWith(`${code} `) &&
          typeof smtpError.command === 'string' &&
          /^(CONN|EHLO|HELO|AUTH|MAIL FROM|RCPT TO|DATA|DATA END)(\s|$)/i.test(smtpError.command)
        ) {
          return { status: 'rejected', responseCode: code };
        }
      }
      return { status: 'uncertain' };
    }
  }
}
