import { createHmac } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type AppCredentialsCheck,
  type ChannelType,
  type ConversationDto,
  LIMITS,
  type MediaDto,
  type MessageDto,
} from '@conversa/shared';
import { AppConfig } from '../../../config/app-config.js';
import { safeEqual } from '../../../common/crypto/crypto.service.js';
import { InstanceSettingsService } from '../../instance/instance-settings.service.js';
import type {
  ChannelCredentials,
  ChannelProvider,
  ChannelSession,
  ConnectedAccount,
  ContactProfile,
  InboundEvent,
  OutboundMessage,
  RefreshedCredentials,
  SendResult,
} from '../provider/channel-provider.js';
import { ProviderError } from '../provider/channel-provider.js';
import { InstagramGraphClient } from './instagram-graph.client.js';
import { parseInstagramWebhook } from './instagram-webhook.parser.js';

const AUTHORIZE_URL = 'https://www.instagram.com/oauth/authorize';
const FACEBOOK_AUTHORIZE_URL = 'https://www.facebook.com/dialog/oauth';
const FACEBOOK_GRAPH_HOST = 'https://graph.facebook.com';
const TOKEN_HOST = 'https://api.instagram.com';
const SCOPES = [
  'instagram_business_basic',
  'instagram_business_manage_messages',
  'instagram_business_manage_comments',
];
const WEBHOOK_FIELDS = 'comments,messages,messaging_postbacks';
/** Stop reading assigned accounts after this many Graph pages, instead of connecting a truncated list. */
const ASSIGNED_ACCOUNT_PAGE_CAP = 10;
const MEDIA_FIELDS =
  'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp,comments_count';

interface GraphMedia {
  id: string;
  caption?: string;
  media_type: string;
  media_url?: string;
  thumbnail_url?: string;
  permalink?: string;
  timestamp: string;
  comments_count?: number;
}

interface GraphMessage {
  id: string;
  created_time?: string;
  message?: string;
  from?: { id: string; username?: string };
}

interface GraphConversation {
  id: string;
  updated_time?: string;
  participants?: { data?: Array<{ id: string; username?: string }> };
  messages?: { data?: GraphMessage[] };
}

export class InstagramAccountChoice {
  constructor(
    readonly accounts: Array<{ id: string; username: string }>,
    readonly accessToken: string,
    readonly clientBusinessId: string,
    readonly tokenExpiresAt: Date | null,
  ) {}
}

/** The code exchange answers either flat or wrapped in `data`, depending on the app's API version. */
type ShortLivedToken = { access_token?: string } | { data?: Array<{ access_token?: string }> };

export function readShortLivedToken(response: ShortLivedToken): string | null {
  if ('access_token' in response && response.access_token) return response.access_token;
  if ('data' in response) return response.data?.[0]?.access_token ?? null;
  return null;
}

/** A code Meta never issues, so the exchange always fails and only the reason matters. */
const PROBE_CODE = 'conversa-credentials-check';

/**
 * Reads Meta's answer to a code exchange made with a code that cannot work.
 * Instagram Login apps have no endpoint that checks an app ID and secret by
 * themselves, but the exchange authenticates the app before it looks at the
 * code: a complaint about the code means the app ID and secret passed, a
 * complaint about the app or the secret means they did not. Anything else is
 * reported as unknown rather than guessed.
 */
export function classifyCredentialsProbe(message: string): AppCredentialsCheck {
  if (/invalid platform app|invalid (client|app)[ _]?id|(client|app)[ _]secret/i.test(message))
    return 'invalid';
  if (
    /authori[sz]ation code|verification code|code has (expired|been used)|invalid code/i.test(
      message,
    )
  )
    return 'valid';
  return 'unknown';
}

function toMedia(media: GraphMedia): MediaDto {
  return {
    id: media.id,
    caption: media.caption ?? null,
    mediaType: media.media_type,
    thumbnailUrl:
      media.thumbnail_url ?? (media.media_type === 'VIDEO' ? null : (media.media_url ?? null)),
    permalink: media.permalink ?? null,
    publishedAt: media.timestamp,
    commentsCount: media.comments_count ?? null,
  };
}

/** Instagram's button template: up to three buttons, titles capped at 20 characters. */
function toPlatformMessage(message: OutboundMessage): unknown {
  const text = message.text.slice(0, LIMITS.dmTextLength);
  if (!message.buttons?.length) return { text };
  return {
    attachment: {
      type: 'template',
      payload: {
        template_type: 'button',
        text,
        buttons: message.buttons.slice(0, LIMITS.dmButtons).map((button) =>
          button.type === 'url'
            ? {
                type: 'web_url',
                url: button.url,
                title: button.label.slice(0, LIMITS.buttonLabelLength),
              }
            : {
                type: 'postback',
                payload: button.payload,
                title: button.label.slice(0, LIMITS.buttonLabelLength),
              },
        ),
      },
    },
  };
}

@Injectable()
export class InstagramProvider implements ChannelProvider {
  readonly type: ChannelType = 'INSTAGRAM';

  constructor(
    private readonly graph: InstagramGraphClient,
    private readonly settings: InstanceSettingsService,
    private readonly config: AppConfig,
  ) {}

  isConfigured(): boolean {
    return this.settings.instagram !== null;
  }

  private get app() {
    const app = this.settings.instagram;
    if (!app) throw new ProviderError('rejected', 'Instagram app credentials are not configured');
    return app;
  }

  // ---- Connecting ---------------------------------------------------------

  authorizationUrl(state: string, redirectUri: string): string {
    const app = this.app;
    if (app.login === 'unified') {
      const url = new URL(FACEBOOK_AUTHORIZE_URL);
      url.search = new URLSearchParams({
        client_id: app.appId,
        config_id: app.configId!,
        redirect_uri: redirectUri,
        response_type: 'code',
        state,
        prompt: 'login',
      }).toString();
      return url.toString();
    }
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      client_id: app.appId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPES.join(','),
      state,
      enable_fb_login: '0',
      force_authentication: '1',
    }).toString();
    return url.toString();
  }

  async checkAppCredentials(redirectUri: string): Promise<AppCredentialsCheck> {
    const app = this.settings.instagram;
    if (!app) return 'not_configured';
    try {
      if (app.login === 'unified') {
        await this.graph.request({
          method: 'GET',
          host: `${FACEBOOK_GRAPH_HOST}/${this.config.env.META_GRAPH_VERSION}`,
          path: '/oauth/access_token',
          query: {
            client_id: app.appId,
            client_secret: app.appSecret,
            redirect_uri: redirectUri,
            code: PROBE_CODE,
          },
        });
      } else {
        await this.graph.request({
          method: 'POST',
          host: TOKEN_HOST,
          path: '/oauth/access_token',
          form: {
            client_id: app.appId,
            client_secret: app.appSecret,
            grant_type: 'authorization_code',
            redirect_uri: redirectUri,
            code: PROBE_CODE,
          },
        });
      }
      return 'unknown';
    } catch (error) {
      if (!(error instanceof ProviderError) || error.kind === 'transient') return 'unknown';
      return classifyCredentialsProbe(error.message);
    }
  }

  async completeAuthorization(code: string, redirectUri: string): Promise<ConnectedAccount> {
    if (this.app.login === 'unified') {
      return this.completeUnifiedAuthorization(code, redirectUri);
    }
    const exchanged = await this.graph.request<ShortLivedToken>({
      method: 'POST',
      host: TOKEN_HOST,
      path: '/oauth/access_token',
      form: {
        client_id: this.app.appId,
        client_secret: this.app.appSecret,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
        code,
      },
    });
    const shortToken = readShortLivedToken(exchanged);
    if (!shortToken)
      throw new ProviderError('rejected', 'Instagram returned no access token for the code');
    // Short-lived tokens last an hour; exchange for a 60-day token right away.
    const long = await this.graph.request<{ access_token: string; expires_in?: number }>({
      host: 'https://graph.instagram.com',
      path: '/access_token',
      query: { grant_type: 'ig_exchange_token', client_secret: this.app.appSecret },
      accessToken: shortToken,
      tokenIn: 'query',
    });
    const profile = await this.graph.request<{
      user_id?: string | number;
      id: string;
      username: string;
      name?: string;
      profile_picture_url?: string;
    }>({
      path: '/me',
      query: { fields: 'user_id,username,name,profile_picture_url' },
      accessToken: long.access_token,
    });
    return {
      // Webhooks identify the account by its professional id (user_id), not
      // by the app-scoped id returned as `id`.
      externalId: String(profile.user_id ?? profile.id),
      username: profile.username,
      displayName: profile.name ?? null,
      avatarUrl: profile.profile_picture_url ?? null,
      accessToken: long.access_token,
      tokenExpiresAt: long.expires_in ? new Date(Date.now() + long.expires_in * 1000) : null,
      instagramLogin: 'instagram',
      clientBusinessId: null,
    };
  }

  private async completeUnifiedAuthorization(
    code: string,
    redirectUri: string,
  ): Promise<ConnectedAccount> {
    const host = `${FACEBOOK_GRAPH_HOST}/${this.config.env.META_GRAPH_VERSION}`;
    const exchanged = await this.graph.request<{ access_token?: string; expires_in?: number }>({
      method: 'GET',
      host,
      path: '/oauth/access_token',
      query: {
        client_id: this.app.appId,
        client_secret: this.app.appSecret,
        redirect_uri: redirectUri,
        code,
      },
    });
    const accessToken = exchanged.access_token;
    if (!accessToken)
      throw new ProviderError('rejected', 'Instagram returned no access token for the code');
    const tokenExpiresAt =
      typeof exchanged.expires_in === 'number'
        ? new Date(Date.now() + exchanged.expires_in * 1000)
        : null;

    const me = await this.graph.request<{ client_business_id?: string }>({
      host,
      path: '/me',
      query: { fields: 'client_business_id' },
      accessToken,
    });
    const clientBusinessId = me.client_business_id;
    if (!clientBusinessId)
      throw new ProviderError('rejected', 'Meta returned no client business id for the token');

    const accounts = await this.assignedInstagramAccounts(host, accessToken);
    if (accounts.length === 0)
      throw new ProviderError('rejected', 'No Instagram account was shared');
    if (accounts.length > 1)
      throw new InstagramAccountChoice(accounts, accessToken, clientBusinessId, tokenExpiresAt);

    const account = accounts[0]!;
    return {
      externalId: account.id,
      username: account.username,
      displayName: null,
      avatarUrl: null,
      accessToken,
      tokenExpiresAt,
      instagramLogin: 'unified',
      clientBusinessId,
    };
  }

  /** Every page of `/me/assigned_instagram_accounts`, or a rejection when the list does not end. */
  private async assignedInstagramAccounts(
    host: string,
    accessToken: string,
  ): Promise<Array<{ id: string; username: string }>> {
    const accounts: Array<{ id: string; username: string }> = [];
    let request: {
      host: string;
      path: string;
      query: Record<string, string>;
      accessToken: string;
    } = {
      host,
      path: '/me/assigned_instagram_accounts',
      query: { fields: 'id,username' },
      accessToken,
    };
    for (let page = 0; page < ASSIGNED_ACCOUNT_PAGE_CAP; page++) {
      const assigned = await this.graph.request<{
        data?: Array<{ id?: string; username?: string }>;
        paging?: { next?: string };
      }>(request);
      for (const entry of assigned.data ?? []) {
        if (
          typeof entry.id === 'string' &&
          entry.id.length > 0 &&
          typeof entry.username === 'string' &&
          entry.username.length > 0
        ) {
          accounts.push({ id: entry.id, username: entry.username });
        }
      }
      const next = assigned.paging?.next;
      if (!next) return accounts;
      if (page === ASSIGNED_ACCOUNT_PAGE_CAP - 1) {
        throw new ProviderError(
          'rejected',
          'Meta returned more pages of assigned Instagram accounts than Conversa will read',
        );
      }
      request = this.assignedAccountsPage(next, accessToken);
    }
    throw new ProviderError(
      'rejected',
      'Meta returned more pages of assigned Instagram accounts than Conversa will read',
    );
  }

  /** The next Graph page, with the token kept in the Authorization header. */
  private assignedAccountsPage(next: string, accessToken: string) {
    let url: URL;
    try {
      url = new URL(next);
    } catch {
      throw new ProviderError(
        'rejected',
        'Meta returned an unusable page of assigned Instagram accounts',
      );
    }
    if (url.origin !== FACEBOOK_GRAPH_HOST) {
      throw new ProviderError(
        'rejected',
        'Meta returned an unusable page of assigned Instagram accounts',
      );
    }
    const versionPrefix = `/${this.config.env.META_GRAPH_VERSION}`;
    const path = url.pathname.startsWith(versionPrefix)
      ? url.pathname.slice(versionPrefix.length)
      : url.pathname;
    const query: Record<string, string> = {};
    for (const [key, value] of url.searchParams) {
      if (key !== 'access_token') query[key] = value;
    }
    return { host: `${FACEBOOK_GRAPH_HOST}${versionPrefix}`, path, query, accessToken };
  }

  async refreshCredentials(credentials: ChannelCredentials): Promise<RefreshedCredentials> {
    const { accessToken, instagramLogin } = credentials;
    if (instagramLogin === 'unified') {
      const app = this.app;
      const host = `${FACEBOOK_GRAPH_HOST}/${this.config.env.META_GRAPH_VERSION}`;
      const result = await this.graph.request<{ access_token: string; expires_in?: number }>({
        method: 'GET',
        host,
        path: '/oauth/access_token',
        query: {
          grant_type: 'fb_exchange_token',
          client_id: app.appId,
          client_secret: app.appSecret,
          set_token_expires_in_60_days: 'true',
          fb_exchange_token: accessToken,
        },
      });
      return {
        accessToken: result.access_token,
        tokenExpiresAt: result.expires_in ? new Date(Date.now() + result.expires_in * 1000) : null,
      };
    }
    const result = await this.graph.request<{ access_token: string; expires_in?: number }>({
      host: 'https://graph.instagram.com',
      path: '/refresh_access_token',
      query: { grant_type: 'ig_refresh_token' },
      accessToken,
      tokenIn: 'query',
    });
    return {
      accessToken: result.access_token,
      tokenExpiresAt: result.expires_in ? new Date(Date.now() + result.expires_in * 1000) : null,
    };
  }

  async subscribeWebhooks(session: ChannelSession): Promise<void> {
    await this.graph.request({
      method: 'POST',
      host: this.graph.hostFor(session),
      path: `/${session.externalId}/subscribed_apps`,
      query: { subscribed_fields: WEBHOOK_FIELDS },
      accessToken: session.accessToken,
    });
  }

  // ---- Webhooks -----------------------------------------------------------

  verifySubscription(query: Record<string, unknown>): string | null {
    const app = this.settings.instagram;
    if (!app) return null;
    const token = query['hub.verify_token'];
    const challenge = query['hub.challenge'];
    if (
      query['hub.mode'] !== 'subscribe' ||
      typeof token !== 'string' ||
      typeof challenge !== 'string'
    )
      return null;
    if (!safeEqual(token, app.verifyToken)) return null;
    return /^[\w-]{1,128}$/.test(challenge) ? challenge : null;
  }

  verifySignature(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): boolean {
    const app = this.settings.instagram;
    const header = headers['x-hub-signature-256'];
    const signature = Array.isArray(header) ? header[0] : header;
    if (!app || !signature) return false;
    const expected = `sha256=${createHmac('sha256', app.appSecret).update(rawBody).digest('hex')}`;
    return safeEqual(signature, expected);
  }

  parse(payload: unknown): InboundEvent[] {
    return parseInstagramWebhook(payload);
  }

  // ---- Messaging ----------------------------------------------------------

  async sendPrivateReply(
    session: ChannelSession,
    commentId: string,
    message: OutboundMessage,
  ): Promise<SendResult> {
    return this.send(session, { comment_id: commentId }, message);
  }

  async sendMessage(
    session: ChannelSession,
    recipientId: string,
    message: OutboundMessage,
  ): Promise<SendResult> {
    return this.send(session, { id: recipientId }, message);
  }

  async replyToComment(session: ChannelSession, commentId: string, text: string): Promise<void> {
    await this.graph.request({
      method: 'POST',
      host: this.graph.hostFor(session),
      path: `/${commentId}/replies`,
      body: { message: text.slice(0, LIMITS.publicReplyLength) },
      accessToken: session.accessToken,
    });
  }

  /**
   * Instagram answers only for people in an open conversation with the
   * account, so every field may come back unknown.
   */
  async getContactProfile(session: ChannelSession, userId: string): Promise<ContactProfile> {
    try {
      const profile = await this.graph.request<{
        username?: string;
        is_user_follow_business?: boolean;
      }>({
        host: this.graph.hostFor(session),
        path: `/${encodeURIComponent(userId)}`,
        query: { fields: 'username,is_user_follow_business' },
        accessToken: session.accessToken,
      });
      return {
        username: profile.username ?? null,
        follows:
          typeof profile.is_user_follow_business === 'boolean'
            ? profile.is_user_follow_business
            : null,
      };
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'auth') throw error;
      return { username: null, follows: null };
    }
  }

  private async send(
    session: ChannelSession,
    recipient: Record<string, string>,
    message: OutboundMessage,
  ) {
    const result = await this.graph.request<{ message_id?: string }>({
      method: 'POST',
      host: this.graph.hostFor(session),
      path: `/${session.externalId}/messages`,
      body: { recipient, message: toPlatformMessage(message) },
      accessToken: session.accessToken,
    });
    return { messageId: result.message_id ?? null };
  }

  // ---- Content ------------------------------------------------------------

  async listMedia(session: ChannelSession, limit: number): Promise<MediaDto[]> {
    const page = await this.graph.request<{ data?: GraphMedia[] }>({
      host: this.graph.hostFor(session),
      path: `/${session.externalId}/media`,
      query: { fields: MEDIA_FIELDS, limit: String(Math.min(Math.max(limit, 1), 100)) },
      accessToken: session.accessToken,
    });
    return (page.data ?? []).map(toMedia);
  }

  async getMedia(session: ChannelSession, mediaId: string): Promise<MediaDto | null> {
    try {
      const media = await this.graph.request<GraphMedia>({
        host: this.graph.hostFor(session),
        path: `/${encodeURIComponent(mediaId)}`,
        query: { fields: MEDIA_FIELDS },
        accessToken: session.accessToken,
      });
      return toMedia(media);
    } catch (error) {
      if (error instanceof ProviderError && error.kind === 'rejected') return null;
      throw error;
    }
  }

  async listConversations(session: ChannelSession): Promise<ConversationDto[]> {
    const page = await this.graph.request<{ data?: GraphConversation[] }>({
      host: this.graph.hostFor(session),
      path: `/${session.externalId}/conversations`,
      query: {
        platform: 'instagram',
        fields: 'participants,updated_time,messages.limit(1){message,from,created_time}',
        limit: '25',
      },
      accessToken: session.accessToken,
    });
    return (page.data ?? []).map((conversation) => {
      const other =
        conversation.participants?.data?.find((p) => p.id !== session.externalId) ??
        conversation.participants?.data?.[0];
      return {
        id: conversation.id,
        participant: { id: other?.id ?? '', username: other?.username ?? null },
        lastMessage: conversation.messages?.data?.[0]?.message ?? null,
        updatedAt: conversation.updated_time ?? null,
      };
    });
  }

  async listMessages(session: ChannelSession, conversationId: string): Promise<MessageDto[]> {
    const conversation = await this.graph.request<{ messages?: { data?: GraphMessage[] } }>({
      host: this.graph.hostFor(session),
      path: `/${encodeURIComponent(conversationId)}`,
      query: { fields: 'messages{id,created_time,from,message}' },
      accessToken: session.accessToken,
    });
    return (conversation.messages?.data ?? [])
      .map((message) => ({
        id: message.id,
        text: message.message ?? null,
        fromSelf: message.from?.id === session.externalId,
        createdAt: message.created_time ?? null,
      }))
      .reverse();
  }
}
