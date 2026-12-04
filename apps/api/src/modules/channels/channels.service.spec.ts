import { jest } from '@jest/globals';
import { AppConfig } from '../../config/app-config.js';
import type { Env } from '../../config/env.js';
import type { AuditService } from '../audit/audit.service.js';
import type { CryptoService } from '../../common/crypto/crypto.service.js';
import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import type { Channel } from '../../generated/prisma/client.js';
import { ChannelsService } from './channels.service.js';
import type { ProviderRegistry } from './provider/provider.registry.js';

const channel = {
  id: 'ch-1',
  externalId: 'ig-1',
  username: 'shop',
} as Channel;

describe('ChannelsService.session', () => {
  const crypto = { decryptJson: jest.fn() };
  const service = new ChannelsService(
    {} as PrismaService,
    crypto as unknown as CryptoService,
    {} as ProviderRegistry,
    new AppConfig({} as Env),
    {} as AuditService,
  );

  it('treats credentials with no login method as Instagram Login', () => {
    crypto.decryptJson.mockReturnValue({ accessToken: 'tok' });
    expect(service.session(channel).instagramLogin).toBe('instagram');
  });

  it('keeps Unified login on the session', () => {
    crypto.decryptJson.mockReturnValue({
      accessToken: 'tok',
      instagramLogin: 'unified',
      clientBusinessId: 'biz-1',
    });
    expect(service.session(channel).instagramLogin).toBe('unified');
  });
});