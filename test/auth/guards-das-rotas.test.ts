import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ThrottlerGuard } from '@nestjs/throttler';

import { AuthController } from '../../src/auth/auth.controller';
import { CognitoAuthGuard } from '../../src/auth/cognito-auth.guard';
import { LooksController } from '../../src/looks/looks.controller';
import { PecasController } from '../../src/pecas/pecas.controller';
import { UsersController } from '../../src/users/users.controller';

// Trava contra tirar um guard sem querer: toda rota que lê ou muda dados da
// pessoa exige o CognitoAuthGuard. Só as rotas de entrada ficam abertas.

type Controlador = abstract new (...args: never[]) => object;

/** Métodos do controller que são rotas, com os guards da classe e do método. */
function rotas(controlador: Controlador) {
  const prototipo = controlador.prototype as Record<string, unknown>;
  const daClasse: unknown[] = Reflect.getMetadata(GUARDS_METADATA, controlador) ?? [];

  return Object.getOwnPropertyNames(prototipo)
    .filter((nome) => nome !== 'constructor')
    .filter((nome) => Reflect.getMetadata(PATH_METADATA, prototipo[nome] as object) !== undefined)
    .map((nome) => ({
      nome,
      guards: [
        ...daClasse,
        ...((Reflect.getMetadata(GUARDS_METADATA, prototipo[nome] as object) as unknown[]) ?? []),
      ],
    }));
}

// Rotas do /auth que funcionam sem estar logado.
const ROTAS_PUBLICAS_DO_AUTH = new Set([
  'signUp',
  'confirmSignUp',
  'resendCode',
  'login',
  'refreshToken',
  'logout',
  'forgotPassword',
  'confirmForgotPassword',
  'verificarEmail',
]);

describe('Guards das rotas', () => {
  for (const controlador of [PecasController, LooksController, UsersController]) {
    it(`${controlador.name}: toda rota exige login`, () => {
      const lista = rotas(controlador);
      assert.ok(lista.length > 0);
      for (const rota of lista) {
        assert.ok(
          rota.guards.includes(CognitoAuthGuard),
          `${controlador.name}.${rota.nome} sem guard`,
        );
      }
    });
  }

  it('AuthController: só as rotas de entrada ficam abertas', () => {
    for (const rota of rotas(AuthController)) {
      if (ROTAS_PUBLICAS_DO_AUTH.has(rota.nome)) continue;
      assert.ok(rota.guards.includes(CognitoAuthGuard), `AuthController.${rota.nome} sem guard`);
    }
  });

  it('login, cadastro, códigos, senha e exclusão de conta têm limite de tentativas', () => {
    const rotasDoAuthComLimite = [
      'login',
      'signUp',
      'confirmSignUp',
      'resendCode',
      'forgotPassword',
      'confirmForgotPassword',
      'verificarEmail',
      'alterarSenha',
    ];
    const comLimite = [
      ...rotas(AuthController).filter((r) => rotasDoAuthComLimite.includes(r.nome)),
      ...rotas(UsersController).filter((r) => r.nome === 'deleteMe'),
    ];
    assert.equal(comLimite.length, 9, 'nomes dos métodos mudaram: atualize este teste');
    for (const rota of comLimite) {
      assert.ok(rota.guards.includes(ThrottlerGuard), `${rota.nome} sem ThrottlerGuard`);
    }
  });
});
