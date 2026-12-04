import { isIP } from 'node:net';

// Accept only explicit addresses or CIDRs, never Express shortcuts or hop counts.
export function trustedProxies(value: string | undefined): string[] {
  if (value === undefined || value.trim() === '') return [];
  return value.split(',').map((part) => {
    const entry = part.trim();
    const pieces = entry.split('/');
    const version = isIP(pieces[0]);
    const prefix = pieces[1];
    if (!version || pieces.length > 2 || (prefix !== undefined &&
      (!/^(0|[1-9]\d*)$/.test(prefix) || Number(prefix) > (version === 4 ? 32 : 128)))) {
      throw new Error('TRUSTED_PROXIES must contain only IP addresses or CIDR ranges');
    }
    return entry;
  });
}

type Request = { path: string; ip?: string; secure?: boolean; hostname?: string };
type Response = {
  setHeader(name: string, value: string): void;
  status(code: number): Response;
  json(body: object): void;
};

// Registered before body parsing so even malformed JSON receives these headers.
export function subscriptionHttpSecurity(req: Request, res: Response, next: () => void): void {
  const path = req.path.toLowerCase();
  if (path !== '/subscriptions' && !path.startsWith('/subscriptions/')) return next();
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip ?? '') &&
    ['localhost', '127.0.0.1', '::1', '[::1]'].includes(req.hostname ?? '');
  if (!req.ip || (!req.secure && !(process.env.NODE_ENV !== 'production' && local))) {
    res.status(503).json({ statusCode: 503, message: 'Subscription service unavailable.' });
    return;
  }
  next();
}
