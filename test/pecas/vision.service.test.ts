import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { ConfigService } from '@nestjs/config';

import { VisionService } from '../../src/pecas/vision.service';

// A chave que o back manda à visão: sem ela, a visão recusa o pedido. O fetch
// é falso; nada sai da máquina.

const fetchOriginal = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = fetchOriginal;
});

function servico(chave: string | undefined) {
  const config = {
    getOrThrow: () => 'http://visao.teste',
    get: (nome: string) => (nome === 'VISION_API_KEY' ? chave : undefined),
  } as unknown as ConfigService;
  const vision = new VisionService(config);
  // O aviso de chave ausente não precisa aparecer na saída dos testes.
  (vision as unknown as { logger: object }).logger = { error: () => {}, log: () => {} };
  return vision;
}

function capturarCabecalhos() {
  const pedidos: { url: string; cabecalhos: Record<string, string> }[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    pedidos.push({ url, cabecalhos: (init.headers ?? {}) as Record<string, string> });
    return new Response(
      JSON.stringify({ colorName: 'Azul', hex: '#0000FF', colorAddSymbol: 'COLORADD_AZUL' }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;
  return pedidos;
}

describe('VisionService: chave da visão', () => {
  it('manda a chave no cabeçalho X-Zyra-Chave', async () => {
    const pedidos = capturarCabecalhos();

    await servico('chave-secreta').detectarCor(Buffer.from('foto'), 'image/jpeg');

    assert.equal(pedidos.length, 1);
    assert.equal(pedidos[0].url, 'http://visao.teste/detect-color');
    assert.equal(pedidos[0].cabecalhos['X-Zyra-Chave'], 'chave-secreta');
  });

  it('sem a chave no .env, não manda cabeçalho (e a visão recusa)', async () => {
    const pedidos = capturarCabecalhos();

    await servico(undefined).detectarCor(Buffer.from('foto'), 'image/jpeg');

    assert.equal(pedidos[0].cabecalhos['X-Zyra-Chave'], undefined);
  });

  it('visão recusando a chave (401) vira 503 com mensagem em português', async () => {
    globalThis.fetch = (async () => new Response('{}', { status: 401 })) as typeof fetch;

    await assert.rejects(
      servico('chave-errada').analisarRoupa(Buffer.from('foto'), 'image/jpeg'),
      /Não foi possível analisar a peça agora/,
    );
  });
});
