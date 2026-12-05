import { updateInstagramSettingsSchema } from './instance';

const base = {
  appId: '1234567890',
  appSecret: 'abcdef0123456789abcdef0123456789',
  verifyToken: 'verify-token-1',
};

describe('updateInstagramSettingsSchema', () => {
  it('defaults a missing login to Instagram Login and ignores configId', () => {
    const parsed = updateInstagramSettingsSchema.parse({ ...base, configId: '123456789012345' });
    expect(parsed.login).toBe('instagram');
  });

  it('rejects Unified login without a configuration id', () => {
    const parsed = updateInstagramSettingsSchema.safeParse({ ...base, login: 'unified' });
    expect(parsed.success).toBe(false);
  });

  it('accepts a configuration id of 32 digits', () => {
    const configId = '1'.repeat(32);
    const parsed = updateInstagramSettingsSchema.parse({ ...base, login: 'unified', configId });
    expect(parsed.configId).toBe(configId);
  });
});
