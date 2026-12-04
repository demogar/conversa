import { Injectable, Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import {
  type ChannelDto,
  type ChannelType,
  ErrorCode,
  hasRole,
  type MediaDto,
} from '@conversa/shared';
import { AppConfig } from '../../config/app-config.js';
import { CryptoService } from '../../common/crypto/crypto.service.js';
import { AppException } from '../../common/errors/app.exception.js';
import { PrismaService } from '../../infra/prisma/prisma.service.js';
import { InjectRedis } from '../../infra/redis/redis.module.js';
import type { Channel } from '../../generated/prisma/client.js';
import { AuditService } from '../audit/audit.service.js';
import {
  type ChannelCredentials,
  type ChannelProvider,
  type ChannelSession,
  type ConnectedAccount,
  ProviderError,
} from './provider/channel-provider.js';
import { InstagramAccountChoice } from './instagram/instagram.provider.js';
import { ProviderRegistry } from './provider/provider.registry.js';

const STATE_TTL_SECONDS = 10 * 60;
const CHOICE_TTL_SECONDS = 600;

interface OAuthState {
  w: string;
  u: string;
  t: ChannelType;
}

interface HeldInstagramChoice {
  workspaceId: string;
  userId: string;
  clientBusinessId: string;
  accessToken: string;
  tokenExpiresAt: string | null;
  accounts: Array<{ id: string; username: string }>;
}

export type ConnectResult = Channel | { kind: 'choose'; choiceId: string; workspaceId: string };

function instagramChoiceKey(choiceId: string): string {
  return `instagram-choice:${choiceId}`;
}

export function toChannelDto(channel: Channel): ChannelDto {
  return {
    id: channel.id,
    type: channel.type,
    externalId: channel.externalId,
    username: channel.username,
    displayName: channel.displayName,
    avatarUrl: channel.avatarUrl,
    status: channel.status,
    webhookSubscribed: channel.webhookSubscribed,
    tokenExpiresAt: channel.tokenExpiresAt?.toISOString() ?? null,
    connectedAt: channel.createdAt.toISOString(),
    lastEventAt: channel.lastEventAt?.toISOString() ?? null,
  };
}

@Injectable()
export class ChannelsService {
  private readonly logger = new Logger(ChannelsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: CryptoService,
    private readonly providers: ProviderRegistry,
    private readonly config: AppConfig,
    private readonly audit: AuditService,
    @InjectRedis() private readonly redis: Redis,
  ) {}

  async list(workspaceId: string): Promise<ChannelDto[]> {
    const channels = await this.prisma.channel.findMany({
      where: { workspaceId, status: { not: 'DISCONNECTED' } },
      orderBy: { createdAt: 'asc' },
    });
    return channels.map(toChannelDto);
  }

  async findInWorkspace(workspaceId: string, channelId: string): Promise<Channel> {
    const channel = await this.prisma.channel.findFirst({ where: { id: channelId, workspaceId } });
    if (!channel) throw AppException.notFound();
    return channel;
  }

  /** Everything stored for the account, decrypted (the refresh job needs the refresh token). */
  credentials(channel: Channel): ChannelCredentials {
    return this.crypto.decryptJson<ChannelCredentials>(channel.credentials);
  }

  /** Decrypted credentials for a call to the platform. */
  session(channel: Channel): ChannelSession {
    const credentials = this.credentials(channel);
    return {
      channelId: channel.id,
      externalId: channel.externalId,
      accessToken: credentials.accessToken,
      username: channel.username,
      instagramLogin: credentials.instagramLogin ?? 'instagram',
    };
  }

  async activeSession(
    workspaceId: string,
    channelId: string,
  ): Promise<{ channel: Channel; session: ChannelSession }> {
    const channel = await this.findInWorkspace(workspaceId, channelId);
    if (channel.status !== 'ACTIVE') throw new AppException(ErrorCode.CHANNEL_NEEDS_REAUTH);
    return { channel, session: this.session(channel) };
  }

  redirectUri(type: ChannelType): string {
    // TikTok only accepts redirect URLs that end in a slash; the route matches either way.
    const slash = type === 'TIKTOK' ? '/' : '';
    return this.config.url(`/api/v1/channels/oauth/${type.toLowerCase()}/callback${slash}`);
  }

  startConnect(workspaceId: string, userId: string, type: ChannelType): { url: string } {
    const provider = this.providers.getConfigured(type);
    const state = this.crypto.sign(
      'oauth-state',
      { w: workspaceId, u: userId, t: type },
      STATE_TTL_SECONDS,
    );
    return { url: provider.authorizationUrl(state, this.redirectUri(type)) };
  }

  /**
   * Finishes the OAuth flow. The signed state ties the callback to the person
   * and workspace that started it, so a forged or replayed callback cannot
   * attach an account to someone else's workspace.
   */
  async completeConnect(
    type: ChannelType,
    code: string,
    rawState: string,
    userId: string,
  ): Promise<ConnectResult> {
    const state = this.crypto.verify<OAuthState & Record<string, unknown>>('oauth-state', rawState);
    if (!state || state.t !== type || state.u !== userId)
      throw new AppException(ErrorCode.TOKEN_INVALID);
    const membership = await this.prisma.membership.findUnique({
      where: { workspaceId_userId: { workspaceId: state.w, userId } },
    });
    if (!membership || !hasRole(membership.role, 'ADMIN')) throw AppException.forbidden();

    const provider = this.providers.getConfigured(type);
    let account;
    try {
      account = await provider.completeAuthorization(code, this.redirectUri(type));
    } catch (error) {
      if (error instanceof InstagramAccountChoice) {
        const choiceId = this.crypto.randomToken(16);
        await this.redis.set(
          instagramChoiceKey(choiceId),
          this.crypto.encryptJson({
            workspaceId: state.w,
            userId: state.u,
            clientBusinessId: error.clientBusinessId,
            accessToken: error.accessToken,
            tokenExpiresAt: error.tokenExpiresAt?.toISOString() ?? null,
            accounts: error.accounts,
          }),
          'EX',
          CHOICE_TTL_SECONDS,
        );
        return { kind: 'choose' as const, choiceId, workspaceId: state.w };
      }
      this.logger.warn({ err: error }, 'OAuth exchange failed');
      throw new AppException(ErrorCode.PROVIDER_ERROR);
    }

    const channel = await this.saveAccount(type, state.w, userId, account);
    return this.finishConnect(provider, type, userId, state.w, account.username, channel);
  }

  /** Accounts waiting on the admin who started this Unified login, without the token. */
  async instagramChoice(
    userId: string,
    workspaceId: string,
    choiceId: string,
  ): Promise<{ accounts: Array<{ id: string; username: string }> }> {
    const payload = await this.readHeldChoice(userId, workspaceId, choiceId);
    return {
      accounts: payload.accounts.map((account) => ({ id: account.id, username: account.username })),
    };
  }

  /** Saves the one account the admin picked and drops the pending choice. */
  async chooseInstagramAccount(
    userId: string,
    workspaceId: string,
    input: { id: string; externalId: string },
  ): Promise<Channel> {
    const payload = await this.readHeldChoice(userId, workspaceId, input.id);
    const account = payload.accounts.find((item) => item.id === input.externalId);
    if (!account) throw AppException.notFound();
    const provider = this.providers.getConfigured('INSTAGRAM');
    const channel = await this.saveAccount('INSTAGRAM', workspaceId, userId, {
      externalId: account.id,
      username: account.username,
      displayName: null,
      avatarUrl: null,
      accessToken: payload.accessToken,
      refreshToken: null,
      tokenExpiresAt: payload.tokenExpiresAt ? new Date(payload.tokenExpiresAt) : null,
      instagramLogin: 'unified',
      clientBusinessId: payload.clientBusinessId,
    });
    await this.redis.del(instagramChoiceKey(input.id));
    return this.finishConnect(
      provider,
      'INSTAGRAM',
      userId,
      workspaceId,
      account.username,
      channel,
    );
  }

  private async readHeldChoice(
    userId: string,
    workspaceId: string,
    choiceId: string,
  ): Promise<HeldInstagramChoice> {
    const raw = await this.redis.get(instagramChoiceKey(choiceId));
    if (!raw) throw AppException.notFound();
    let payload: HeldInstagramChoice;
    try {
      payload = this.crypto.decryptJson<HeldInstagramChoice>(raw);
    } catch {
      throw AppException.notFound();
    }
    if (
      !payload ||
      payload.userId !== userId ||
      payload.workspaceId !== workspaceId ||
      !Array.isArray(payload.accounts)
    ) {
      throw AppException.notFound();
    }
    return payload;
  }

  private async saveAccount(
    type: ChannelType,
    workspaceId: string,
    userId: string,
    account: ConnectedAccount,
  ): Promise<Channel> {
    const existing = await this.prisma.channel.findUnique({
      where: { type_externalId: { type, externalId: account.externalId } },
    });
    if (existing && existing.workspaceId !== workspaceId) {
      if (existing.status !== 'DISCONNECTED')
        throw new AppException(ErrorCode.CHANNEL_IN_OTHER_WORKSPACE);
      await this.prisma.channel.delete({ where: { id: existing.id } });
    }

    const data = {
      username: account.username,
      displayName: account.displayName,
      avatarUrl: account.avatarUrl,
      credentials: this.crypto.encryptJson({
        accessToken: account.accessToken,
        refreshToken: account.refreshToken ?? null,
        instagramLogin: account.instagramLogin ?? 'instagram',
        clientBusinessId: account.clientBusinessId ?? null,
      } satisfies ChannelCredentials),
      tokenExpiresAt: account.tokenExpiresAt,
      status: 'ACTIVE' as const,
      lastError: null,
    };
    return this.prisma.channel.upsert({
      where: { type_externalId: { type, externalId: account.externalId } },
      create: {
        ...data,
        type,
        externalId: account.externalId,
        workspaceId,
        connectedById: userId,
      },
      update: data,
    });
  }

  private async finishConnect(
    provider: ChannelProvider,
    type: ChannelType,
    userId: string,
    workspaceId: string,
    username: string,
    channel: Channel,
  ): Promise<Channel> {
    try {
      await provider.subscribeWebhooks(this.session(channel));
      channel = await this.prisma.channel.update({
        where: { id: channel.id },
        data: { webhookSubscribed: true },
      });
    } catch (error) {
      this.logger.warn({ err: error, channelId: channel.id }, 'Webhook subscription failed');
      channel = await this.prisma.channel.update({
        where: { id: channel.id },
        data: { webhookSubscribed: false, lastError: (error as Error).message.slice(0, 500) },
      });
    }

    await this.audit.record({
      action: 'channel.connected',
      actorId: userId,
      workspaceId,
      targetType: 'channel',
      targetId: channel.id,
      metadata: { type, username },
    });
    return channel;
  }

  /**
   * Forgets the credentials and pauses the channel's automations, keeping
   * history. Reconnecting the same account brings everything back.
   */
  async disconnect(workspaceId: string, channelId: string, actorId: string | null): Promise<void> {
    const channel = await this.findInWorkspace(workspaceId, channelId);
    await this.prisma.$transaction([
      this.prisma.channel.update({
        where: { id: channel.id },
        data: {
          status: 'DISCONNECTED',
          credentials: this.crypto.encryptJson({ accessToken: '' }),
          webhookSubscribed: false,
        },
      }),
      this.prisma.automation.updateMany({
        where: { channelId: channel.id, status: 'ACTIVE' },
        data: { status: 'PAUSED' },
      }),
    ]);
    await this.audit.record({
      action: 'channel.disconnected',
      actorId,
      workspaceId,
      targetType: 'channel',
      targetId: channel.id,
    });
  }

  /** Called when the platform rejects the credentials. */
  async markNeedsReauth(channelId: string, error: unknown): Promise<void> {
    await this.prisma.channel.updateMany({
      where: { id: channelId, status: 'ACTIVE' },
      data: {
        status: 'NEEDS_REAUTH',
        lastError: String((error as Error)?.message ?? error).slice(0, 500),
      },
    });
  }

  async listMedia(workspaceId: string, channelId: string, limit: number): Promise<MediaDto[]> {
    const { channel, session } = await this.activeSession(workspaceId, channelId);
    return this.callProvider(channel, () =>
      this.providers.get(channel.type).listMedia(session, limit),
    );
  }

  /** The usernames Conversa knows for some of a channel's contacts, by their platform id. */
  async contactUsernames(channelId: string, externalIds: string[]): Promise<Map<string, string>> {
    const contacts = await this.prisma.contact.findMany({
      where: { channelId, externalId: { in: externalIds }, username: { not: null } },
      select: { externalId: true, username: true },
    });
    return new Map(contacts.map((contact) => [contact.externalId, contact.username ?? '']));
  }

  /** Runs a provider call for a request, translating provider failures into API errors. */
  async callProvider<T>(channel: Channel, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      if (error.kind === 'auth') {
        await this.markNeedsReauth(channel.id, error);
        throw new AppException(ErrorCode.CHANNEL_NEEDS_REAUTH);
      }
      if (error.kind === 'window_closed') throw new AppException(ErrorCode.MESSAGING_WINDOW_CLOSED);
      if (error.kind === 'rate_limit') throw new AppException(ErrorCode.RATE_LIMITED);
      this.logger.warn({ err: error, channelId: channel.id }, 'Provider call failed');
      throw new AppException(ErrorCode.PROVIDER_ERROR);
    }
  }
}
