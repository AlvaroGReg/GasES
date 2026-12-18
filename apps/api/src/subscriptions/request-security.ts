import { isIP } from 'node:net';

type Request = {
  ip?: string;
  secure?: boolean;
  hostname?: string;
  headers?: Record<string, string | string[] | undefined>;
};

// Railway's public HTTP edge replaces these headers. Private-network callers
// bypass it, so every service in the environment must be trusted.
export function subscriptionClientIp(req: Request, railway = Boolean(process.env.RAILWAY_ENVIRONMENT_NAME)): string | undefined {
  if (railway) {
    const ip = req.headers?.['x-real-ip'];
    const proto = req.headers?.['x-forwarded-proto'];
    return typeof ip === 'string' && isIP(ip) !== 0 && proto === 'https' ? ip : undefined;
  }
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip ?? '') &&
    ['localhost', '127.0.0.1', '::1', '[::1]'].includes(req.hostname ?? '');
  return req.ip && (req.secure || (process.env.NODE_ENV !== 'production' && local)) ? req.ip : undefined;
}
