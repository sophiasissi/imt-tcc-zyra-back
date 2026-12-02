import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // No servidor, o HTTPS (Caddy) fica na frente e repassa os pedidos pelo
  // proprio computador. Confiando so' no proxy local, o req.ip passa a ser o
  // do celular (X-Forwarded-For), e o limite de tentativas vale por pessoa, e
  // nao para todo mundo junto. Sem proxy, nada muda: um celular na rede nao e'
  // loopback, entao o cabecalho dele e' ignorado.
  app.set('trust proxy', 'loopback');

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
