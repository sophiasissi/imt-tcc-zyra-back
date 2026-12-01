import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  ChangePasswordCommand,
  CognitoIdentityProviderClient,
  DeleteUserCommand,
  ForgotPasswordCommand,
  ConfirmForgotPasswordCommand,
  InitiateAuthCommand,
  GlobalSignOutCommand,
  SignUpCommand,
  ConfirmSignUpCommand,
  ResendConfirmationCodeCommand,
  CognitoIdentityProviderServiceException,
} from '@aws-sdk/client-cognito-identity-provider';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly cognitoClient: CognitoIdentityProviderClient;
  private readonly clientId: string;
  private readonly userPoolId: string;

  constructor(private readonly configService: ConfigService) {
    this.cognitoClient = new CognitoIdentityProviderClient({
      region: this.configService.getOrThrow<string>('AWS_REGION'),
    });

    this.clientId = this.configService.getOrThrow<string>('COGNITO_CLIENT_ID');
    this.userPoolId = this.configService.getOrThrow<string>('COGNITO_USER_POOL_ID');
  }

  private handleCognitoError(error: unknown): never {
    // Os erros esperados (senha ou código errado) não são registrados; os
    // genéricos, sim: sem o log, uma falha da AWS não deixa rastro no terminal.
    const nome = error instanceof Error ? `${error.name}: ${error.message}` : String(error);

    if (error instanceof CognitoIdentityProviderServiceException) {
      switch (error.name) {
        case 'UsernameExistsException':
          throw new ConflictException(
            'Este email já possui uma conta no ZYRA. Entre com sua senha ou recupere o acesso caso tenha esquecido.',
          );

        case 'InvalidPasswordException':
          throw new BadRequestException(
            'A senha não atende aos requisitos de segurança. Use pelo menos 8 caracteres, com letra maiúscula, minúscula, número e símbolo.',
          );

        case 'CodeMismatchException':
          throw new BadRequestException(
            'Código inválido. Confira o código enviado para seu email e tente novamente.',
          );

        case 'ExpiredCodeException':
          throw new BadRequestException(
            'Este código expirou. Solicite um novo código e tente novamente.',
          );

        case 'NotAuthorizedException':
          throw new UnauthorizedException(
            'Email ou senha inválidos. Confira seus dados e tente novamente.',
          );

        case 'UserNotFoundException':
          throw new UnauthorizedException('Não encontramos uma conta com este email.');

        case 'UserNotConfirmedException':
          throw new BadRequestException(
            'Sua conta ainda não foi confirmada. Confira seu email e informe o código recebido.',
          );

        case 'LimitExceededException':
        case 'TooManyRequestsException':
          throw new HttpException(
            'Muitas tentativas em pouco tempo. Aguarde alguns minutos e tente novamente.',
            HttpStatus.TOO_MANY_REQUESTS,
          );

        case 'InvalidParameterException':
          throw new BadRequestException(
            'Alguma informação enviada está inválida. Confira os dados e tente novamente.',
          );

        default:
          this.logger.error(`Erro do Cognito não mapeado (${nome})`);
          throw new BadRequestException(
            'Não foi possível concluir a operação. Tente novamente em alguns instantes.',
          );
      }
    }

    this.logger.error(`Falha ao falar com o Cognito (${nome})`);
    throw new BadRequestException(
      'Não foi possível concluir a operação. Tente novamente em alguns instantes.',
    );
  }

  /**
   * Cria a conta no Cognito.
   *
   * Se o email ja' tem uma conta que nunca foi confirmada (a pessoa se
   * cadastrou e nao digitou o codigo), essa conta pendente e' apagada e criada
   * de novo com os dados atuais. Sem isso o email ficaria preso: o Cognito nao
   * aceita novo cadastro nem recuperacao de senha de conta nao confirmada.
   * E' seguro porque ninguem provou ser dono do email, e o novo cadastro tambem
   * exige o codigo.
   *
   * `aoRemoverContaPendente` recebe o sub da conta apagada, para quem chamou
   * remover o perfil que o cadastro pendente gravou no banco.
   */
  async signUp(
    email: string,
    password: string,
    aoRemoverContaPendente?: (sub: string) => Promise<unknown>,
  ) {
    const normalizedEmail = email.trim().toLowerCase();

    try {
      return await this.cadastrarNoCognito(normalizedEmail, password);
    } catch (error) {
      if (
        !(error instanceof CognitoIdentityProviderServiceException) ||
        error.name !== 'UsernameExistsException'
      ) {
        this.handleCognitoError(error);
      }

      const subPendente = await this.removerContaNaoConfirmada(normalizedEmail);

      if (!subPendente) {
        // Conta confirmada (ou nao deu para verificar): o email ja' tem dono.
        this.handleCognitoError(error);
      }

      if (aoRemoverContaPendente) {
        try {
          await aoRemoverContaPendente(subPendente);
        } catch (erroBanco) {
          console.error(
            '[Cadastro] Conta pendente removida do Cognito, mas o perfil dela não saiu do banco:',
            erroBanco,
          );
        }
      }

      try {
        return await this.cadastrarNoCognito(normalizedEmail, password);
      } catch (erroNovo) {
        this.handleCognitoError(erroNovo);
      }
    }
  }

  private async cadastrarNoCognito(normalizedEmail: string, password: string) {
    const response = await this.cognitoClient.send(
      new SignUpCommand({
        ClientId: this.clientId,
        Username: normalizedEmail,
        Password: password,
        UserAttributes: [
          {
            Name: 'email',
            Value: normalizedEmail,
          },
        ],
      }),
    );

    return {
      message: 'Código de confirmação enviado para o email informado.',
      // O sub definitivo do usuario ja' existe aqui, antes da confirmacao.
      // E' com ele que o perfil e' gravado no mesmo momento do cadastro.
      userSub: response.UserSub,
    };
  }

  /**
   * Apaga a conta do email se ela nunca foi confirmada e devolve o sub dela.
   * Devolve null se a conta esta' confirmada ou se nao deu para consultar
   * (ex.: o usuario IAM do back sem cognito-idp:AdminGetUser/AdminDeleteUser).
   */
  private async removerContaNaoConfirmada(normalizedEmail: string): Promise<string | null> {
    try {
      const conta = await this.cognitoClient.send(
        new AdminGetUserCommand({ UserPoolId: this.userPoolId, Username: normalizedEmail }),
      );

      if (conta.UserStatus !== 'UNCONFIRMED') {
        return null;
      }

      const sub = conta.UserAttributes?.find((atributo) => atributo.Name === 'sub')?.Value;

      if (!sub) {
        return null;
      }

      await this.cognitoClient.send(
        new AdminDeleteUserCommand({ UserPoolId: this.userPoolId, Username: normalizedEmail }),
      );

      console.log(
        `[Cadastro] Conta não confirmada de ${normalizedEmail} removida para um novo cadastro.`,
      );

      return sub;
    } catch (error) {
      console.error(
        '[Cadastro] Não foi possível verificar ou remover a conta não confirmada:',
        error,
      );
      return null;
    }
  }

  /**
   * Diz se o email pode ser usado num cadastro novo, antes de a pessoa criar a
   * senha. Conta pendente (nunca confirmada) conta como livre, porque o signUp
   * a recria. O /auth/signup continua checando: isto so' adianta o aviso.
   */
  async verificarEmail(email: string): Promise<{ disponivel: boolean }> {
    const normalizedEmail = email.trim().toLowerCase();

    try {
      const conta = await this.cognitoClient.send(
        new AdminGetUserCommand({ UserPoolId: this.userPoolId, Username: normalizedEmail }),
      );

      return { disponivel: conta.UserStatus === 'UNCONFIRMED' };
    } catch (error) {
      if (
        error instanceof CognitoIdentityProviderServiceException &&
        error.name === 'UserNotFoundException'
      ) {
        return { disponivel: true };
      }

      this.handleCognitoError(error);
    }
  }

  async confirmSignUp(email: string, confirmationCode: string) {
    try {
      await this.cognitoClient.send(
        new ConfirmSignUpCommand({
          ClientId: this.clientId,
          Username: email.trim().toLowerCase(),
          ConfirmationCode: confirmationCode,
        }),
      );

      return {
        message: 'Cadastro confirmado com sucesso.',
      };
    } catch (error) {
      this.handleCognitoError(error);
    }
  }

  /**
   * Reenvia o codigo de confirmacao para quem criou a conta mas nao chegou a
   * confirmar. Sem isso o cadastro interrompido deixava o email travado: o
   * signup passava a acusar "email ja existe", o login acusava "conta nao
   * confirmada" e nao havia nenhum jeito de obter um codigo novo.
   */
  async resendConfirmationCode(email: string) {
    try {
      await this.cognitoClient.send(
        new ResendConfirmationCodeCommand({
          ClientId: this.clientId,
          Username: email.trim().toLowerCase(),
        }),
      );

      return {
        message: 'Enviamos um novo código de confirmação para seu email.',
      };
    } catch (error) {
      // Conta ja confirmada: o Cognito recusa o reenvio. Nao e' erro do
      // usuario, entao a mensagem precisa apontar para o login.
      if (
        error instanceof CognitoIdentityProviderServiceException &&
        error.name === 'InvalidParameterException'
      ) {
        throw new BadRequestException(
          'Esta conta já está confirmada. Entre com seu email e senha.',
        );
      }

      this.handleCognitoError(error);
    }
  }

  async login(email: string, password: string) {
    try {
      const response = await this.cognitoClient.send(
        new InitiateAuthCommand({
          AuthFlow: 'USER_PASSWORD_AUTH',
          ClientId: this.clientId,
          AuthParameters: {
            USERNAME: email.trim().toLowerCase(),
            PASSWORD: password,
          },
        }),
      );

      return {
        accessToken: response.AuthenticationResult?.AccessToken,
        idToken: response.AuthenticationResult?.IdToken,
        refreshToken: response.AuthenticationResult?.RefreshToken,
        expiresIn: response.AuthenticationResult?.ExpiresIn,
        tokenType: response.AuthenticationResult?.TokenType,
      };
    } catch (error) {
      this.handleCognitoError(error);
    }
  }

  async forgotPassword(email: string) {
    try {
      await this.cognitoClient.send(
        new ForgotPasswordCommand({
          ClientId: this.clientId,
          Username: email.trim().toLowerCase(),
        }),
      );

      return {
        message: 'Código de recuperação enviado para o email informado.',
      };
    } catch (error) {
      this.handleCognitoError(error);
    }
  }

  async confirmForgotPassword(email: string, confirmationCode: string, newPassword: string) {
    try {
      await this.cognitoClient.send(
        new ConfirmForgotPasswordCommand({
          ClientId: this.clientId,
          Username: email.trim().toLowerCase(),
          ConfirmationCode: confirmationCode,
          Password: newPassword,
        }),
      );

      return {
        message: 'Senha redefinida com sucesso.',
      };
    } catch (error) {
      this.handleCognitoError(error);
    }
  }

  async refreshToken(refreshToken: string) {
    try {
      const response = await this.cognitoClient.send(
        new InitiateAuthCommand({
          AuthFlow: 'REFRESH_TOKEN_AUTH',
          ClientId: this.clientId,
          AuthParameters: {
            REFRESH_TOKEN: refreshToken,
          },
        }),
      );

      return {
        accessToken: response.AuthenticationResult?.AccessToken,
        idToken: response.AuthenticationResult?.IdToken,
        // So' vem com a rotacao de refresh token ligada no Cognito; o app
        // guarda o novo quando ele existe.
        refreshToken: response.AuthenticationResult?.RefreshToken,
        expiresIn: response.AuthenticationResult?.ExpiresIn,
        tokenType: response.AuthenticationResult?.TokenType,
      };
    } catch (error) {
      // O Cognito diz por que recusou ("Refresh Token has expired", "has been
      // revoked"...). Sem este log, toda recusa vira "sessao expirou".
      const motivo = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      this.logger.warn(`Renovação de sessão recusada (${motivo})`);

      throw new UnauthorizedException('Sua sessão expirou. Entre novamente para continuar.');
    }
  }

  /**
   * Troca a senha de quem esta' logado. A senha atual errada volta como 400,
   * e nao 401: o app trata 401 como sessao vencida e tentaria renovar o token.
   */
  async alterarSenha(accessToken: string, senhaAtual: string, novaSenha: string) {
    try {
      await this.cognitoClient.send(
        new ChangePasswordCommand({
          AccessToken: accessToken,
          PreviousPassword: senhaAtual,
          ProposedPassword: novaSenha,
        }),
      );

      return { message: 'Senha alterada com sucesso.' };
    } catch (error) {
      if (
        error instanceof CognitoIdentityProviderServiceException &&
        error.name === 'NotAuthorizedException'
      ) {
        throw new BadRequestException('A senha atual está incorreta.');
      }

      this.handleCognitoError(error);
    }
  }

  /**
   * Confirma a senha antes de uma acao irreversivel (excluir a conta), sem
   * abrir sessao nova: os tokens devolvidos sao descartados. Senha errada
   * volta como 400, pelo mesmo motivo do alterarSenha.
   */
  async confirmarSenha(email: string, senha: string) {
    try {
      await this.cognitoClient.send(
        new InitiateAuthCommand({
          AuthFlow: 'USER_PASSWORD_AUTH',
          ClientId: this.clientId,
          AuthParameters: {
            USERNAME: email.trim().toLowerCase(),
            PASSWORD: senha,
          },
        }),
      );
    } catch (error) {
      if (
        error instanceof CognitoIdentityProviderServiceException &&
        error.name === 'NotAuthorizedException'
      ) {
        throw new BadRequestException('A senha está incorreta.');
      }

      this.handleCognitoError(error);
    }
  }

  /** Apaga a conta do proprio usuario no Cognito (nao precisa de permissao IAM). */
  async excluirContaNoCognito(accessToken: string) {
    try {
      await this.cognitoClient.send(new DeleteUserCommand({ AccessToken: accessToken }));
    } catch (error) {
      this.handleCognitoError(error);
    }
  }

  async logout(accessToken: string) {
    try {
      await this.cognitoClient.send(
        new GlobalSignOutCommand({
          AccessToken: accessToken,
        }),
      );

      return {
        message: 'Logout realizado com sucesso.',
      };
    } catch {
      throw new BadRequestException('Não foi possível sair da conta. Tente novamente.');
    }
  }
}
