import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import sharp from 'sharp';

import { PecasService } from '../../src/pecas/pecas.service';
import { AnaliseRoupa, VisionService } from '../../src/pecas/vision.service';
import { PrismaService } from '../../src/prisma/prisma.service';
import { S3Service } from '../../src/storage/s3.service';

// Cadastro, leitura, edição e exclusão de peças com banco, S3 e visão falsos.
// Nada aqui fala com a AWS, a OpenAI ou o Postgres.

const ANALISE: AnaliseRoupa = {
  category: 'CAMISETA',
  sleeve: 'CURTA',
  revealing: false,
  mini: true,
  heel: true,
  bootShaft: 'LONGO',
  tailored: false,
  collar: false,
  heavyCoat: true,
  style: 'CASUAL',
  pattern: 'LISO',
  warmth: 'LEVE',
  material: 'MALHA',
  occasions: ['DIA_A_DIA'],
  primaryColor: { colorName: 'Azul', hex: '#0000FF', colorAddSymbol: 'COLORADD_AZUL' },
  secondaryColor: null,
};

type Opcoes = {
  analise?: AnaliseRoupa;
  visaoFalha?: boolean;
  uploadFalha?: boolean;
  /** Dono da peça guardada no banco falso (o usuário logado é 'usuario-1'). */
  donoDaPeca?: string;
};

function criarServico(opcoes: Opcoes = {}) {
  const chamadas = {
    uploads: [] as string[],
    apagadas: [] as string[],
    analises: 0,
    leiturasDeCor: 0,
    criadas: [] as Record<string, unknown>[],
    atualizadas: 0,
    removidas: 0,
    filtroDosLooks: null as unknown,
  };

  const pecaNoBanco = {
    id: 'peca-1',
    usuarioId: opcoes.donoDaPeca ?? 'usuario-1',
    imagemS3Key: 'usuarios/usuario-1/roupas/peca-1.jpg',
    imagemMiniS3Key: 'usuarios/usuario-1/roupas/peca-1-mini.webp',
    _count: { looks: 2 },
  };

  const prisma = {
    usuario: { findUnique: async () => ({ id: 'usuario-1' }) },
    peca: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        chamadas.criadas.push(data);
        return { id: 'nova', ...data };
      },
      // Como o Prisma de verdade: só acha a peça se o filtro de dono bater.
      findFirst: async ({ where }: { where: { id: string; usuarioId: string } }) =>
        where.id === pecaNoBanco.id && where.usuarioId === pecaNoBanco.usuarioId
          ? pecaNoBanco
          : null,
      update: async ({ data }: { data: Record<string, unknown> }) => {
        chamadas.atualizadas++;
        return { ...pecaNoBanco, ...data };
      },
      delete: () => {
        chamadas.removidas++;
        return { id: pecaNoBanco.id };
      },
    },
    look: {
      deleteMany: (args: unknown) => {
        chamadas.filtroDosLooks = args;
        return { count: 2 };
      },
    },
    $transaction: async (operacoes: unknown[]) => Promise.all(operacoes),
  } as unknown as PrismaService;

  const s3 = {
    upload: async (key: string) => {
      if (opcoes.uploadFalha) throw new ServiceUnavailableException('S3 fora do ar');
      chamadas.uploads.push(key);
    },
    deleteQuietly: async (key: string) => {
      chamadas.apagadas.push(key);
    },
    getReadUrl: async (key: string) => `https://s3.exemplo/${key}`,
  } as unknown as S3Service;

  const vision = {
    analisarRoupa: async () => {
      chamadas.analises++;
      if (opcoes.visaoFalha) throw new ServiceUnavailableException('visão fora do ar');
      return opcoes.analise ?? ANALISE;
    },
    detectarCor: async () => {
      chamadas.leiturasDeCor++;
      return { corNome: 'Cinza Claro', hex: '#CCCCCC', colorAddSymbol: 'COLORADD_CINZA_CLARO' };
    },
  } as unknown as VisionService;

  return { servico: new PecasService(prisma, s3, vision), chamadas };
}

async function foto(): Promise<Express.Multer.File> {
  // Imagem de verdade, pequena, para a miniatura (sharp) funcionar.
  const buffer = await sharp({
    create: { width: 8, height: 8, channels: 3, background: '#3355AA' },
  })
    .jpeg()
    .toBuffer();
  return { buffer, mimetype: 'image/jpeg' } as Express.Multer.File;
}

const COR_DO_APP = { corNome: 'Azul', hex: '#2244AA', colorAddSymbol: 'COLORADD_AZUL' };

describe('PecasService.create', () => {
  it('sobe a foto e a miniatura, analisa e grava; a resposta não expõe as chaves do S3', async () => {
    const { servico, chamadas } = criarServico();

    const r = await servico.create('sub', await foto(), COR_DO_APP);

    assert.equal(chamadas.uploads.length, 2);
    assert.ok(chamadas.uploads[1].endsWith('-mini.webp'));
    assert.equal(chamadas.analises, 1);
    assert.equal(chamadas.criadas.length, 1);
    assert.equal(r.totalLooks, 0);
    assert.ok(r.imagemUrl.startsWith('https://s3.exemplo/usuarios/usuario-1/roupas/'));
    assert.ok(r.imagemMiniUrl.endsWith('-mini.webp'));
    assert.ok(!('imagemS3Key' in r), 'a chave do S3 não pode vazar para o app');
    assert.ok(!('imagemMiniS3Key' in r));
  });

  it('com a cor vinda do app, não chama a leitura de cor da visão', async () => {
    const { servico, chamadas } = criarServico();
    await servico.create('sub', await foto(), COR_DO_APP);
    assert.equal(chamadas.leiturasDeCor, 0);
  });

  it('sem a cor do app, lê a cor pela visão antes de subir a foto', async () => {
    const { servico, chamadas } = criarServico();
    await servico.create('sub', await foto(), {});
    assert.equal(chamadas.leiturasDeCor, 1);
  });

  it('se o S3 falhar, não chama a análise paga', async () => {
    const { servico, chamadas } = criarServico({ uploadFalha: true });

    await assert.rejects(
      servico.create('sub', await foto(), COR_DO_APP),
      ServiceUnavailableException,
    );
    assert.equal(chamadas.analises, 0);
    assert.equal(chamadas.criadas.length, 0);
  });

  it('se a análise falhar, apaga a foto e a miniatura e repassa o erro', async () => {
    const { servico, chamadas } = criarServico({ visaoFalha: true });

    await assert.rejects(
      servico.create('sub', await foto(), COR_DO_APP),
      ServiceUnavailableException,
    );
    assert.deepEqual([...chamadas.apagadas].sort(), [...chamadas.uploads].sort());
    assert.equal(chamadas.apagadas.length, 2);
    assert.equal(chamadas.criadas.length, 0);
  });

  it('campos que só valem para algumas categorias ficam nulos nas outras', async () => {
    // A análise de uma camiseta veio com salto, cano e casaco pesado: nada disso é gravado.
    const { servico, chamadas } = criarServico();
    await servico.create('sub', await foto(), COR_DO_APP);

    const dados = chamadas.criadas[0];
    assert.equal(dados.salto, null);
    assert.equal(dados.cano, null);
    assert.equal(dados.curta, null);
    assert.equal(dados.casacoPesado, null);
    assert.equal(dados.categoria, 'CAMISETA');
  });

  it('bota grava o cano e o salto', async () => {
    const { servico, chamadas } = criarServico({ analise: { ...ANALISE, category: 'BOTA' } });
    await servico.create('sub', await foto(), COR_DO_APP);

    assert.equal(chamadas.criadas[0].cano, 'LONGO');
    assert.equal(chamadas.criadas[0].salto, true);
  });
});

describe('PecasService: peça de outra pessoa', () => {
  it('ler, editar e apagar respondem 404 e não mexem no banco nem no S3', async () => {
    const { servico, chamadas } = criarServico({ donoDaPeca: 'outra-pessoa' });

    await assert.rejects(servico.findOne('sub', 'peca-1'), NotFoundException);
    await assert.rejects(servico.update('sub', 'peca-1', { estilo: 'CASUAL' }), NotFoundException);
    await assert.rejects(servico.remove('sub', 'peca-1'), NotFoundException);

    assert.equal(chamadas.atualizadas, 0);
    assert.equal(chamadas.removidas, 0);
    assert.deepEqual(chamadas.apagadas, []);
  });
});

describe('PecasService.remove', () => {
  it('apaga a peça, os looks salvos que a usam e as duas fotos', async () => {
    const { servico, chamadas } = criarServico();

    const r = await servico.remove('sub', 'peca-1');

    assert.equal(r.looksRemovidos, 2);
    assert.equal(chamadas.removidas, 1);
    assert.deepEqual(chamadas.filtroDosLooks, {
      where: { usuarioId: 'usuario-1', pecas: { some: { pecaId: 'peca-1' } } },
    });
    assert.deepEqual(chamadas.apagadas, [
      'usuarios/usuario-1/roupas/peca-1.jpg',
      'usuarios/usuario-1/roupas/peca-1-mini.webp',
    ]);
  });
});
