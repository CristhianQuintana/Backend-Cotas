import { Inject, Injectable } from '@nestjs/common';
import {
  DomainError,
  ErrorCodes,
  PublicMessages,
} from '../../../../common/exceptions/domain-error';
import { CLOCK, type Clock } from '../../../../common/utils/clock';
import type { AuthenticatedUser } from '../../domain/models/authenticated-user';
import {
  LINE_ACCESS,
  type LineAccess,
  type StreamCodeSourceCode,
} from '../../domain/ports/identity.ports';

export interface UpsertStreamCodeCommand {
  source: StreamCodeSourceCode;
  host: string;
  usernameMasked: string;
}

@Injectable()
export class StreamCodeMetadataUseCase {
  constructor(
    @Inject(LINE_ACCESS) private readonly lines: LineAccess,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async upsert(user: AuthenticatedUser, command: UpsertStreamCodeCommand): Promise<void> {
    if (!user.deviceId) {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }
    const host = normalizeStreamHost(command.host);
    const usernameMasked = command.usernameMasked.trim().slice(0, 80);
    if (!host || !usernameMasked) {
      throw new DomainError(ErrorCodes.validation, 400, PublicMessages.validation, [
        { field: !host ? 'host' : 'usernameMasked', rules: ['required'] },
      ]);
    }
    const result = await this.lines.upsertStreamCodeMetadata({
      userId: user.id,
      deviceId: user.deviceId,
      source: command.source,
      host,
      usernameMasked,
      now: this.clock.now(),
    });
    if (result === 'not_found') {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }
  }

  async clear(user: AuthenticatedUser): Promise<void> {
    if (!user.deviceId) {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }
    const result = await this.lines.clearStreamCodeMetadata(
      user.id,
      user.deviceId,
      this.clock.now(),
    );
    if (result === 'not_found') {
      throw new DomainError(ErrorCodes.notFound, 404, PublicMessages.notFound);
    }
  }
}

/** Host o base URL sin userinfo ni path de credenciales. */
export function normalizeStreamHost(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) {
    return null;
  }
  if (/\s/u.test(trimmed)) {
    return null;
  }
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
    const url = new URL(withScheme);
    if (url.username || url.password) {
      return null;
    }
    const host = url.host.toLowerCase();
    if (!host || host.includes('@')) {
      return null;
    }
    return host.slice(0, 256);
  } catch {
    return null;
  }
}
