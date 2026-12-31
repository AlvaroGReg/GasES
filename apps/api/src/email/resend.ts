export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export type MailOutcome =
  | { status: 'accepted' }
  | { status: 'rejected'; responseCode: number }
  | { status: 'uncertain' };

export interface ResendConfig {
  apiKey: string;
  from: string;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function mailbox(value: string | undefined, name: string): string {
  const result = value?.trim();
  if (!result || !/^[^\s@<>,";]+@[^\s@<>,";]+\.[^\s@<>,";]+$/.test(result)) {
    throw new Error(`${name} must be a mailbox address`);
  }
  return result;
}

/** Read only when delivery is explicitly enabled; never include secrets in errors. */
export function readResendConfig(env: NodeJS.ProcessEnv): ResendConfig {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) throw new Error('RESEND_API_KEY is required');
  return { apiKey, from: mailbox(env.RESEND_FROM, 'RESEND_FROM') };
}

/** One recipient per request. No client retries: ambiguous outcomes must not duplicate mail. */
export class ResendAdapter {
  constructor(
    private readonly config: ResendConfig,
    private readonly fetcher: FetchLike = fetch,
  ) {}

  async send(message: MailMessage): Promise<MailOutcome> {
    const to = mailbox(message.to, 'to');
    try {
      const response = await this.fetcher('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: this.config.from, to: [to], subject: message.subject, text: message.text,
          ...(message.html ? { html: message.html } : {}),
        }),
      });
      if (response.status >= 200 && response.status < 300) {
        const body: unknown = await response.json();
        return body && typeof body === 'object' && typeof (body as { id?: unknown }).id === 'string'
          ? { status: 'accepted' }
          : { status: 'uncertain' };
      }
      if (response.status >= 400 && response.status < 500) {
        return { status: 'rejected', responseCode: response.status };
      }
      return { status: 'uncertain' };
    } catch {
      return { status: 'uncertain' };
    }
  }
}

export function createResendAdapter(env: NodeJS.ProcessEnv): ResendAdapter {
  return new ResendAdapter(readResendConfig(env));
}
