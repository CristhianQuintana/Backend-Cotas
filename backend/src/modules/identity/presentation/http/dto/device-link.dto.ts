import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsOptional,
  IsString,
  Length,
  Matches,
  ValidateNested,
} from 'class-validator';

export class CreateDeviceLinkSessionDto {
  @ApiProperty({
    description: 'UUID estable de instalación del TV (obligatorio).',
    example: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  })
  @IsString()
  @Length(8, 128)
  @Matches(/^[0-9A-Za-z._:-]+$/u)
  deviceId!: string;

  @ApiPropertyOptional({ example: 'tv' })
  @IsOptional()
  @IsString()
  @Length(1, 32)
  @Matches(/^[0-9A-Za-z._ -]+$/u)
  platform?: string;

  @ApiPropertyOptional({ example: 'LG Living' })
  @IsOptional()
  @IsString()
  @Length(1, 80)
  deviceName?: string;

  @ApiPropertyOptional({
    description: 'Si true, el flujo incluye transferencia sellada de Stream Code.',
    example: true,
  })
  @IsOptional()
  @IsBoolean()
  transferStreamCode?: boolean;

  @ApiPropertyOptional({
    description:
      'Clave pública del TV en base64url (raw X25519 32 bytes o SPKI). Obligatoria si transferStreamCode=true.',
    example: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })
  @IsOptional()
  @IsString()
  @Length(32, 512)
  @Matches(/^[A-Za-z0-9_-]+$/u)
  devicePublicKey?: string;
}

export class SealedConnectionDto {
  @ApiProperty({
    description: 'Ciphertext del sobre (base64url). Nunca URL/user/pass en claro.',
  })
  @IsString()
  @Length(16, 8192)
  @Matches(/^[A-Za-z0-9_-]+$/u)
  ciphertext!: string;

  @ApiProperty({ description: 'Nonce del sobre (base64url).' })
  @IsString()
  @Length(8, 128)
  @Matches(/^[A-Za-z0-9_-]+$/u)
  nonce!: string;

  @ApiProperty({
    description: 'Algoritmo del sobre.',
    example: 'x25519-sealbox-v1',
  })
  @IsString()
  @Length(3, 64)
  @Matches(/^[a-z0-9-]+$/iu)
  alg!: string;
}

export class ApproveDeviceLinkDto {
  @ApiProperty({ example: 'AB3K7N2P', description: 'Código del QR (8 caracteres).' })
  @IsString()
  @Length(8, 8)
  @Matches(/^[2-9A-HJ-NP-Z]{8}$/iu)
  linkCode!: string;

  @ApiPropertyOptional({
    example: 'cuarto02',
    description: 'Nombre visible del TV en GET /devices.',
  })
  @IsOptional()
  @IsString()
  @Length(1, 80)
  deviceName?: string;

  @ApiPropertyOptional({
    description:
      'Sobre cifrado para la clave pública del TV. Obligatorio si el reto pidió transferStreamCode.',
    type: SealedConnectionDto,
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => SealedConnectionDto)
  sealedConnection?: SealedConnectionDto;
}

export class PollDeviceLinkQueryDto {
  @ApiProperty({
    description: 'Mismo deviceId usado al crear la sesión QR.',
    example: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  })
  @IsString()
  @Length(8, 128)
  @Matches(/^[0-9A-Za-z._:-]+$/u)
  deviceId!: string;
}

export class DeviceLinkCodeParamDto {
  @ApiProperty({ example: 'AB3K7N2P' })
  @IsString()
  @Length(8, 8)
  @Matches(/^[2-9A-HJ-NP-Z]{8}$/iu)
  code!: string;
}
