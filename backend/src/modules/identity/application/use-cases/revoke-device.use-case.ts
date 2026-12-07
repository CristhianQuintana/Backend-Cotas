import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  DomainError,
  ErrorCodes,
  PublicMessages,
} from '../../../../common/exceptions/domain-error';
import { CLOCK, type Clock } from '../../../../common/utils/clock';
import type { AuthenticatedUser } from '../../domain/models/authenticated-user';
import { LINE_ACCESS, type LineAccess } from '../../domain/ports/identity.ports';
import { PlaybackMediaTicketStore } from '../../../playback/infrastructure/playback-media-ticket.store';
import { DevicePresenceNotifier } from './device-presence-notifier';

@Injectable()
export class RevokeDeviceUseCase {
  constructor(
    @Inject(LINE_ACCESS) private readonly lines: LineAccess,
    @Inject(DevicePresenceNotifier) private readonly presence: DevicePresenceNotifier,
    @Inject(CLOCK) private readonly clock: Clock,
    @Optional() private readonly tickets?: PlaybackMediaTicketStore,
  ) {}

  async execute(user: AuthenticatedUser, deviceId: string): Promise<void> {
    const now = this.clock.now();
    const target = await this.lines.findActiveDeviceForRevoke(user.id, deviceId);
    if (!target) {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }

    const result = await this.lines.revokeDevice(deviceId, user.id, now);
    if (result === 'not_found') {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }

    if (this.tickets) {
      await this.tickets.revokeForDevice(deviceId);
    }

    await this.presence.notifyDeviceForceLogout(target.pushToken, {
      deviceId: target.id,
      deviceName: target.deviceName,
    });
    await this.presence.notifySessionClosed(user.id, target.id, target.deviceName);
  }
}
