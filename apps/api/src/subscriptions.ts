import {
  BadRequestException, Body, Controller, Header, HttpCode, Injectable, Module,
  OnModuleDestroy, OnModuleInit, Post, ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { Pool } from 'pg';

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

  async onModuleInit(): Promise<void> {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set for the API.');
    await this.pool.query(SUBSCRIPTIONS_SCHEMA);
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  async create(body: unknown): Promise<{ cancellationToken: string }> {
    // Explicit opt-in only after operational prerequisites have been verified.
    if (process.env.SUBSCRIPTIONS_ENABLED !== 'true') {
      throw new ServiceUnavailableException('Subscriptions are not enabled.');
    }
    const { email, provinceId, targetPrice } = validateSubscription(body);
    const cancellationToken = randomBytes(32).toString('base64url');
    await this.pool.query(
      `INSERT INTO subscriptions (email, province_id, target_price, cancellation_token_hash)
       VALUES ($1, $2, $3, $4)`,
      [email, provinceId, targetPrice, tokenHash(cancellationToken)],
    );
    return { cancellationToken };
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

@Controller('subscriptions')
export class SubscriptionsController {
  constructor(private readonly subscriptions: SubscriptionsService) {}

  @Post()
  @Header('Cache-Control', 'no-store')
  create(@Body() body: unknown) {
    return this.subscriptions.create(body);
  }

  // A body, rather than a URL, keeps the bearer token out of access logs.
  @Post('cancel')
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  cancel(@Body() body: unknown) {
    return this.subscriptions.cancel(body);
  }
}

@Module({
  controllers: [SubscriptionsController],
  providers: [SubscriptionsService],
})
export class SubscriptionsModule {}
