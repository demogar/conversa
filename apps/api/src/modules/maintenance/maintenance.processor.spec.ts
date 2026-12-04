import { randomBytes } from 'node:crypto';
import type { Job, Queue } from 'bullmq';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import { AppConfig } from '../../config/app-config.js';
import type { Env } from '../../config/env.js';
import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import { MaintenanceTask } from '../../infra/queue/queues.js';
import type { Channel } from '../../generated/prisma/client.js';
import type { BufferService } from '../buffer/buffer.service.js';
import type { ChannelsService } from '../channels/channels.service.js';
import type { RefreshedCredentials } from '../channels/provider/channel-provider.js';
import type { ProviderRegistry } from '../channels/provider/provider.registry.js';
import type { ScopeResolver } from '../engine/scope-resolver.js';
import type { InstanceSettingsService } from '../instance/instance-settings.service.js';
import { MaintenanceProcessor } from './maintenance.processor.js';

function testCrypto(reencryptOnly = false): CryptoService {
  const config = new AppConfig({
    SECRET_KEY: 's'.repeat(48),
    ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    ENCRYPTION_KEYS_PREVIOUS: [],
  } as unknown as Env);
  if (!reencryptOnly) return new CryptoService(config);
  return new (class extends CryptoService {
    override needsReencryption(): boolean {
      return true;
    }
  })(config);
}

describe('MaintenanceProcessor token refresh', () => {
  async function refresh(
    crypto: CryptoService,
    channel: Channel,
    refreshCredentials: (credentials: unknown) => Promise<RefreshedCredentials>,
  ): Promise<string> {
    const updates: Array<{ data: { credentials: string } }> = [];
    const prisma = {
      channel: {
        findMany: () => Promise.resolve([channel]),
        update: (args: { data: { credentials: string } }) => {
          updates.push(args);
          return Promise.resolve(channel);
        },
      },
    } as unknown as PrismaService;
    const processor = new MaintenanceProcessor(
      {} as Queue,
      prisma,
      crypto,
      {
        credentials: () => crypto.decryptJson(channel.credentials),
        markNeedsReauth: () => Promise.resolve(),
      } as unknown as ChannelsService,
      {
        get: () => ({ refreshCredentials }),
      } as unknown as ProviderRegistry,
      {} as ScopeResolver,
      {} as BufferService,
      { reencrypt: () => Promise.resolve() } as unknown as InstanceSettingsService,
    );
    await processor.process({ name: MaintenanceTask.REFRESH_TOKENS } as Job);
    const written = updates[0]?.data.credentials;
    if (!written) throw new Error('credentials were not rewritten');
    return written;
  }

  it('keeps Unified login fields when a token is refreshed', async () => {
    const crypto = testCrypto();
    const channel = {
      id: 'ch-1',
      type: 'INSTAGRAM',
      status: 'ACTIVE',
      credentials: crypto.encryptJson({
        accessToken: 'old',
        refreshToken: 'refresh',
        instagramLogin: 'unified',
        clientBusinessId: 'biz-1',
      }),
      tokenExpiresAt: new Date(Date.now() + 60_000),
    } as Channel;
    const written = await refresh(crypto, channel, () =>
      Promise.resolve({
        accessToken: 'new-token',
        refreshToken: null,
        tokenExpiresAt: new Date('2026-06-01T00:00:00.000Z'),
      }),
    );
    expect(crypto.decryptJson(written)).toEqual({
      accessToken: 'new-token',
      refreshToken: 'refresh',
      instagramLogin: 'unified',
      clientBusinessId: 'biz-1',
    });
  });

  it('keeps Unified login fields when it only re-encrypts', async () => {
    const crypto = testCrypto(true);
    const channel = {
      id: 'ch-1',
      type: 'INSTAGRAM',
      status: 'ACTIVE',
      credentials: crypto.encryptJson({
        accessToken: 'old',
        refreshToken: 'refresh',
        instagramLogin: 'unified',
        clientBusinessId: 'biz-1',
      }),
      tokenExpiresAt: new Date(Date.now() + 40 * 86_400_000),
    } as Channel;
    const written = await refresh(crypto, channel, () =>
      Promise.reject(new Error('token is not due for refresh')),
    );
    expect(crypto.decryptJson(written)).toEqual({
      accessToken: 'old',
      refreshToken: 'refresh',
      instagramLogin: 'unified',
      clientBusinessId: 'biz-1',
    });
  });
});
