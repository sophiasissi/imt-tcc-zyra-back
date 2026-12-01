import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { BadRequestException, HttpStatus, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CognitoIdentityProviderServiceException } from '@aws-sdk/client-cognito-identity-provider';

import { AuthService } from '../../src/auth/auth.service';

// Login e renovação de sessão com um Cognito falso: como cada erro chega ao app.

function erroCognito(name: string) {
  return new CognitoIdentityProviderServiceException({
    name,
    $fault: 'client',
    $metadata: {},
    message: name,
  });
}

function servicoQueResponde(resposta: () => unknown) {
  const config = { getOrThrow: (chave: string) => `valor-de-${chave}` } as unknown as ConfigService;
  const servico = new AuthService(config);
  (servico as unknown as { cognitoClient: { send: unknown } }).cognitoClient = {
    send: async () => resposta(),
  };
  // Os logs não aparecem na saída dos testes; os de erro ficam guardados.
  const errosRegistrados: string[] = [];
  (servico as unknown as { logger: object }).logger = {
    warn: () => {},
    error: (mensagem: string) => errosRegistrados.push(mensagem),
  };
  return Object.assign(servico, { errosRegistrados });
}

async function statusDoErro(promessa: Promise<unknown>) {
  try {
    await promessa;
  } catch (error) {
    return (error as { getStatus?: () => number }).getStatus?.();
  }
  assert.fail('deveria ter lançado erro');
}

describe('AuthService.login', () => {
  it('devolve os tokens do Cognito', async () => {
    const servico = servicoQueResponde(() => ({
      AuthenticationResult: {
        AccessToken: 'acesso',
        IdToken: 'id',
        RefreshToken: 'renovacao',
        ExpiresIn: 3600,
        TokenType: 'Bearer',
      },
    }));

    const r = await servico.login('Pessoa@Email.com ', 'Senha123!');

    assert.equal(r?.accessToken, 'acesso');
    assert.equal(r?.refreshToken, 'renovacao');
  });

  const casos: [string, number, RegExp][] = [
    ['NotAuthorizedException', HttpStatus.UNAUTHORIZED, /Email ou senha inválidos/],
    ['UserNotFoundException', HttpStatus.UNAUTHORIZED, /Não encontramos uma conta/],
    ['UserNotConfirmedException', HttpStatus.BAD_REQUEST, /ainda não foi confirmada/],
    ['TooManyRequestsException', HttpStatus.TOO_MANY_REQUESTS, /Muitas tentativas/],
    ['LimitExceededException', HttpStatus.TOO_MANY_REQUESTS, /Muitas tentativas/],
  ];

  for (const [nome, status, mensagem] of casos) {
    it(`${nome} vira ${status} com mensagem em português`, async () => {
      const servico = servicoQueResponde(() => {
        throw erroCognito(nome);
      });
      const promessa = servico.login('pessoa@email.com', 'Senha123!');
      await assert.rejects(promessa, mensagem);
      assert.equal(await statusDoErro(servico.login('pessoa@email.com', 'x')), status);
      // Erro esperado do usuário: não polui o terminal.
      assert.deepEqual(servico.errosRegistrados, []);
    });
  }

  it('erro desconhecido do Cognito vira mensagem genérica (400) e fica no log', async () => {
    const servico = servicoQueResponde(() => {
      throw erroCognito('ResourceNotFoundException');
    });
    await assert.rejects(
      servico.login('pessoa@email.com', 'Senha123!'),
      (e: unknown) =>
        e instanceof BadRequestException && /Não foi possível concluir/.test(e.message),
    );
    assert.equal(servico.errosRegistrados.length, 1);
    assert.match(servico.errosRegistrados[0], /ResourceNotFoundException/);
  });

  it('falha de rede (erro que não é do Cognito) vira a mensagem genérica e fica no log', async () => {
    const servico = servicoQueResponde(() => {
      throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    });
    await assert.rejects(
      servico.login('pessoa@email.com', 'Senha123!'),
      (e: unknown) =>
        e instanceof BadRequestException && /Não foi possível concluir/.test(e.message),
    );
    assert.equal(servico.errosRegistrados.length, 1);
    assert.match(servico.errosRegistrados[0], /ENOTFOUND/);
  });
});

describe('AuthService.refreshToken', () => {
  it('repassa o refresh token novo quando o Cognito gira o token', async () => {
    const servico = servicoQueResponde(() => ({
      AuthenticationResult: { AccessToken: 'novo-acesso', RefreshToken: 'novo-refresh' },
    }));
    const r = await servico.refreshToken('antigo');
    assert.equal(r.accessToken, 'novo-acesso');
    assert.equal(r.refreshToken, 'novo-refresh');
  });

  it('sem rotação, o refresh token volta indefinido (o app mantém o antigo)', async () => {
    const servico = servicoQueResponde(() => ({ AuthenticationResult: { AccessToken: 'a' } }));
    const r = await servico.refreshToken('antigo');
    assert.equal(r.refreshToken, undefined);
  });

  it('token vencido ou revogado vira 401 "Sua sessão expirou"', async () => {
    const servico = servicoQueResponde(() => {
      throw erroCognito('NotAuthorizedException');
    });
    await assert.rejects(
      servico.refreshToken('vencido'),
      (e: unknown) => e instanceof UnauthorizedException && /sessão expirou/.test(e.message),
    );
  });
});
