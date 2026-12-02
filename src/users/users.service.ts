import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma, Usuario } from '@prisma/client';
import { randomUUID } from 'node:crypto';

import { AuthService } from '../auth/auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { S3Service } from '../storage/s3.service';
import { UpdateProfileDto } from './dto/update-profile.dto';

/**
 * Unica resposta de tipo de daltonismo que nao revela nada sobre a saude da
 * pessoa. Qualquer outra (inclusive NAO_TENHO) e' dado de saude, dado pessoal
 * sensivel na LGPD (art. 5o, II), e so' pode ser guardada com consentimento
 * especifico e destacado (art. 11, I).
 */
const SEM_DADO_DE_SAUDE = 'PREFIRO_NAO_DIZER';

const EXTENSOES: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly authService: AuthService,
    private readonly s3: S3Service,
  ) {}

  async getMe(cognitoSub: string) {
    return this.toResponse(await this.buscarUsuario(cognitoSub));
  }

  private async buscarUsuario(cognitoSub: string) {
    const usuario = await this.prisma.usuario.findUnique({
      where: { cognitoSub },
    });

    if (!usuario) {
      throw new NotFoundException(
        'Não encontramos um cadastro no ZYRA para este usuário. Faça seu cadastro para continuar.',
      );
    }

    return usuario;
  }

  /** O perfil sem a chave do S3: a foto vai como URL assinada (ou null). */
  private async toResponse(usuario: Usuario) {
    const { fotoS3Key, ...dados } = usuario;

    return {
      ...dados,
      fotoUrl: fotoS3Key ? await this.s3.getReadUrl(fotoS3Key) : null,
    };
  }

  /**
   * Troca a foto de perfil. A nova vai para o S3 antes de o banco mudar; a
   * antiga só sai depois, para a pessoa nunca ficar com um link quebrado.
   */
  async atualizarFoto(cognitoSub: string, foto: Express.Multer.File) {
    const usuario = await this.buscarUsuario(cognitoSub);
    const extensao = EXTENSOES[foto.mimetype] ?? 'jpg';
    const novaKey = `usuarios/${usuario.id}/perfil/${randomUUID()}.${extensao}`;

    await this.s3.upload(novaKey, foto.buffer, foto.mimetype);

    let atualizado: Usuario;
    try {
      atualizado = await this.prisma.usuario.update({
        where: { id: usuario.id },
        data: { fotoS3Key: novaKey },
      });
    } catch (error) {
      await this.s3.deleteQuietly(novaKey);
      throw error;
    }

    if (usuario.fotoS3Key) {
      await this.s3.deleteQuietly(usuario.fotoS3Key);
    }

    return this.toResponse(atualizado);
  }

  async removerFoto(cognitoSub: string) {
    const usuario = await this.buscarUsuario(cognitoSub);

    if (!usuario.fotoS3Key) {
      return this.toResponse(usuario);
    }

    const atualizado = await this.prisma.usuario.update({
      where: { id: usuario.id },
      data: { fotoS3Key: null },
    });
    await this.s3.deleteQuietly(usuario.fotoS3Key);

    return this.toResponse(atualizado);
  }

  async updateMe(cognitoSub: string, body: UpdateProfileDto) {
    const consentimento = await this.consentimentoParaSalvar(cognitoSub, body);

    try {
      const atualizado = await this.prisma.usuario.update({
        where: { cognitoSub },
        data: {
          dataNascimento: body.dataNascimento ? new Date(body.dataNascimento) : undefined,
          genero: body.genero,
          tipoDaltonismo: body.tipoDaltonismo,
          nivelDificuldadeLooks: body.nivelDificuldadeLooks,
          consentimentoSaudeEm: consentimento,
        },
      });

      return await this.toResponse(atualizado);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
        throw new NotFoundException(
          'Não encontramos seu perfil para salvar essas informações. Faça login novamente e tente de novo.',
        );
      }

      throw error;
    }
  }

  /**
   * O que gravar em `consentimentoSaudeEm` (undefined = nao mexer):
   *  - tipo de daltonismo que e' dado de saude, sem consentimento ja' salvo:
   *    exige `consentimentoDadosSaude: true` e grava a data (a LGPD poe no
   *    controlador o onus de provar o consentimento, art. 8o, par. 2o);
   *  - PREFIRO_NAO_DIZER ou null: o dado de saude sai, e o consentimento
   *    tambem (revogacao, art. 8o, par. 5o).
   */
  private async consentimentoParaSalvar(
    cognitoSub: string,
    body: UpdateProfileDto,
  ): Promise<Date | null | undefined> {
    const tipo = body.tipoDaltonismo;

    if (tipo === undefined) {
      return undefined;
    }

    if (tipo === null || tipo === SEM_DADO_DE_SAUDE) {
      return null;
    }

    const atual = await this.prisma.usuario.findUnique({
      where: { cognitoSub },
      select: { consentimentoSaudeEm: true },
    });

    // Ja' autorizou antes: mantem a data original.
    if (atual?.consentimentoSaudeEm) {
      return undefined;
    }

    if (body.consentimentoDadosSaude === true) {
      return new Date();
    }

    throw new BadRequestException(
      'Para salvar o tipo de daltonismo, é preciso autorizar o uso desse dado.',
    );
  }

  /**
   * Exclui a conta: confere a senha, apaga o perfil (pecas e looks saem junto,
   * por cascata) e a conta no Cognito, e depois as fotos no S3.
   *
   * Banco e Cognito ficam na mesma transacao, com o Cognito por ultimo: se ele
   * falhar, o banco volta atras e nada se perde; a pessoa pode tentar de novo.
   * As fotos saem depois do commit, sem derrubar a exclusao: uma foto orfa no
   * bucket privado e' melhor que uma conta pela metade (fica no log).
   *
   * A conta do Google nao tem senha: quem prova a identidade e' o login
   * recente pelo Google (o token que chegou aqui).
   */
  async deleteMe(
    cognitoSub: string,
    accessToken: string,
    senha: string | undefined,
    { contaGoogle = false }: { contaGoogle?: boolean } = {},
  ) {
    const usuario = await this.buscarUsuario(cognitoSub);

    if (!contaGoogle) {
      if (!usuario.email) {
        throw new BadRequestException(
          'Não foi possível confirmar sua identidade. Entre novamente e tente de novo.',
        );
      }

      if (!senha) {
        throw new BadRequestException('Digite sua senha para confirmar a exclusão.');
      }

      await this.authService.confirmarSenha(usuario.email, senha);
    }

    const fotos = await this.prisma.$transaction(
      async (tx) => {
        const pecas = await tx.peca.findMany({
          where: { usuarioId: usuario.id },
          select: { imagemS3Key: true, imagemMiniS3Key: true },
        });

        await tx.usuario.delete({ where: { id: usuario.id } });
        await this.authService.excluirContaNoCognito(accessToken);

        // A foto de perfil sai junto com as das peças.
        return [
          ...pecas.flatMap((peca) =>
            peca.imagemMiniS3Key ? [peca.imagemS3Key, peca.imagemMiniS3Key] : [peca.imagemS3Key],
          ),
          ...(usuario.fotoS3Key ? [usuario.fotoS3Key] : []),
        ];
      },
      // O Cognito responde em menos de um segundo; a folga e' para rede lenta.
      { timeout: 15_000 },
    );

    await Promise.all(fotos.map((key) => this.s3.deleteQuietly(key)));

    this.logger.log(`Conta ${usuario.id} excluída (${fotos.length} fotos removidas do S3).`);

    return { message: 'Sua conta foi excluída.' };
  }
}
