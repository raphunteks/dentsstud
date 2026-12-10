import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { randomBytes } from 'node:crypto';
import { OAuthPkceService } from '../src/modules/ai-connections/oauth-pkce.service.js';
import { MultiProviderAdapter } from '../src/modules/ai-connections/multi-provider.adapter.js';
import { AiConnectionsService } from '../src/modules/ai-connections/ai-connections.service.js';
import { Cipher } from '../src/infra/crypto.js';
import type { Env } from '../src/config/env.js';

describe('Multi-Provider Member OAuth PKCE', () => {
  const masterKey = randomBytes(32).toString('base64');
  const cipher = new Cipher(masterKey);
  const baseEnv = {
    WEB_ORIGIN: 'https://motion.dentsweb.my.id',
    ANTHROPIC_API_BASE: 'https://api.anthropic.com',
    SECRETS_MASTER_KEY: masterKey,
  } as Env;

  let prevGoogleClientId: string | undefined;
  let prevGoogleClientSecret: string | undefined;

  beforeEach(() => {
    prevGoogleClientId = process.env.GOOGLE_OAUTH_CLIENT_ID;
    prevGoogleClientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  });

  afterEach(() => {
    if (prevGoogleClientId === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    else process.env.GOOGLE_OAUTH_CLIENT_ID = prevGoogleClientId;
    if (prevGoogleClientSecret === undefined) delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    else process.env.GOOGLE_OAUTH_CLIENT_SECRET = prevGoogleClientSecret;
    vi.restoreAllMocks();
  });

  function makeMockDb() {
    const insertedTransactions: any[] = [];
    const mockDb = {
      insert: vi.fn().mockReturnValue({
        values: vi.fn().mockImplementation((val) => {
          insertedTransactions.push(val);
          return Promise.resolve();
        }),
      }),
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockImplementation(() => Promise.resolve(insertedTransactions)),
          }),
        }),
      }),
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue([]),
        }),
      }),
    } as any;
    return { mockDb, insertedTransactions };
  }

  function makeSettings(stored: Record<string, any>) {
    return {
      raw: vi.fn().mockResolvedValue(stored),
    } as any;
  }

  describe('OAuthPkceService.resolveConfig & start', () => {
    it('sets code=true only for anthropic and omits access_type/prompt', async () => {
      const { mockDb } = makeMockDb();
      const svc = new OAuthPkceService(mockDb, baseEnv, cipher, makeSettings({}));

      const res = await svc.start('user-1', 'anthropic', 'https://motion.dentsweb.my.id/callback');
      const url = new URL(res.authorizeUrl);

      expect(url.searchParams.get('code')).toBe('true');
      expect(url.searchParams.get('access_type')).toBeNull();
      expect(url.searchParams.get('prompt')).toBeNull();
      expect(url.searchParams.get('redirect_uri')).toBe('https://platform.claude.com/oauth/code/callback');
    });

    it('gives DB ai.oauth_clients precedence over GOOGLE_OAUTH_CLIENT_ID env for gemini', async () => {
      process.env.GOOGLE_OAUTH_CLIENT_ID = 'env-google-client-id';
      process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'env-google-secret';

      const { mockDb } = makeMockDb();
      const settings = makeSettings({
        gemini: {
          clientId: 'db-gemini-client-id',
          clientSecretEnc: cipher.encrypt('db-gemini-secret', 'oauth-client:gemini'),
          redirectUri: 'https://custom.dentsweb.my.id/callback',
        },
      });
      const svc = new OAuthPkceService(mockDb, baseEnv, cipher, settings);

      const cfg = await svc.resolveConfig('gemini');
      expect(cfg).not.toBeNull();
      expect(cfg!.clientId).toBe('db-gemini-client-id');
      expect(cfg!.clientSecret).toBe('db-gemini-secret');
      expect(cfg!.redirectUri).toBe('https://custom.dentsweb.my.id/callback');
      expect(cfg!.explicitRedirectUri).toBe(true);

      const res = await svc.start('user-1', 'gemini');
      const url = new URL(res.authorizeUrl);
      expect(url.searchParams.get('client_id')).toBe('db-gemini-client-id');
      expect(url.searchParams.get('code')).toBeNull();
      expect(url.searchParams.get('access_type')).toBe('offline');
      expect(url.searchParams.get('prompt')).toBe('consent');
      expect(url.searchParams.get('redirect_uri')).toBe('https://custom.dentsweb.my.id/callback');
    });

    it('resolves antigravity via fallback to DB gemini, env gemini, and dedicated DB override', async () => {
      const { mockDb } = makeMockDb();

      // 1. Fallback to DB gemini
      const svcFallbackDb = new OAuthPkceService(
        mockDb,
        baseEnv,
        cipher,
        makeSettings({
          gemini: {
            clientId: 'db-gemini-id',
            clientSecretEnc: cipher.encrypt('db-gemini-sec', 'oauth-client:gemini'),
          },
        }),
      );
      const cfgFromGemini = await svcFallbackDb.resolveConfig('antigravity');
      expect(cfgFromGemini?.code).toBe('antigravity');
      expect(cfgFromGemini?.clientId).toBe('db-gemini-id');
      expect(cfgFromGemini?.clientSecret).toBe('db-gemini-sec');
      expect(cfgFromGemini?.explicitRedirectUri).toBe(false);

      const agStart = await svcFallbackDb.start('user-1', 'antigravity');
      const agUrl = new URL(agStart.authorizeUrl);
      expect(agUrl.searchParams.get('code')).toBeNull();
      expect(agUrl.searchParams.get('access_type')).toBe('offline');
      expect(agUrl.searchParams.get('prompt')).toBe('consent');

      // 2. Dedicated antigravity override wins over gemini
      const svcDedicated = new OAuthPkceService(
        mockDb,
        baseEnv,
        cipher,
        makeSettings({
          gemini: { clientId: 'db-gemini-id' },
          antigravity: {
            clientId: 'db-ag-dedicated-id',
            clientSecretEnc: cipher.encrypt('db-ag-sec', 'oauth-client:antigravity'),
            redirectUri: 'https://ag.dentsweb.my.id/callback',
          },
        }),
      );
      const cfgDedicated = await svcDedicated.resolveConfig('antigravity');
      expect(cfgDedicated?.code).toBe('antigravity');
      expect(cfgDedicated?.clientId).toBe('db-ag-dedicated-id');
      expect(cfgDedicated?.clientSecret).toBe('db-ag-sec');
      expect(cfgDedicated?.redirectUri).toBe('https://ag.dentsweb.my.id/callback');
      expect(cfgDedicated?.explicitRedirectUri).toBe(true);

      // 3. Fallback to env GOOGLE_OAUTH_CLIENT_ID when DB empty
      process.env.GOOGLE_OAUTH_CLIENT_ID = 'env-google-id';
      const svcEnvFallback = new OAuthPkceService(mockDb, baseEnv, cipher, makeSettings({}));
      const cfgFromEnv = await svcEnvFallback.resolveConfig('antigravity');
      expect(cfgFromEnv?.code).toBe('antigravity');
      expect(cfgFromEnv?.clientId).toBe('env-google-id');
    });

    it('resolves openai from DB and omits code=true and Google-only params on start', async () => {
      const { mockDb } = makeMockDb();
      const settings = makeSettings({
        openai: {
          clientId: 'openai-client-123',
          redirectUri: 'https://motion.dentsweb.my.id/callback',
        },
      });
      const svc = new OAuthPkceService(mockDb, baseEnv, cipher, settings);

      const res = await svc.start('user-1', 'openai', 'https://app.dentsweb.my.id/callback');
      const url = new URL(res.authorizeUrl);

      expect(url.origin + url.pathname).toBe('https://auth.openai.com/oauth/authorize');
      expect(url.searchParams.get('client_id')).toBe('openai-client-123');
      expect(url.searchParams.get('redirect_uri')).toBe('https://app.dentsweb.my.id/callback');
      expect(url.searchParams.get('code')).toBeNull();
      expect(url.searchParams.get('access_type')).toBeNull();
      expect(url.searchParams.get('prompt')).toBeNull();
      expect(url.searchParams.get('nonce')).toBeTruthy();
    });
  });

  describe('MultiProviderAdapter - antigravity OAuth vs Gateway', () => {
    it('routes antigravity OAuth without baseUrl to Google Generative Language API and strips ag/ prefix', async () => {
      const adapter = new MultiProviderAdapter();
      const fetchMock = vi.fn().mockImplementation(async (url: string, init?: any) => {
        if (url.includes('/v1beta/models?pageSize=50')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              models: [
                { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
              ],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: 'hello from google oauth' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
          }),
        };
      });
      vi.stubGlobal('fetch', fetchMock);

      const probeRes = await adapter.probe('antigravity', 'ya29.test-oauth-token', { isOAuth: true });
      expect(probeRes.status).toBe('CONNECTED');
      if (probeRes.status === 'CONNECTED') {
        expect(probeRes.models).toEqual(['gemini-2.5-pro', 'gemini-2.5-flash']);
      }
      expect(fetchMock).toHaveBeenCalledWith(
        'https://generativelanguage.googleapis.com/v1beta/models?pageSize=50',
        expect.objectContaining({ headers: { Authorization: 'Bearer ya29.test-oauth-token' } }),
      );

      // Strips ag/ prefix for Gemini models
      const msgRes = await adapter.messages(
        'antigravity',
        'ya29.test-oauth-token',
        { model: 'ag/gemini-2.5-flash', system: 'sys', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 },
        { isOAuth: true },
      );
      expect(msgRes.ok).toBe(true);
      if (msgRes.ok) {
        expect(msgRes.model).toBe('gemini-2.5-flash');
        expect(msgRes.text).toBe('hello from google oauth');
      }
      expect(fetchMock).toHaveBeenLastCalledWith(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ Authorization: 'Bearer ya29.test-oauth-token' }),
        }),
      );

      // Falls back non-gemini model (e.g. ag/claude-sonnet-4-5) to gemini-2.5-pro
      const fallbackRes = await adapter.messages(
        'antigravity',
        'ya29.test-oauth-token',
        { model: 'ag/claude-sonnet-4-5', system: '', messages: [{ role: 'user', content: 'hi' }], max_tokens: 50 },
        { isOAuth: true },
      );
      expect(fallbackRes.ok).toBe(true);
      if (fallbackRes.ok) {
        expect(fallbackRes.model).toBe('gemini-2.5-pro');
      }
      expect(fetchMock).toHaveBeenLastCalledWith(
        'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
        expect.anything(),
      );
    });

    it('routes antigravity with baseUrl through 9Router OpenAI-compatible gateway', async () => {
      const adapter = new MultiProviderAdapter();
      const fetchMock = vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/models')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ data: [{ id: 'ag/gemini-2.5-pro' }, { id: 'ag/claude-sonnet-4-5' }] }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{ message: { content: 'hello from 9router' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 4, completion_tokens: 3 },
          }),
        };
      });
      vi.stubGlobal('fetch', fetchMock);

      const probeRes = await adapter.probe('antigravity', '9r-key', { baseUrl: 'https://9router.example.com' });
      expect(probeRes.status).toBe('CONNECTED');
      expect(fetchMock).toHaveBeenCalledWith(
        'https://9router.example.com/v1/models',
        expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer 9r-key' }) }),
      );

      const msgRes = await adapter.messages(
        'antigravity',
        '9r-key',
        { model: 'ag/claude-sonnet-4-5', system: 'sys', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 },
        { baseUrl: 'https://9router.example.com' },
      );
      expect(msgRes.ok).toBe(true);
      if (msgRes.ok) {
        expect(msgRes.model).toBe('ag/claude-sonnet-4-5');
        expect(msgRes.text).toBe('hello from 9router');
      }
      expect(fetchMock).toHaveBeenLastCalledWith(
        'https://9router.example.com/v1/chat/completions',
        expect.objectContaining({ method: 'POST' }),
      );
    });
  });

  describe('AiConnectionsService.providers', () => {
    it('includes OAUTH_PKCE for anthropic, antigravity, gemini, and openai with provider-specific unavailable reasons', async () => {
      const fakeDb = {
        select: vi.fn().mockReturnValue({
          from: vi.fn().mockResolvedValue([]),
        }),
      } as any;
      const fakeOAuth = {
        isConfiguredAsync: vi.fn().mockImplementation(async (code: string) => code === 'anthropic'),
      } as any;

      const svc = new AiConnectionsService(
        fakeDb,
        cipher,
        {} as any,
        new MultiProviderAdapter(),
        fakeOAuth,
        { log: vi.fn() } as any,
        {} as any,
        { notify: vi.fn() } as any,
      );

      const list = await svc.providers();
      const byCode = new Map(list.map((p) => [p.code, p]));

      for (const code of ['anthropic', 'antigravity', 'gemini', 'openai']) {
        const provider = byCode.get(code);
        expect(provider, `missing provider ${code}`).toBeDefined();
        const oauthMethod = provider!.methods.find((m) => m.method === 'OAUTH_PKCE');
        expect(oauthMethod, `missing OAUTH_PKCE on ${code}`).toBeDefined();
        if (code === 'anthropic') {
          expect(oauthMethod!.available).toBe(true);
          expect(oauthMethod!.reason).toBeNull();
        } else {
          expect(oauthMethod!.available).toBe(false);
          expect(oauthMethod!.reason).toContain('06 AI Provider');
        }
      }

      expect(byCode.get('gemini')!.methods.find((m) => m.method === 'OAUTH_PKCE')!.reason).toContain('Google OAuth Client');
      expect(byCode.get('antigravity')!.methods.find((m) => m.method === 'OAUTH_PKCE')!.reason).toContain('Google OAuth Client');
      expect(byCode.get('openai')!.methods.find((m) => m.method === 'OAUTH_PKCE')!.reason).toContain('OpenAI/Codex OAuth Client');
    });
  });
});
