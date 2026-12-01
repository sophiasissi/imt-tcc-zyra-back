import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Aquecimento,
  Cano,
  Categoria,
  Estampa,
  Estilo,
  Manga,
  Material,
  Ocasiao,
} from '@prisma/client';

/**
 * Resposta do /analyze-clothing. Os codigos vem de taxonomy.py e sao os mesmos
 * dos enums do Prisma, entao passam direto para o banco.
 */
export type AnaliseRoupa = {
  category: Categoria | null;
  sleeve: Manga | null;
  /** Decote, costas abertas, ombro de fora ou transparência. Ausente em visões antigas. */
  revealing?: boolean;
  /** Saia ou vestido acima do meio da coxa. Ausente em visões antigas. */
  mini?: boolean;
  /** Calçado com salto (sapato, sandália ou bota). Ausente em visões antigas. */
  heel?: boolean;
  /** Altura do cano, só na bota. Ausente em visões antigas. */
  bootShaft?: Cano | null;
  /** Corte de alfaiataria, de qualquer fibra. Ausente em visões antigas. */
  tailored?: boolean;
  /** Gola de camisa (camisa, polo, chemise). Ausente em visões antigas. */
  collar?: boolean;
  /** Casaco pesado (puffer, parka, sobretudo). Ausente em visões antigas. */
  heavyCoat?: boolean;
  style: Estilo | null;
  pattern: Estampa | null;
  warmth: Aquecimento | null;
  material: Material | null;
  occasions: Ocasiao[];
  /**
   * Cores vistas pela OpenAI, um dos 27 simbolos do ColorADD. O hex e a cor de
   * referencia do simbolo, e nao uma cor medida na foto.
   */
  primaryColor: CorDaVisao | null;
  secondaryColor: CorDaVisao | null;
};

type CorDaVisao = { colorName: string; hex: string; colorAddSymbol: string };

/** Resposta do /detect-color, ja com os nomes dos campos da Peca. */
export type CorDaPeca = {
  corNome: string;
  hex: string;
  colorAddSymbol: string;
};

// A analise pela OpenAI leva de 5 a 16 segundos. 45s deixa folga sem prender
// a pessoa indefinidamente se o servico travar.
const TEMPO_LIMITE_ANALISE_MS = 45_000;

// A leitura de cor e local (OpenCV) e responde em menos de um segundo.
const TEMPO_LIMITE_COR_MS = 10_000;

/**
 * Cliente do servico de visao.
 *
 * A analise paga fica no back, e nao no app, para que a chamada a OpenAI so
 * aconteca dentro de um cadastro autenticado.
 */
@Injectable()
export class VisionService {
  private readonly logger = new Logger(VisionService.name);
  private readonly baseUrl: string;
  /**
   * Chave que só o back e a visão conhecem. A visão escuta na rede (o celular
   * precisa alcançá-la), então sem ela qualquer aparelho no mesmo Wi-Fi
   * chamaria o /analyze-clothing e gastaria a OpenAI.
   */
  private readonly chave: string | undefined;

  constructor(configService: ConfigService) {
    this.baseUrl = configService.getOrThrow<string>('VISION_API_URL');
    this.chave = configService.get<string>('VISION_API_KEY') || undefined;

    if (!this.chave) {
      this.logger.error(
        'VISION_API_KEY ausente no .env: a visão vai recusar o cadastro de peças (401).',
      );
    }
  }

  async analisarRoupa(
    imagem: Buffer,
    contentType: string,
  ): Promise<AnaliseRoupa & { category: Categoria }> {
    const response = await this.enviarImagem(
      '/analyze-clothing',
      imagem,
      contentType,
      TEMPO_LIMITE_ANALISE_MS,
    );

    const analise = (await response.json()) as AnaliseRoupa;

    // Sem categoria nao ha como usar a peca em looks. Acontece quando a foto
    // escapou da validacao (um objeto parecido com roupa) ou e de algo fora da
    // taxonomia, como bone e chapeu.
    if (!analise.category) {
      throw new UnprocessableEntityException(
        'Não reconhecemos o tipo desta peça. Dá para cadastrar camisetas, camisas, blusas, croppeds, tops, bodies, moletons, jaquetas, blazers, coletes, calças, shorts, saias, vestidos, tênis, sapatos, botas, sandálias e chinelos.',
      );
    }

    return { ...analise, category: analise.category };
  }

  /**
   * Le a cor da foto. So e usada quando o app nao mandou a cor — por exemplo,
   * se o /detect-color falhou na tela da camera — porque a cor e obrigatoria.
   */
  async detectarCor(imagem: Buffer, contentType: string): Promise<CorDaPeca> {
    const response = await this.enviarImagem(
      '/detect-color',
      imagem,
      contentType,
      TEMPO_LIMITE_COR_MS,
    );

    const cor = (await response.json()) as {
      colorName?: string;
      hex?: string;
      colorAddSymbol?: string;
    };

    if (!cor.colorName || !cor.hex || !cor.colorAddSymbol) {
      this.logger.error('Servico de visao devolveu uma cor incompleta');
      throw this.indisponivel();
    }

    return { corNome: cor.colorName, hex: cor.hex, colorAddSymbol: cor.colorAddSymbol };
  }

  private async enviarImagem(
    endpoint: string,
    imagem: Buffer,
    contentType: string,
    tempoLimiteMs: number,
  ): Promise<Response> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(imagem)], { type: contentType }), 'peca.jpg');

    let response: Response;

    try {
      response = await fetch(`${this.baseUrl}${endpoint}`, {
        method: 'POST',
        body: form,
        headers: this.chave ? { 'X-Zyra-Chave': this.chave } : {},
        signal: AbortSignal.timeout(tempoLimiteMs),
      });
    } catch (error) {
      this.logger.error(`Servico de visao inalcancavel (${endpoint})`, error);
      throw this.indisponivel();
    }

    if (!response.ok) {
      this.logger.error(`Servico de visao respondeu ${response.status} (${endpoint})`);
      throw this.indisponivel();
    }

    return response;
  }

  private indisponivel() {
    return new ServiceUnavailableException(
      'Não foi possível analisar a peça agora. Tente novamente em alguns instantes.',
    );
  }
}
