import {
  BadRequestException, Body, CallHandler, Controller, ExecutionContext, Get, Header, HttpCode, Injectable, Module,
  NestInterceptor, OnModuleDestroy, OnModuleInit, Post, ServiceUnavailableException, UseInterceptors, Req, Res, HttpException, Inject, Optional,
} from '@nestjs/common';
import { Pool } from 'pg';
import { getEligibleProvinces } from './subscriptions/eligible-provinces';
import { validateNewSubscription } from './subscriptions/subscription-input';
import { migrateSubscriptions } from './subscriptions/migration';
import { CancellationUnavailableError, preparePendingForMail, SubscriptionConfigurationRepository } from './subscriptions/configuration-repository';
import { checkCancellationRequestLimit, checkCreationLimit, checkEndpointLimit, cancellationRequestRateLimitSchema, creationRateLimitSchema, endpointRateLimitSchema, readRateLimitConfig } from './subscriptions/rate-limit';
import { ConfirmationMail, hashSubscriptionToken, migrateConfirmationAttempts, PostgresConfirmationReservation } from './subscriptions/confirmation-mail';
import { CancellationRequestMail } from './subscriptions/cancellation-request-mail';
import { createResendAdapter } from './email/resend';
import { PeriodicConsumer } from './subscriptions/periodic-consumer';
import { PriceDataService } from './price-data.service';
import { subscriptionClientIp } from './subscriptions/request-security';
import { ManualSendController, ManualSendService } from './subscriptions/manual-send';

export function groupedPriceTransport(env: NodeJS.ProcessEnv) {
  if (env.SUBSCRIPTION_PRICE_NOTIFICATIONS_ENABLED !== 'true') return null;
  const resend = createResendAdapter(env);
  return { async send(message: Parameters<typeof resend.send>[0]) { return (await resend.send(message)).status; } };
}

@Injectable()
export class SubscriptionsService implements OnModuleInit, OnModuleDestroy {
  private readonly pool = new Pool({ connectionString: process.env.DATABASE_URL });
  private readonly rateLimits = readRateLimitConfig(process.env);
  private cancellationRequestMail?: CancellationRequestMail;
  // Explicitly injected in tests; confirmation and price notifications remain separately gated.
  constructor(@Optional() @Inject('CONFIRMATION_MAIL') private confirmationMail?: ConfirmationMail) {}

  async onModuleInit(): Promise<void> {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set for the API.');
    await migrateSubscriptions(this.pool);
    await this.pool.query(creationRateLimitSchema);
    await this.pool.query(endpointRateLimitSchema);
    await this.pool.query(cancellationRequestRateLimitSchema);
    await migrateConfirmationAttempts(this.pool);
    if (!this.confirmationMail && process.env.SUBSCRIPTION_CONFIRMATION_ENABLED === 'true') {
      const resend = createResendAdapter(process.env);
      if (!process.env.WEB_ORIGIN) throw new Error('WEB_ORIGIN is required for confirmation links.');
      this.confirmationMail = new ConfirmationMail(
        new PostgresConfirmationReservation(this.pool, preparePendingForMail),
        { async send(message) { return (await resend.send(message)).status; } },
        process.env.WEB_ORIGIN,
      );
    }
    if (process.env.RESEND_API_KEY || process.env.RESEND_FROM) {
      if (!process.env.WEB_ORIGIN) throw new Error('WEB_ORIGIN is required for cancellation links.');
      const resend = createResendAdapter(process.env);
      this.cancellationRequestMail = new CancellationRequestMail(
        this.pool,
        { async send(message) { return (await resend.send(message)).status; } },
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

  async requestCancellation(body: unknown, ip: string): Promise<{ message: string }> {
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== 1 || typeof (body as { email?: unknown }).email !== 'string') {
      throw new BadRequestException('Invalid cancellation request.');
    }
    const email = (body as { email: string }).email.trim().toLowerCase();
    const local = email.split('@')[0] ?? '';
    const domain = email.split('@')[1] ?? '';
    const valid = email.length <= 254 &&
      /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(email) &&
      local.length <= 64 && !local.startsWith('.') && !local.endsWith('.') && !email.includes('..') &&
      domain.split('.').every((label) => label.length <= 63);
    if (!valid) throw new BadRequestException('Invalid cancellation request.');
    if (!this.cancellationRequestMail) throw new ServiceUnavailableException('Subscription service unavailable.');
    try {
      const limit = await checkCancellationRequestLimit(this.pool, ip, email, {
        ip: this.rateLimits.cancellationRequestIp,
        email: this.rateLimits.cancellationRequestEmail,
      });
      if (limit.kind === 'ip-limited') throw new LimitExceeded(limit.retryAfterSeconds);
      if (limit.kind === 'allowed') await this.cancellationRequestMail.submit(email);
    } catch (error) {
      if (error instanceof LimitExceeded) throw error;
      throw new ServiceUnavailableException('Subscription service unavailable.');
    }
    return { message: 'If eligible, further instructions will be sent.' };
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

type RequestInfo = { ip?: string; secure?: boolean; hostname?: string; headers?: Record<string, string | string[] | undefined> };
type ResponseInfo = { setHeader(name: string, value: string): void };

function clientIp(request: RequestInfo): string {
  const ip = subscriptionClientIp(request);
  if (!ip) throw new ServiceUnavailableException('Subscription service unavailable.');
  return ip;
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

  @Post('cancellation-request')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  requestCancellation(@Body() body: unknown, @Req() req: RequestInfo, @Res({ passthrough: true }) res: ResponseInfo) {
    return withLimitHeader(res, () => this.subscriptions.requestCancellation(body, clientIp(req)));
  }
}

@Module({
  controllers: [SubscriptionsController, ManualSendController],
  providers: [
    SubscriptionsService, PriceDataService, PeriodicConsumer, ManualSendService,
    { provide: 'GROUPED_PRICE_TRANSPORT', useFactory: () => groupedPriceTransport(process.env) },
  ],
})
export class SubscriptionsModule {}
