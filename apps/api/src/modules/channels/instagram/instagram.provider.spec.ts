import { AppConfig } from '../../../config/app-config.js';
import type { Env } from '../../../config/env.js';
import type { InstanceSettingsService } from '../../instance/instance-settings.service.js';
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

function provider(app: typeof APP | (typeof APP & { login: 'unified'; configId: string })) {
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
    const key = keys.find((candidate) => path === candidate);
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
    expect(requestedPaths().filter((path) => path.includes('graph.facebook.com'))).toHaveLength(
      3,
    );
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
});