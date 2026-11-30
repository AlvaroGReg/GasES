import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { PriceDataService } from './price-data.service';
import { SnapshotsService } from './snapshots.service';
import { SubscriptionsModule } from './subscriptions';
import { AlertDispatchConsumerModule } from './alert-dispatch/consumer.module';

@Module({
  imports: [SubscriptionsModule, AlertDispatchConsumerModule],
  controllers: [AppController],
  providers: [PriceDataService, SnapshotsService],
})
export class AppModule {}
