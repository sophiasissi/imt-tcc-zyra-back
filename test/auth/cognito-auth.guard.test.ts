import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ExecutionContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { CognitoAuthGuard } from '../../src/auth/cognito-auth.guard';

/** Guard com o verificador do Cognito trocado por um dublê. */
function guardQueAceita(payload: Record<string, unknown>) {
  const config = { getOrThrow: () => 'us-east-2_Teste' } as unknown as ConfigService;
  const guard = new CognitoAuthGuard(config);
  (guard as unknown as { verifier: { verify: () => Promise<unknown> } }).verifier = {
    verify: async () => payload,
  };
  return guard;
}

async function usuarioDoPedido(payload: Record<string, unknown>) {
  const request: { headers: Record<string, string>; user?: Record<string, unknown> } = {
    headers: { authorization: 'Bearer token-de-teste' },
  };
  const contexto = {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;

  await guardQueAceita(payload).canActivate(contexto);
  return request.user!;
}

describe('CognitoAuthGuard: conta do Google', () => {
  it('usuário "google_<id>" é conta do Google', async () => {
    const user = await usuarioDoPedido({ sub: 's1', username: 'google_1234567890' });

    assert.equal(user.cognitoSub, 's1');
    assert.equal(user.contaGoogle, true);
  });

  it('conta de e-mail e senha não é do Google', async () => {
    const user = await usuarioDoPedido({ sub: 's2', username: 'a1b2c3d4-uuid' });

    assert.equal(user.contaGoogle, false);
  });
});
