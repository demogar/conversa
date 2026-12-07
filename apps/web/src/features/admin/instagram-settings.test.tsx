import type { InstagramAppSettingsDto } from '@conversa/shared';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mockApi, renderWithProviders } from '@/test/render';
import { InstagramSection } from './instagram-settings';

const urls = {
  oauthRedirect: 'https://conversa.example.com/api/v1/channels/oauth/instagram/callback',
  webhook: 'https://conversa.example.com/api/v1/webhooks/instagram',
  deauthorize: 'https://conversa.example.com/api/v1/webhooks/instagram/deauthorize',
  dataDeletion: 'https://conversa.example.com/api/v1/webhooks/instagram/data-deletion',
  privacyPolicy: 'https://conversa.example.com/legal/privacy',
  termsOfService: 'https://conversa.example.com/legal/terms',
};

function settings(overrides: Partial<InstagramAppSettingsDto> = {}): InstagramAppSettingsDto {
  return {
    configured: true,
    appId: '1234567890',
    appSecret: { configured: true, hint: '0000' },
    verifyToken: { configured: true, hint: '0000' },
    login: 'instagram',
    configId: null,
    urls,
    ...overrides,
  };
}

function renderSection(instagram: InstagramAppSettingsDto) {
  mockApi({
    'GET /instance/instagram/status': {
      sandbox: false,
      credentials: 'valid',
      webhookVerifiedAt: null,
      lastEventAt: null,
    },
  });
  renderWithProviders(<InstagramSection settings={instagram} sandbox={false} />);
}

describe('InstagramSection', () => {
  it('switches login method and clears credentials fields', async () => {
    renderSection(settings());
    const form = await screen.findByRole('form', { name: 'Instagram app' });

    expect(within(form).getByRole('radio', { name: 'Instagram Login' })).toBeChecked();
    expect(within(form).queryByLabelText(/Configuration id/i)).not.toBeInTheDocument();
    expect(within(form).getByLabelText(/Instagram app ID/)).toHaveValue('1234567890');

    await userEvent.click(within(form).getByRole('radio', { name: 'Unified login' }));
    expect(within(form).getByLabelText(/Meta app ID/)).toHaveValue('');
    expect(within(form).getByLabelText(/Configuration id/i)).toBeInTheDocument();
    expect(within(form).getAllByRole('button', { name: 'Save changes' })).toHaveLength(1);
  });

  it('requires a new app secret when the login method changes and does not call the API', async () => {
    const calls = mockApi({
      'GET /instance/instagram/status': {
        sandbox: false,
        credentials: 'valid',
        webhookVerifiedAt: null,
        lastEventAt: null,
      },
      'PATCH /instance/settings/instagram': {},
    });
    renderWithProviders(<InstagramSection settings={settings()} sandbox={false} />);
    const form = await screen.findByRole('form', { name: 'Instagram app' });

    await userEvent.click(within(form).getByRole('radio', { name: 'Unified login' }));
    await userEvent.type(within(form).getByLabelText(/Meta app ID/), '1234567890');
    await userEvent.type(within(form).getByLabelText(/Configuration id/i), '123456789012345');
    await userEvent.click(within(form).getByRole('button', { name: 'Save changes' }));

    const secret = within(form).getByLabelText('Meta app secret', { selector: 'input' });
    expect(secret).toHaveValue('');
    expect(secret).toHaveAccessibleDescription(/This field is required/);
    expect(calls.some((call) => call.method === 'PATCH')).toBe(false);
  });
});
