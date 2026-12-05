import { randomBytes } from 'node:crypto';
import { jest } from '@jest/globals';
import type { Redis } from 'ioredis';
import { AppConfig } from '../../config/app-config.js';
import type { Env } from '../../config/env.js';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import type { AuditService } from '../audit/audit.service.js';
import type { PrismaService } from '../../infra/prisma/prisma.service.js';
import type { Channel } from '../../generated/prisma/client.js';
import { ChannelsService } from './channels.service.js';
import { InstagramAccountChoice } from './instagram/instagram.provider.js';
import type { ChannelCredentials } from './provider/channel-provider.js';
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
    {} as Redis,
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

interface ChannelWrite {
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  credentials: string;
  tokenExpiresAt: Date | null;
  status: 'ACTIVE';
  lastError: null;
}

interface ChannelUpsertArgs {
  create: ChannelWrite & {
    type: string;
    externalId: string;
    workspaceId: string;
    connectedById: string;
  };
  update: ChannelWrite;
}

interface SavedChannel extends ChannelWrite {
  id: string;
  type: string;
  externalId: string;
  workspaceId: string;
  connectedById: string;
  webhookSubscribed: boolean;
  createdAt: Date;
}

function redisKey(choiceId: string): string {
  return `instagram-choice:${choiceId}`;
}

describe('ChannelsService Instagram account choice', () => {
  const env = {
    SECRET_KEY: 's'.repeat(48),
    ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    ENCRYPTION_KEYS_PREVIOUS: [],
    APP_URL: 'https://conversa.example.com',
  } as unknown as Env;
  const config = new AppConfig(env);
  const crypto = new CryptoService(config);
  const signedState = crypto.sign('oauth-state', { w: 'ws-1', u: 'user-1', t: 'INSTAGRAM' }, 600);
  const saved = new Map<string, SavedChannel>();
  const upsert = jest.fn((args: ChannelUpsertArgs) => {
    const row: SavedChannel = {
      id: 'ch-new',
      webhookSubscribed: false,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      ...args.create,
    };
    saved.set(row.id, row);
    return Promise.resolve(row);
  });
  const values = new Map<string, { value: string; ttl: number }>();
  const redis = {
    set(key: string, value: string, mode: string, ttl: number) {
      if (mode !== 'EX') throw new Error('expected EX');
      values.set(key, { value, ttl });
      return 'OK';
    },
    get(key: string) {
      return values.get(key)?.value ?? null;
    },
    del(key: string) {
      values.delete(key);
      return 1;
    },
    ttl(key: string) {
      return values.get(key)?.ttl ?? null;
    },
  };
  const provider = {
    completeAuthorization: jest.fn((): Promise<unknown> => Promise.resolve(undefined)),
    subscribeWebhooks: jest.fn(() => Promise.resolve()),
  };
  const prisma = {
    membership: { findUnique: jest.fn(() => Promise.resolve({ role: 'ADMIN' as const })) },
    channel: {
      findUnique: jest.fn(() => Promise.resolve(null)),
      delete: jest.fn(() => Promise.resolve({})),
      upsert,
      update: jest.fn((args: { where: { id: string }; data: Partial<SavedChannel> }) => {
        const current = saved.get(args.where.id);
        if (!current) return Promise.reject(new Error('missing channel'));
        const next = { ...current, ...args.data };
        saved.set(args.where.id, next);
        return Promise.resolve(next);
      }),
    },
  } as unknown as PrismaService;
  const service = new ChannelsService(
    prisma,
    crypto,
    { getConfigured: () => provider } as unknown as ProviderRegistry,
    config,
    { record: () => Promise.resolve() } as unknown as AuditService,
    redis as unknown as Redis,
  );

  function decrypt(value: string): ChannelCredentials {
    return crypto.decryptJson<ChannelCredentials>(value);
  }

  function upsertPayload(): ChannelWrite {
    const args = upsert.mock.calls.at(-1)?.[0];
    if (!args) throw new Error('channel.upsert was not called');
    return args.update;
  }

  function choiceHeld(): InstagramAccountChoice {
    return new InstagramAccountChoice(
      [
        { id: 'ig-1', username: 'shop' },
        { id: 'ig-2', username: 'other' },
      ],
      'system-user-token',
      'biz-1',
      null,
    );
  }

  beforeEach(() => {
    saved.clear();
    values.clear();
    upsert.mockClear();
    provider.completeAuthorization.mockReset();
    provider.completeAuthorization.mockRejectedValue(choiceHeld());
  });

  it('does not save a channel when several Instagram accounts are assigned', async () => {
    provider.completeAuthorization.mockRejectedValue(choiceHeld());
    const result = await service.completeConnect('INSTAGRAM', 'code', signedState, 'user-1');
    expect(result).toMatchObject({ kind: 'choose', workspaceId: 'ws-1' });
    expect(upsert).not.toHaveBeenCalled();
    if (!('choiceId' in result)) throw new Error('expected a choice');
    const stored = redis.get(redisKey(result.choiceId));
    expect(stored).toBeTruthy();
    expect(decrypt(stored ?? '')).toMatchObject({
      workspaceId: 'ws-1',
      userId: 'user-1',
      clientBusinessId: 'biz-1',
      accessToken: 'system-user-token',
      tokenExpiresAt: null,
      accounts: [
        { id: 'ig-1', username: 'shop' },
        { id: 'ig-2', username: 'other' },
      ],
    });
    expect(redis.ttl(redisKey(result.choiceId))).toBe(600);
  });

  it('saves only the account the admin picked, then forgets the pending choice', async () => {
    const held = await service.completeConnect('INSTAGRAM', 'code', signedState, 'user-1');
    if (!('choiceId' in held)) throw new Error('expected a choice');
    const channel = await service.chooseInstagramAccount('user-1', 'ws-1', {
      id: held.choiceId,
      externalId: 'ig-2',
    });
    expect(channel.externalId).toBe('ig-2');
    expect(channel.username).toBe('other');
    expect(decrypt(upsertPayload().credentials)).toMatchObject({
      accessToken: 'system-user-token',
      instagramLogin: 'unified',
      clientBusinessId: 'biz-1',
    });
    expect(redis.get(redisKey(held.choiceId))).toBeNull();
  });

  it('saves a single Unified account without a picker', async () => {
    provider.completeAuthorization.mockResolvedValue({
      externalId: 'ig-1',
      username: 'shop',
      displayName: null,
      avatarUrl: null,
      accessToken: 'system-user-token',
      tokenExpiresAt: null,
      instagramLogin: 'unified',
      clientBusinessId: 'biz-1',
    });
    const channel = await service.completeConnect('INSTAGRAM', 'code', signedState, 'user-1');
    if ('kind' in channel) throw new Error('expected a saved channel');
    expect(channel.externalId).toBe('ig-1');
    expect(decrypt(upsertPayload().credentials).instagramLogin).toBe('unified');
  });

  it('refuses an account that was not in the held list', async () => {
    const held = await service.completeConnect('INSTAGRAM', 'code', signedState, 'user-1');
    if (!('choiceId' in held)) throw new Error('expected a choice');
    await expect(
      service.chooseInstagramAccount('user-1', 'ws-1', {
        id: held.choiceId,
        externalId: 'ig-9',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(upsert).not.toHaveBeenCalled();
  });

  it('refuses a choice held for a different person', async () => {
    const held = await service.completeConnect('INSTAGRAM', 'code', signedState, 'user-1');
    if (!('choiceId' in held)) throw new Error('expected a choice');
    await expect(
      service.chooseInstagramAccount('user-2', 'ws-1', {
        id: held.choiceId,
        externalId: 'ig-2',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(upsert).not.toHaveBeenCalled();
  });

  it('lists the held accounts without the access token', async () => {
    const held = await service.completeConnect('INSTAGRAM', 'code', signedState, 'user-1');
    if (!('choiceId' in held)) throw new Error('expected a choice');
    await expect(service.instagramChoice('user-1', 'ws-1', held.choiceId)).resolves.toEqual({
      accounts: [
        { id: 'ig-1', username: 'shop' },
        { id: 'ig-2', username: 'other' },
      ],
    });
  });
});
