import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { subscriptionHttpSecurity, trustedProxies } from './subscriptions/http-security';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  // Forwarded client addresses and protocol are trusted only from explicitly
  // configured proxy addresses/ranges, never from arbitrary request headers.
  const proxies = trustedProxies(process.env.TRUSTED_PROXIES);
  if (proxies.length) app.getHttpAdapter().getInstance().set('trust proxy', proxies);
  app.use(subscriptionHttpSecurity);
  app.enableCors({ origin: process.env.WEB_ORIGIN ?? 'http://localhost:5173' });
  await app.listen(process.env.PORT ?? 3000, '0.0.0.0');
}

void bootstrap();
