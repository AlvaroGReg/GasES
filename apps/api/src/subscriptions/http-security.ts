import { subscriptionClientIp } from './request-security';

type Request = { path: string; ip?: string; secure?: boolean; hostname?: string; headers?: Record<string, string | string[] | undefined> };
type Response = {
  setHeader(name: string, value: string): void;
  status(code: number): Response;
  json(body: object): void;
};

// Registered before body parsing so even malformed JSON receives these headers.
export function subscriptionHttpSecurity(req: Request, res: Response, next: () => void): void {
  const path = req.path.toLowerCase();
  if (path !== '/subscriptions' && !path.startsWith('/subscriptions/') &&
    path !== '/operator/subscriptions' && !path.startsWith('/operator/subscriptions/')) return next();
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!subscriptionClientIp(req)) {
    res.status(503).json({ statusCode: 503, message: 'Subscription service unavailable.' });
    return;
  }
  next();
}
