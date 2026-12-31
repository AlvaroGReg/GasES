import { createHash, timingSafeEqual } from 'node:crypto';
import { BadRequestException, ConflictException, Controller, Headers, HttpCode, Inject, Injectable,
  NotFoundException, OnModuleDestroy, Optional, Param, Post, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Pool } from 'pg';
import { PriceDataService } from '../price-data.service';
import { ConfirmationTransport } from './confirmation-mail';
import { GroupedReservation, PostgresGroupedStore } from './grouped-store';
import { renderGroupedMessage } from './grouped-message';

export function validOperatorToken(header: string | undefined, secret: string | undefined): boolean {
  if (!secret || secret.length < 32 || !header?.startsWith('Bearer ')) return false;
  const hash = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(header.slice(7)), hash(secret));
}

export function renderManualMessage(id: string, email: string, reservation: GroupedReservation,
  references: Awaited<ReturnType<PriceDataService['latestForSummary']>>, base: string, now: Date) {
  const { national, provincial } = reservation.preferences;
  const province = references.provinces.find(p => p.provinceId === provincial?.provinceId);
  const nationalReference = references.national ? {
    price: references.national.price, sourceDate: references.national.dataDateTo,
    retrievedAt: references.national.retrievedAtTo, dataDateFrom: references.national.dataDateFrom,
    dataDateTo: references.national.dataDateTo,
  } : null;
  const provincialReference = province && province.sourceDate ? {
    price: province.price, sourceDate: province.sourceDate, retrievedAt: province.retrievedAt,
  } : null;
  const hasThreshold = national?.mode === 'threshold' || provincial?.mode === 'threshold';
  const scopes: Array<'national' | 'provincial'> = [];
  if (national?.mode === 'periodic') scopes.push('national');
  if (provincial?.mode === 'periodic') scopes.push('provincial');
  const url = new URL(base);
  url.hash = `/cancelar#token=${encodeURIComponent(reservation.cancellationToken)}`;
  return renderGroupedMessage({
    email, references, provinceId: provincial?.provinceId ?? null, cancellationUrl: url.toString(), now,
    summaryScopes: scopes,
    alerts: hasThreshold ? [{
      subscriptionId: id, provinceId: provincial?.provinceId ?? null,
      nationalTarget: national?.mode === 'threshold' ? national.targetPrice : null,
      provincialTarget: provincial?.mode === 'threshold' ? provincial.targetPrice : null,
      national: nationalReference, provincial: provincialReference,
    }] : [],
  });
}

@Injectable()
export class ManualSendService implements OnModuleDestroy {
  private readonly pool = new Pool({ connectionString: process.env.DATABASE_URL });
  constructor(private readonly prices: PriceDataService,
    @Optional() @Inject('GROUPED_PRICE_TRANSPORT') private readonly transport?: ConfirmationTransport | null) {}

  async onModuleDestroy() { await this.pool.end(); }

  async send(id: string) {
    if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) {
      throw new BadRequestException('Invalid subscription ID.');
    }
    if (!this.transport || !process.env.WEB_ORIGIN) throw new ServiceUnavailableException('Price notifications unavailable.');
    const row = await this.pool.query<{ email: string }>(
      `SELECT email FROM subscription_configurations WHERE id = $1 AND status = 'active' AND confirmed_at IS NOT NULL`, [id]);
    if (!row.rows[0]) throw new NotFoundException('Active subscription not found.');
    const email = row.rows[0].email;
    const transport = this.transport;
    const result = await new PostgresGroupedStore(this.pool).reserveAndSend({ id, email }, [], [], new Date(), async reservation => {
      const now = new Date();
      const references = await this.prices.latestForSummary(now);
      return transport.send(renderManualMessage(id, email, reservation, references, process.env.WEB_ORIGIN!, now));
    }, true);
    if (result.status === 'skipped') {
      if (result.reason === 'inactive') throw new NotFoundException('Active subscription not found.');
      throw new ConflictException('An unresolved mail attempt blocks this subscription.');
    }
    return { outcome: result.outcome };
  }
}

@Controller('operator/subscriptions')
export class ManualSendController {
  constructor(private readonly manual: ManualSendService) {}

  @Post(':id/send')
  @HttpCode(200)
  send(@Param('id') id: string, @Headers('authorization') authorization?: string) {
    if (!validOperatorToken(authorization, process.env.SUBSCRIPTION_OPERATOR_TOKEN)) {
      throw new UnauthorizedException();
    }
    return this.manual.send(id);
  }
}
