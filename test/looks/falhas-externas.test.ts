import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Peca } from '@prisma/client';

import { ClimaService } from '../../src/looks/clima';
import { Intencao } from '../../src/looks/interpretar-pedido';
import { LooksSalvosService } from '../../src/looks/looks-salvos.service';
import { LooksService } from '../../src/looks/looks.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { S3Service } from '../../src/storage/s3.service';

// O chat quando um serviço de fora falha: a OpenAI recusa (crédito acabou,
// chave inválida, rede) ou o registro do rodízio no banco dá erro.

let proximoId = 0;

function peca(categoria: Peca['categoria'], nome: string, simbolo: string, hex: string): Peca {
  return {
    id: `00000000-0000-4000-9000-${String(++proximoId).padStart(12, '0')}`,
    usuarioId: 'usuario-1',
    imagemS3Key: `usuarios/usuario-1/roupas/${proximoId}.jpg`,
    imagemMiniS3Key: null,
    categoria,
    estilo: 'CASUAL',
    estampa: 'LISO',
    ocasioes: ['DIA_A_DIA'],
    aquecimento: 'MEDIO',
    material: null,
    manga: null,
    decotada: null,
    cano: null,
    salto: null,
    alfaiataria: null,
    colarinho: null,
    casacoPesado: null,
    sugeridaEm: null,
    curta: null,
    corNome: nome,
    hex,
    colorAddSymbol: simbolo,
    corSecundariaNome: null,
    hexSecundario: null,
    colorAddSymbolSecundario: null,
    criadoEm: new Date(),
    atualizadoEm: new Date(),
  };
}

const armario: Peca[] = [
  ...Array.from({ length: 5 }, () => peca('CAMISETA', 'Branco', 'COLORADD_BRANCO', '#F2F2F2')),
  ...Array.from({ length: 5 }, () => peca('CALCA', 'Azul', 'COLORADD_AZUL', '#3B5B85')),
  peca('TENIS', 'Preto', 'COLORADD_PRETO', '#1A1A1A'),
];

const INTENCAO: Intencao = {
  tipo: 'LOOK',
  ocasiao: null,
  formalidade: null,
  estilo: null,
  aquecimento: null,
  paletaNeutra: false,
  incluir: [],
  evitarCategorias: [],
  evitarCores: [],
  pergunta: null,
  naoMapeado: [],
  trocar: [],
};

function dependencias(executeRaw: () => Promise<number>) {
  const prisma = {
    usuario: { findUnique: async () => ({ id: 'usuario-1' }) },
    peca: { findMany: async () => armario },
    $executeRaw: executeRaw,
  } as unknown as PrismaService;
  const s3 = { getReadUrl: async (k: string) => `https://s3.exemplo/${k}` } as unknown as S3Service;
  const config = { get: () => 'sk-teste' } as unknown as ConfigService;
  const clima = { previsao: async () => null } as unknown as ClimaService;
  const looksSalvos = {} as LooksSalvosService;
  return [prisma, s3, config, clima, looksSalvos] as const;
}

/** Silencia os logs esperados (aviso do rodízio, sem localização); guarda os de erro. */
function semLogs<T extends LooksService>(servico: T) {
  const errosRegistrados: string[] = [];
  (servico as unknown as { logger: object }).logger = {
    warn: () => {},
    error: (mensagem: string) => errosRegistrados.push(mensagem),
    log: () => {},
  };
  return Object.assign(servico, { errosRegistrados });
}

describe('Chat com a OpenAI falhando', () => {
  const falhas: [string, unknown][] = [
    ['crédito acabou (429)', Object.assign(new Error('insufficient_quota'), { status: 429 })],
    ['chave inválida (401)', Object.assign(new Error('Incorrect API key'), { status: 401 })],
    ['sem rede', Object.assign(new Error('Connection error.'), { code: 'ECONNRESET' })],
  ];

  for (const [nome, erro] of falhas) {
    it(`${nome}: responde 503 com mensagem em português`, async () => {
      const servico = semLogs(new LooksService(...dependencias(async () => 1)));
      let chamadas = 0;
      // Cliente da OpenAI falso, no lugar do que seria criado com a chave.
      (servico as unknown as { openai: unknown }).openai = {
        chat: {
          completions: {
            create: async () => {
              chamadas++;
              throw erro;
            },
          },
        },
      };

      await assert.rejects(
        servico.sugerir('sub', { mensagem: 'monta um look pra sair' }),
        (e: unknown) =>
          e instanceof ServiceUnavailableException &&
          /Não consegui entender o pedido agora/.test(e.message),
      );
      assert.equal(chamadas, 1);
      // O motivo real aparece no terminal do back.
      assert.equal(servico.errosRegistrados.length, 1);
      assert.match(servico.errosRegistrados[0], /Falha ao interpretar o pedido na OpenAI/);
      assert.ok(servico.errosRegistrados[0].includes((erro as Error).message));
    });
  }

  it('o cliente da OpenAI é criado com prazo de 12 s e uma nova tentativa', () => {
    const servico = new LooksService(...dependencias(async () => 1));
    const cliente = (servico as unknown as { cliente: () => object }).cliente() as {
      timeout: number;
      maxRetries: number;
    };
    assert.equal(cliente.timeout, 12_000);
    assert.equal(cliente.maxRetries, 1);
  });
});

describe('Rodízio de peças com o banco falhando', () => {
  it('o look sai mesmo se registrar o uso das peças der erro', async () => {
    class ServicoDeTeste extends LooksService {
      protected async interpretar() {
        return INTENCAO;
      }
    }
    let tentativas = 0;
    const servico = semLogs(
      new ServicoDeTeste(
        ...dependencias(async () => {
          tentativas++;
          throw new Error('conexão com o banco caiu');
        }),
      ),
    );

    const r = await servico.sugerir('sub', { mensagem: 'monta um look' });

    assert.equal(r.tipo, 'LOOK');
    assert.equal(tentativas, 1);
  });
});
