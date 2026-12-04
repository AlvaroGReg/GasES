import {
  BadRequestException, Body, CallHandler, Controller, ExecutionContext, Get, Header, HttpCode, Injectable, Module,
  NestInterceptor, OnModuleDestroy, OnModuleInit, Post, ServiceUnavailableException, UseInterceptors, Req, Res, HttpException, Inject, Optional,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Pool } from 'pg';
import { getEligibleProvinces } from './subscriptions/eligible-provinces';
import { validateNewSubscription } from './subscriptions/subscription-input';
import { migrateSubscriptions } from './subscriptions/migration';
import { CancellationUnavailableError, preparePendingForMail, SubscriptionConfigurationRepository } from './subscriptions/configuration-repository';
import { checkCreationLimit, checkEndpointLimit, creationRateLimitSchema, endpointRateLimitSchema, readRateLimitConfig } from './subscriptions/rate-limit';
import { ConfirmationMail, hashSubscriptionToken, migrateConfirmationAttempts, PostgresConfirmationReservation } from './subscriptions/confirmation-mail';
import { createIonosSmtpAdapter, readIonosSmtpConfig } from './smtp/ionos-smtp';
import { PeriodicConsumer } from './subscriptions/periodic-consumer';
import { PriceDataService } from './price-data.service';

// Kept separate from the ingestion schema so the API owns subscription storage.
export const SUBSCRIPTIONS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS subscriptions (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    email TEXT NOT NULL,
    province_id TEXT NOT NULL,
    target_price NUMERIC(12,4) NOT NULL CHECK (target_price > 0),
    cancellation_token_hash TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    cancelled_at TIMESTAMPTZ NULL
  );
  CREATE INDEX IF NOT EXISTS subscriptions_active_email_idx
    ON subscriptions (email) WHERE cancelled_at IS NULL;
`;

export interface SubscriptionInput {
  email: string;
  provinceId: string;
  targetPrice: string;
}

export function validateSubscription(value: unknown): SubscriptionInput {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestException('Invalid subscription.');
  }
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !['email', 'provinceId', 'targetPrice'].includes(key)) ||
      typeof input.email !== 'string' || typeof input.provinceId !== 'string' ||
      typeof input.targetPrice !== 'string') {
    throw new BadRequestException('Invalid subscription.');
  }
  const email = input.email.trim().toLowerCase();
  // Deliberately accept a conservative ASCII mailbox syntax, not header syntax.
  if (email.length > 254 || !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(email) ||
      email.split('@')[0].length > 64 || email.split('@')[0].startsWith('.') ||
      email.split('@')[0].endsWith('.') || email.includes('..') ||
      email.split('@')[1].split('.').some((label) => label.length > 63)) {
    throw new BadRequestException('Invalid email address.');
  }
  if (!/^\d{1,2}$/.test(input.provinceId) ||
      Number(input.provinceId) < 1 || Number(input.provinceId) > 52) {
    throw new BadRequestException('Invalid province ID.');
  }
  if (!/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/.test(input.targetPrice) ||
      Number(input.targetPrice) <= 0) {
    throw new BadRequestException('Invalid target price.');
  }
  return { email, provinceId: input.provinceId, targetPrice: input.targetPrice };
}

function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

@Injectable()
export class SubscriptionsService implements OnModuleInit, OnModuleDestroy {
  private readonly pool = new Pool({ connectionString: process.env.DATABASE_URL });
  private readonly rateLimits = readRateLimitConfig(process.env);
  // Explicitly injected in tests; production delivery remains disabled until
  // SMTP and the remaining dispatch safeguards have been verified.
  constructor(@Optional() @Inject('CONFIRMATION_MAIL') private confirmationMail?: ConfirmationMail) {}

  async onModuleInit(): Promise<void> {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set for the API.');
    await this.pool.query(SUBSCRIPTIONS_SCHEMA);
    await migrateSubscriptions(this.pool);
    await this.pool.query(creationRateLimitSchema);
    await this.pool.query(endpointRateLimitSchema);
    await migrateConfirmationAttempts(this.pool);
    if (!this.confirmationMail && process.env.SUBSCRIPTION_CONFIRMATION_ENABLED === 'true') {
      const smtp = createIonosSmtpAdapter(readIonosSmtpConfig(process.env));
      if (!process.env.WEB_ORIGIN) throw new Error('WEB_ORIGIN is required for confirmation links.');
      this.confirmationMail = new ConfirmationMail(
        new PostgresConfirmationReservation(this.pool, preparePendingForMail),
        { async send(message) { return (await smtp.send(message)).status; } },
        process.env.WEB_ORIGIN,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  async eligibleProvinces() {
    try {
      return await getEligibleProvinces(this.pool);
    } catch {
      throw new ServiceUnavailableException('Provincial eligibility is unavailable.');
    }
  }

  // Internal seam for a future confirmation-mail orchestration. Never activates
  // a configuration; the HTTP endpoint remains closed until that exists.
  async preparePending(body: unknown): Promise<void> {
    const result = validateNewSubscription(body);
    if (!result.valid) throw new BadRequestException({ message: 'Invalid subscription.', errors: result.errors });
    if (result.value.provincial) {
      const { provinces } = await this.eligibleProvinces();
      if (!provinces.some((province) => province.provinceId === result.value.provincial?.provinceId)) {
        throw new BadRequestException({ message: 'Invalid subscription.', errors: { 'provincial.provinceId': 'Province is not eligible.' } });
      }
    }
    await new SubscriptionConfigurationRepository(this.pool).replacePending(result.value);
  }

  async create(body: unknown, ip: string): Promise<{ message: string }> {
    const result = validateNewSubscription(body);
    if (!result.valid) throw new BadRequestException({ message: 'Invalid subscription.', errors: result.errors });
    if (result.value.provincial) {
      const { provinces } = await this.eligibleProvinces();
      if (!provinces.some((province) => province.provinceId === result.value.provincial?.provinceId)) {
        throw new BadRequestException({ message: 'Invalid subscription.', errors: { 'provincial.provinceId': 'Province is not eligible.' } });
      }
    }
    if (!this.confirmationMail) throw new ServiceUnavailableException('Subscription confirmation is not available.');
    try {
      const limit = await checkCreationLimit(this.pool, ip, result.value.email, this.rateLimits);
      if (limit.kind === 'ip-limited') throw new LimitExceeded(limit.retryAfterSeconds);
      if (limit.kind === 'allowed') await this.confirmationMail.submit(result.value);
    } catch (error) {
      if (error instanceof LimitExceeded) throw error;
      throw new ServiceUnavailableException('Subscription service unavailable.');
    }
    return { message: 'If eligible, further instructions will be sent.' };
  }

  async tokenLimit(endpoint: 'confirm' | 'cancel', ip: string): Promise<void> {
    try {
      const limit = await checkEndpointLimit(this.pool, endpoint, ip, this.rateLimits.endpointIp);
      if (limit.kind === 'ip-limited') throw new LimitExceeded(limit.retryAfterSeconds);
    } catch (error) {
      if (error instanceof LimitExceeded) throw error;
      throw new ServiceUnavailableException('Subscription service unavailable.');
    }
  }

  async confirm(body: unknown): Promise<void> {
    const token = validateToken(body);
    let confirmed: boolean;
    try { confirmed = await new SubscriptionConfigurationRepository(this.pool).confirm(hashSubscriptionToken(token)); }
    catch { throw new ServiceUnavailableException('Subscription service unavailable.'); }
    if (!confirmed) throw new BadRequestException('Invalid confirmation request.');
  }

  async cancelToken(body: unknown): Promise<void> {
    const token = validateToken(body);
    try { await new SubscriptionConfigurationRepository(this.pool).cancel(hashSubscriptionToken(token)); }
    catch (error) {
      if (error instanceof CancellationUnavailableError) throw new ServiceUnavailableException('Cancellation temporarily unavailable; please retry.');
      throw new ServiceUnavailableException('Subscription service unavailable.');
    }
  }

  async cancel(body: unknown): Promise<void> {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== 1 ||
        typeof (body as Record<string, unknown>).cancellationToken !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test((body as { cancellationToken: string }).cancellationToken)) {
      throw new BadRequestException('Invalid cancellation request.');
    }
    const token = (body as { cancellationToken: string }).cancellationToken;
    const client = await this.pool.connect();
    let destroy = false;
    try {
      await client.query('BEGIN');
      // Same global lock as dispatch, held through commit. Never acknowledge a
      // cancellation while dispatch is working from an earlier active list.
      const lock = await client.query<{ locked: boolean }>(
        "SELECT pg_try_advisory_xact_lock(hashtextextended('gases-alert-dispatch-v1', 0)) AS locked",
      );
      if (!lock.rows[0]?.locked) throw new ServiceUnavailableException('Cancellation temporarily unavailable; please retry.');
      // A lost dispatch connection releases its session lock even if SMTP is
      // still in flight. Its durable reservation is therefore a global barrier.
      const reservations = await client.query<{ pending: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM alert_dispatch_attempts WHERE status = 'reserved') AS pending",
      );
      if (reservations.rows[0]?.pending !== false) {
        throw new ServiceUnavailableException('Cancellation temporarily unavailable; please retry.');
      }
      await client.query(
        `UPDATE subscriptions SET cancelled_at = now()
         WHERE cancellation_token_hash = $1 AND cancelled_at IS NULL`,
        [tokenHash(token)],
      );
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { destroy = true; }
      throw error;
    } finally {
      client.release(destroy);
    }
  }
}

@Injectable()
class SubscriptionNoStoreInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    const response = context.switchToHttp().getResponse<{ setHeader(name: string, value: string): void }>();
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    return next.handle();
  }
}

class LimitExceeded extends HttpException {
  constructor(readonly retryAfter: number) { super('Too many requests.', 429); }
}

function validateToken(body: unknown): string {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
    Object.keys(body).length !== 1 || typeof (body as { token?: unknown }).token !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test((body as { token: string }).token)) {
    throw new BadRequestException('Invalid token request.');
  }
  return (body as { token: string }).token;
}

type RequestInfo = { ip?: string; secure?: boolean; hostname?: string };
type ResponseInfo = { setHeader(name: string, value: string): void };

function clientIp(request: RequestInfo): string {
  if (!request.ip) throw new ServiceUnavailableException('Subscription service unavailable.');
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip) &&
    ['localhost', '127.0.0.1', '::1', '[::1]'].includes(request.hostname ?? '');
  if (!request.secure && !(process.env.NODE_ENV !== 'production' && local)) {
    throw new ServiceUnavailableException('HTTPS is required.');
  }
  return request.ip;
}

async function withLimitHeader<T>(response: ResponseInfo, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof LimitExceeded) response.setHeader('Retry-After', String(error.retryAfter));
    throw error;
  }
}

@Controller('subscriptions')
@UseInterceptors(SubscriptionNoStoreInterceptor)
export class SubscriptionsController {
  constructor(private readonly subscriptions: SubscriptionsService) {}

  @Get('eligible-provinces')
  @Header('Cache-Control', 'no-store')
  eligibleProvinces() {
    return this.subscriptions.eligibleProvinces();
  }

  @Post()
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  create(@Body() body: unknown, @Req() req: RequestInfo, @Res({ passthrough: true }) res: ResponseInfo) {
    return withLimitHeader(res, () => this.subscriptions.create(body, clientIp(req)));
  }

  @Post('confirm')
  @HttpCode(204)
  async confirm(@Body() body: unknown, @Req() req: RequestInfo, @Res({ passthrough: true }) res: ResponseInfo) {
    await withLimitHeader(res, () => this.subscriptions.tokenLimit('confirm', clientIp(req)));
    await this.subscriptions.confirm(body);
  }

  // A body, rather than a URL, keeps the bearer token out of access logs.
  @Post('cancel')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  async cancel(@Body() body: unknown, @Req() req: RequestInfo, @Res({ passthrough: true }) res: ResponseInfo) {
    await withLimitHeader(res, () => this.subscriptions.tokenLimit('cancel', clientIp(req)));
    await this.subscriptions.cancelToken(body);
  }
}

@Module({
  controllers: [SubscriptionsController],
  providers: [SubscriptionsService, PriceDataService, PeriodicConsumer],
})
export class SubscriptionsModule {}
