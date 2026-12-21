import { exportJWK, generateKeyPair, type JWK, SignJWT } from 'jose';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

test('exchangeGoogleAuthorizationCode posts code exchange request', async () => {
  const fetchSpy = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ id_token: 'test-id-token' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );
  vi.stubGlobal('fetch', fetchSpy);

  const { exchangeGoogleAuthorizationCode } =
    await import('../google-client.js');

  const response = await exchangeGoogleAuthorizationCode({
    code: 'code-123',
    codeVerifier: 'verifier-456',
    clientId: 'client-id',
    clientSecret: 'client-secret',
    redirectUri: 'http://localhost/callback',
  });

  expect(response).toEqual({ id_token: 'test-id-token' });
  expect(fetchSpy).toHaveBeenCalledTimes(1);

  const request = fetchSpy.mock.calls[0]![0] as Request;

  expect(request).toBeInstanceOf(Request);
  expect(request.url).toBe('https://oauth2.googleapis.com/token');
  expect(request.method).toBe('POST');
  expect(request.headers.get('content-type')).toBe(
    'application/x-www-form-urlencoded',
  );
  expect(await request.text()).toBe(
    'code=code-123&code_verifier=verifier-456&client_id=client-id&client_secret=client-secret&redirect_uri=http%3A%2F%2Flocalhost%2Fcallback&grant_type=authorization_code',
  );
});

test('exchangeGoogleAuthorizationCode throws on non-ok response', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: 'bad_request' }), { status: 400 }),
      ),
  );

  const { exchangeGoogleAuthorizationCode } =
    await import('../google-client.js');

  await expect(
    exchangeGoogleAuthorizationCode({
      code: 'code-123',
      codeVerifier: 'verifier-456',
      clientId: 'client-id',
      clientSecret: 'client-secret',
      redirectUri: 'http://localhost/callback',
    }),
  ).rejects.toThrow('400  at');
});

test('verifyGoogleIdToken verifies token against Google JWKS', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = (await exportJWK(publicKey)) as JWK;
  jwk.use = 'sig';
  jwk.alg = 'RS256';
  jwk.kid = 'test-key';

  const fetchSpy = vi.fn().mockImplementation(async (input: string | URL) => {
    if (String(input) === 'https://www.googleapis.com/oauth2/v3/certs') {
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    throw new Error(`Unexpected fetch: ${String(input)}`);
  });
  vi.stubGlobal('fetch', fetchSpy);

  const { verifyGoogleIdToken } = await import('../google-client.js');

  const token = await new SignJWT({
    sub: '123',
    email: 'test@example.com',
    email_verified: true,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
    .setIssuer('https://accounts.google.com')
    .setAudience('client-id')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(privateKey);

  const payload = await verifyGoogleIdToken({
    token,
    clientId: 'client-id',
  });

  expect(payload.sub).toBe('123');
  expect(payload.email).toBe('test@example.com');
  expect(fetchSpy).toHaveBeenCalledWith(
    'https://www.googleapis.com/oauth2/v3/certs',
    expect.objectContaining({
      method: 'GET',
      redirect: 'manual',
    }),
  );
});
