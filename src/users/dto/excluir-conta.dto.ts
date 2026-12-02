import { IsOptional, IsString } from 'class-validator';

export class ExcluirContaDto {
  /**
   * A senha e' pedida de novo para confirmar que e' o dono da conta. Quem
   * entrou pelo Google nao tem senha: para essa conta, o campo nao vem (o
   * UsersService.deleteMe exige a senha das outras).
   */
  @IsOptional()
  @IsString()
  senha?: string;
}
