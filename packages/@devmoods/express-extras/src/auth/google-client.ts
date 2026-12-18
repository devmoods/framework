import { createFetch } from '@devmoods/fetch';
import { createRemoteJWKSet, jwtVerify } from 'jose';

const fetch = createFetch();

const googleJwks = createRemoteJWKSet(
  new URL('https://www.googleapis.com/oauth2/v3/certs'),
);

export async function exchangeGoogleAuthorizationCode({
  code,
  codeVerifier,
  clientId,
  clientSecret,
  redirectUri,
}: {
  code: string;
  /** The PKCE `code_verifier` that matches the `code_challenge`. */
  codeVerifier: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}) {
  const response = await fetch<{ id_token?: string | null }>(
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        code,
        code_verifier: codeVerifier,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    },
  );

  return response.jsonData!;
}

export async function verifyGoogleIdToken({
  token,
  clientId,
}: {
  token: string;
  clientId: string;
}) {
  const { payload } = await jwtVerify(token, googleJwks, {
    audience: clientId,
    issuer: ['https://accounts.google.com', 'accounts.google.com'],
  });

  return payload;
}
