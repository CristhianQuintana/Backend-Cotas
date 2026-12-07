import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, Length, Matches } from 'class-validator';
import { CurrentUser } from '../../../../common/decorators/current-user.decorator';
import {
  DomainError,
  ErrorCodes,
  PublicMessages,
} from '../../../../common/exceptions/domain-error';
import { CLOCK, type Clock } from '../../../../common/utils/clock';
import type { AuthenticatedUser } from '../../domain/models/authenticated-user';
import { RegisterPushTokenUseCase } from '../../application/use-cases/register-push-token.use-case';
import { RevokeDeviceUseCase } from '../../application/use-cases/revoke-device.use-case';
import { StreamCodeMetadataUseCase } from '../../application/use-cases/stream-code-metadata.use-case';
import { LINE_ACCESS, type LineAccess } from '../../domain/ports/identity.ports';

class PushTokenDto {
  @IsString()
  @Length(20, 512)
  @Matches(/^[A-Za-z0-9_.:-]+$/u)
  token!: string;

  @IsString()
  @IsIn(['android', 'fcm', 'ios'])
  platform!: string;

  @IsOptional()
  @IsString()
  @Length(1, 64)
  appVersion?: string;

  @IsOptional()
  @IsString()
  @Length(1, 120)
  deviceModel?: string;
}

class DeviceIdParamDto {
  @IsUUID('4')
  id!: string;
}

class StreamCodeMetadataDto {
  @IsString()
  @IsIn(['manual', 'qr_transfer'])
  source!: 'manual' | 'qr_transfer';

  @IsString()
  @Length(1, 256)
  host!: string;

  @IsString()
  @Length(1, 80)
  usernameMasked!: string;
}

@ApiTags('devices')
@ApiBearerAuth()
@Controller('devices')
export class DevicesController {
  constructor(
    @Inject(RegisterPushTokenUseCase) private readonly registerPush: RegisterPushTokenUseCase,
    @Inject(LINE_ACCESS) private readonly lines: LineAccess,
    @Inject(RevokeDeviceUseCase) private readonly revokeDevice: RevokeDeviceUseCase,
    @Inject(StreamCodeMetadataUseCase) private readonly streamCode: StreamCodeMetadataUseCase,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  @Get()
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.lines.listDevices(user.id, user.deviceId);
  }

  /**
   * App en primer plano: marca este aparato como online.
   * TV/móvil deben llamar cada ~60 s mientras la app esté en uso.
   */
  @Post('heartbeat')
  @HttpCode(204)
  async heartbeat(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    if (!user.deviceId) {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }
    const result = await this.lines.touchDevicePresence(user.id, user.deviceId, this.clock.now());
    if (result === 'not_found') {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }
  }

  @Put('push-token')
  @HttpCode(204)
  async putPushToken(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: PushTokenDto,
  ): Promise<void> {
    await this.registerPush.execute(user, {
      token: body.token,
      platform: body.platform === 'fcm' ? 'android' : body.platform,
    });
  }

  /**
   * TV reporta Stream Code activo (manual o tras QR sellado). Sin contraseña.
   */
  @Put('me/stream-code')
  @HttpCode(204)
  async putStreamCode(
    @CurrentUser() user: AuthenticatedUser,
    @Body() body: StreamCodeMetadataDto,
  ): Promise<void> {
    await this.streamCode.upsert(user, {
      source: body.source,
      host: body.host,
      usernameMasked: body.usernameMasked,
    });
  }

  /** TV limpia metadatos al borrar la conexión Stream Code local. */
  @Delete('me/stream-code')
  @HttpCode(204)
  async deleteStreamCode(@CurrentUser() user: AuthenticatedUser): Promise<void> {
    await this.streamCode.clear(user);
  }

  @Delete(':id')
  @HttpCode(204)
  async revoke(
    @CurrentUser() user: AuthenticatedUser,
    @Param() params: DeviceIdParamDto,
  ): Promise<void> {
    await this.revokeDevice.execute(user, params.id);
  }
}
