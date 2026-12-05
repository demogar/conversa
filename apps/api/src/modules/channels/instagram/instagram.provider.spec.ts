import { AppConfig } from '../../../config/app-config.js';
import type { Env } from '../../../config/env.js';
import type {
  InstagramAppSettings,
  InstanceSettingsService,
} from '../../instance/instance-settings.service.js';
import { InstagramAccountChoice, InstagramProvider } from './instagram.provider.js';
import { InstagramGraphClient } from './instagram-graph.client.js';

const APP = {
  appId: '1234567890',
  appSecret: 'abcdef0123456789abcdef0123456789',
  verifyToken: 't',
  login: 'instagram' as const,
  configId: null,
};
const REDIRECT = 'https://conversa.example.com/api/v1/channels/oauth/instagram/callback';

function provider(app: InstagramAppSettings) {
  const config = new AppConfig({ META_GRAPH_VERSION: 'v24.0' } as Env);
  const graph = new InstagramGraphClient(config);
  return new InstagramProvider(
    graph,
    { instagram: app } as unknown as InstanceSettingsService,
    config,
  );
}

const recordedPaths: string[] = [];
let routeBodies: Record<string, unknown> = {};

function graphPathname(url: string): string {
  const pathname = new URL(url).pathname;
  return pathname.replace(/^\/v[\d.]+/, '');
}

function fetchRoutes(routes: Record<string, unknown>) {
  routeBodies = routes;
  recordedPaths.length = 0;
  global.fetch = (async (url: URL | string) => {
    const href = String(url);
    recordedPaths.push(href);
    const path = graphPathname(href);
    const keys = Object.keys(routeBodies).sort((a, b) => b.length - a.length);
    const key = keys.find((candidate) => {
      const queryAt = candidate.indexOf('?');
      if (queryAt === -1) return path === candidate;
      return path === candidate.slice(0, queryAt) && href.includes(candidate.slice(queryAt + 1));
    });
    const body = key ? routeBodies[key] : {};
    return { ok: true, status: 200, json: async () => body } as Response;
  }) as typeof fetch;
}

function requestedPaths(): string[] {
  return [...recordedPaths];
}

function requestedUrl(route: string): URL {
  const href = recordedPaths.find((path) => graphPathname(path) === route);
  if (!href) throw new Error(`No request matched route ${route}`);
  return new URL(href);
}

function unifiedApp() {
  return provider({ ...APP, login: 'unified', configId: '123456789012345' });
}

/** Meta's token endpoint, answering every exchange with the given status and body. */
function metaAnswers(status: number, body: unknown) {
  const calls: Array<{ url: string; body: string }> = [];
  global.fetch = (async (url: URL | string, init?: RequestInit) => {
    calls.push({ url: String(url), body: typeof init?.body === 'string' ? init.body : '' });
    return { ok: status < 400, status, json: async () => body } as Response;
  }) as typeof fetch;
  return calls;
}

describe('InstagramProvider.completeAuthorization unified', () => {
  it('returns the only assigned account and omits expiry when Meta omits expires_in', async () => {
    fetchRoutes({
      '/oauth/access_token': { access_token: 'system-user-token' },
      '/me': { client_business_id: 'biz-1' },
      '/me/assigned_instagram_accounts': { data: [{ id: 'ig-1', username: 'shop' }] },
    });
    const account = await unifiedApp().completeAuthorization('the-code', REDIRECT);
    expect(account).toMatchObject({
      externalId: 'ig-1',
      username: 'shop',
      displayName: null,
      avatarUrl: null,
      accessToken: 'system-user-token',
      tokenExpiresAt: null,
      instagramLogin: 'unified',
      clientBusinessId: 'biz-1',
    });
    expect(
      requestedPaths().some((path) =>
        path.startsWith('https://graph.facebook.com/v24.0/oauth/access_token'),
      ),
    ).toBe(true);
    expect(requestedPaths().filter((path) => path.includes('graph.facebook.com'))).toHaveLength(3);
    const exchange = requestedUrl('/oauth/access_token');
    expect(exchange.searchParams.get('redirect_uri')).toBe(REDIRECT);
    expect(exchange.searchParams.get('client_id')).toBe(APP.appId);
    expect(exchange.searchParams.has('scope')).toBe(false);
  });

  it('stores an expiry when Meta sends expires_in', async () => {
    fetchRoutes({
      '/oauth/access_token': { access_token: 'system-user-token', expires_in: 5_184_000 },
      '/me': { client_business_id: 'biz-1' },
      '/me/assigned_instagram_accounts': { data: [{ id: 'ig-1', username: 'shop' }] },
    });
    const account = await unifiedApp().completeAuthorization('the-code', REDIRECT);
    expect(account.tokenExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 5_180_000 * 1000);
  });

  it('fails when Meta shares no account or an account without a username', async () => {
    fetchRoutes({
      '/oauth/access_token': { access_token: 't' },
      '/me': { client_business_id: 'biz-1' },
      '/me/assigned_instagram_accounts': { data: [] },
    });
    await expect(unifiedApp().completeAuthorization('the-code', REDIRECT)).rejects.toMatchObject({
      kind: 'rejected',
    });

    fetchRoutes({
      '/oauth/access_token': { access_token: 't' },
      '/me': { client_business_id: 'biz-1' },
      '/me/assigned_instagram_accounts': { data: [{ id: 'ig-1' }] },
    });
    await expect(unifiedApp().completeAuthorization('the-code', REDIRECT)).rejects.toMatchObject({
      kind: 'rejected',
    });
  });

  it('does not connect when several accounts are assigned', async () => {
    fetchRoutes({
      '/oauth/access_token': { access_token: 'system-user-token' },
      '/me': { client_business_id: 'biz-1' },
      '/me/assigned_instagram_accounts': {
        data: [
          { id: 'ig-1', username: 'shop' },
          { id: 'ig-2', username: 'other' },
        ],
      },
    });
    await expect(unifiedApp().completeAuthorization('the-code', REDIRECT)).rejects.toBeInstanceOf(
      InstagramAccountChoice,
    );
  });

  it('applies the account rule to every page, not only the first', async () => {
    const next =
      'https://graph.facebook.com/v24.0/me/assigned_instagram_accounts?fields=id,username&after=page-2';
    fetchRoutes({
      '/oauth/access_token': { access_token: 'system-user-token' },
      '/me': { client_business_id: 'biz-1' },
      '/me/assigned_instagram_accounts': {
        data: [{ id: 'ig-1', username: 'shop' }],
        paging: { next },
      },
      '/me/assigned_instagram_accounts?after=page-2': {
        data: [{ id: 'ig-2', username: 'other' }],
      },
    });
    await expect(unifiedApp().completeAuthorization('the-code', REDIRECT)).rejects.toMatchObject({
      accounts: [
        { id: 'ig-1', username: 'shop' },
        { id: 'ig-2', username: 'other' },
      ],
    });
  });

  it('rejects the connection when assigned accounts run past the page cap', async () => {
    fetchRoutes({
      '/oauth/access_token': { access_token: 'system-user-token' },
      '/me': { client_business_id: 'biz-1' },
      '/me/assigned_instagram_accounts': {
        data: [{ id: 'ig-1', username: 'shop' }],
        paging: {
          next: 'https://graph.facebook.com/v24.0/me/assigned_instagram_accounts?fields=id,username&after=more',
        },
      },
    });
    await expect(unifiedApp().completeAuthorization('the-code', REDIRECT)).rejects.toMatchObject({
      kind: 'rejected',
    });
    expect(
      requestedPaths().filter((path) => path.includes('/me/assigned_instagram_accounts')),
    ).toHaveLength(10);
  });
});

describe('refresh and graph host', () => {
  it('refreshes a Unified token on graph.facebook.com', async () => {
    const calls = metaAnswers(200, { access_token: 'renewed', expires_in: 5_184_000 });
    const refreshed = await unifiedApp().refreshCredentials({
      accessToken: 'system-user-token',
      instagramLogin: 'unified',
      clientBusinessId: 'biz-1',
    });
    const url = new URL(calls[0]?.url ?? '');
    expect(url.origin + url.pathname).toBe('https://graph.facebook.com/v24.0/oauth/access_token');
    expect(url.searchParams.get('grant_type')).toBe('fb_exchange_token');
    expect(url.searchParams.get('set_token_expires_in_60_days')).toBe('true');
    expect(url.searchParams.get('fb_exchange_token')).toBe('system-user-token');
    expect(url.searchParams.has('grant_type') && url.searchParams.get('grant_type')).not.toBe(
      'ig_exchange_token',
    );
    expect(refreshed.accessToken).toBe('renewed');
    expect(refreshed.tokenExpiresAt).not.toBeNull();
  });

  it('keeps ig_refresh_token when the channel has no login method', async () => {
    const calls = metaAnswers(200, { access_token: 'renewed', expires_in: 5_184_000 });
    await provider(APP).refreshCredentials({ accessToken: 'old-ig-token' });
    expect(calls[0]?.url).toContain('graph.instagram.com');
    expect(calls[0]?.url).toContain('grant_type=ig_refresh_token');
  });

  it('subscribes a Unified channel on graph.facebook.com', async () => {
    const calls = metaAnswers(200, { success: true });
    await unifiedApp().subscribeWebhooks({
      channelId: 'ch-1',
      externalId: 'ig-1',
      accessToken: 'system-user-token',
      username: 'shop',
      instagramLogin: 'unified',
    });
    expect(calls[0]?.url.startsWith('https://graph.facebook.com/v24.0/ig-1/subscribed_apps')).toBe(
      true,
    );
  });
});
