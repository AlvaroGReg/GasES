import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { PriceDataService } from './price-data.service';
import { SnapshotsService } from './snapshots.service';
import { SubscriptionsModule } from './subscriptions';
import { AlertDispatchConsumerModule } from './alert-dispatch/consumer.module';
import { AttemptRetentionConsumer } from './subscriptions/attempt-retention.consumer';

@Module({
  imports: [SubscriptionsModule, AlertDispatchConsumerModule],
  controllers: [AppController],
  providers: [PriceDataService, SnapshotsService, AttemptRetentionConsumer],
})
export class AppModule {}
