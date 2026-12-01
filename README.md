# imt-tcc-zyra-back

API central do **ZYRA**, assistente de vestuário para pessoas com daltonismo (TCC de Ciência da Computação do Instituto Mauá de Tecnologia).

| Repositório | Papel |
|---|---|
| [`imt-tcc-zyra`](https://github.com/sophiasissi/imt-tcc-zyra) | App mobile (Expo / React Native) |
| `imt-tcc-zyra-back` (este) | API central (NestJS) |
| [`imt-tcc-zyra-vision`](https://github.com/sophiasissi/imt-tcc-zyra-vision) | Visão computacional (FastAPI) |

## O que faz

- **Conta e login** com AWS Cognito: cadastro com código por e-mail, login, renovação de sessão, recuperação e troca de senha, exclusão da conta.
- **Perfil**, com consentimento para o dado de saúde (tipo de daltonismo, LGPD art. 11) e aceite dos Termos com versão.
- **Armário**: cadastro de peças a partir da foto. A foto vai para o S3, a visão descreve a peça (categoria, cor ColorADD, tecido, ocasiões) e o banco guarda o resultado.
- **Chat de looks**: a OpenAI (gpt-4.1-mini) só transforma o pedido em filtros; quem escolhe as peças é o motor de regras (`src/looks/motor.ts`), que considera ocasião, clima (Open-Meteo, pela localização do celular), tecido, cores e rodízio. A resposta é montada por template.
- **Looks salvos** e **"combina com"** (sugestões para uma peça fotografada).

## Stack

NestJS 11, Prisma 7 (PostgreSQL com o adapter `pg`), AWS SDK v3 (Cognito, S3, SES), OpenAI SDK, `@nestjs/throttler`. Testes com `node:test` + `ts-node`.

## Como rodar

Pré-requisitos: Node 24, PostgreSQL e a visão rodando.

```bash
npm install
cp .env.example .env        # e preencha (ver abaixo)
npx prisma migrate deploy   # cria ou atualiza as tabelas
npm run start:dev           # http://localhost:3000
```

O `.env.example` explica cada variável. As obrigatórias:

| Variável | Para quê |
|---|---|
| `DATABASE_URL` | PostgreSQL |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | Cognito, S3 e SES |
| `COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID` | Login |
| `S3_BUCKET` | Fotos das peças e do perfil |
| `VISION_API_URL`, `VISION_API_KEY` | Visão (a chave é a mesma do `.env` da visão) |
| `OPENAI_API_KEY` | Chat de looks e título do look salvo |

`SES_REMETENTE` é opcional: sem ele, o aviso de troca de senha vai só para o log.

## Testes e qualidade

```bash
npm test          # com dublês: não chamam Cognito, S3, OpenAI nem o banco
npx tsc --noEmit
npm run lint
```

## Scripts de manutenção

Os três primeiros só mostram o que fariam; para valer, acrescente `-- --executar`.

| Comando | O que faz |
|---|---|
| `npm run reanalisar:pecas` | Reanalisa na visão as peças cadastradas antes de cada campo novo da análise (decote, comprimento, salto, alfaiataria, casaco pesado, corset, bota, suéter). Uma chamada à OpenAI por peça. |
| `npm run gerar:miniaturas` | Gera a miniatura (e, com `--sem-fundo`, a versão sem fundo) das peças antigas. |
| `npm run limpar:fotos-orfas` | Apaga do S3 as fotos que o `gerar:miniaturas` deixou sem uso. |
| `npm run avaliar:intencoes -- --conjunto todos` | Mede o acerto do interpretador do chat nos casos de `test/intencoes/` (chama a OpenAI). |

## Organização

```txt
src/
  auth/      Cognito: cadastro, login, sessão, senha; CognitoAuthGuard
  users/     /users/me: perfil, foto, consentimento, exclusão da conta
  pecas/     /pecas: cadastro com foto (S3 + visão), cor da peça, miniatura
  looks/     /looks: interpretador (OpenAI), motor de regras, clima, conversa, looks salvos
  storage/   S3
  email/     SES (aviso de troca de senha)
  prisma/    cliente do banco
prisma/      schema e migrations
scripts/     manutenção (tabela acima)
test/        testes automáticos
```

## Segurança

- Todas as rotas de dados exigem o access token do Cognito (`CognitoAuthGuard`); o teste `test/auth/guards-das-rotas.test.ts` impede que uma rota perca o guard.
- Login, cadastro, reenvio de código, recuperação e troca de senha, verificação de e-mail e exclusão de conta têm limite de tentativas por IP.
- A senha fica só no Cognito; o banco não guarda senha.
- O back se identifica para a visão com uma chave compartilhada (`X-Zyra-Chave`).
- Ainda sem HTTPS: no desenvolvimento, tudo roda em HTTP na rede local. Ele vem com a hospedagem.
