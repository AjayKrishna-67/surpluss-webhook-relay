import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ApiModule } from './api.module';
import { APP_CONFIG, AppConfig } from './config/app-config';

/** API process entrypoint. */
async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(ApiModule);
  app.enableShutdownHooks();
  const config = app.get<AppConfig>(APP_CONFIG);
  await app.listen(config.port, '0.0.0.0');
  new Logger('Api').log(`Listening on port ${config.port}`);
}

bootstrap().catch((error) => {
  console.error(error);
  process.exit(1);
});
