import { createHash } from 'node:crypto';

// Must be `import type`: an inline type specifier leaves an import in the
// output, and then every app needs @simplewebauthn/server installed.
// oxlint-disable-next-line import/consistent-type-specifier-style
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransport,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';

import { config } from '@devmoods/config';
import { DoesNotExistError } from '@devmoods/postgres';

import { InvalidToken } from './errors.js';
import { getTokenResponseSchema, routeSchema } from './routeSchema.js';
import { createTokenResponse } from './token.js';
import {
  type AnyUser,
  type AuthProvider,
  type AuthProviderContext,
} from './types.js';

import { CURRENT_USER_CONTEXT_KEY, useRequestContext } from '../context.js';
import { BadRequest, Conflict } from '../errors.js';
import { importOptional } from '../importOptional.js';
import { getLogger } from '../logger.js';
import { type ValidationSchema } from '../validate.js';

const logger = getLogger('auth');

/** How long the user has to answer the browser, in seconds. */
const CHALLENGE_EXPIRES = 5 * 60;

/** A new passkey, for the app to save. */
export interface Passkey {
  /** The id of the credential, in base64url. Unique for all users. */
  id: string;
  /** In base64url. Not a secret. */
  publicKey: string;
  /** How many times it was used, up to 2^32 - 1. Many passkeys always say 0. */
  counter: number;
  /** How the browser can reach it, like `internal`, `hybrid` or `usb`. */
  transports: string[];
}

/** A saved passkey, as the app gives it back. */
export interface StoredPasskey {
  id: string;
  /** The user who added it. */
  userId: string | number;
  publicKey: string;
  /** Can be a string, as `pg` gives a `bigint`. */
  counter: number | string;
}

export interface PasskeyAuthProviderOptions<UserModel = AnyUser> {
  /** The name of the app. Some browsers show it. */
  rpName: string;
  /**
   * The domain the passkeys belong to: the host of the page, or a parent
   * domain of it. Passkeys stop working when it changes. Default: the host of
   * `PUBLIC_URL`.
   */
  rpId?: string;
  /**
   * The origins a passkey can be used from, like `https://app.example.com`.
   * Default: the origin of `PUBLIC_URL`.
   */
  origins?: string[];
  /** What the browser shows next to the passkey, like the email of the user. */
  getAccountName(user: UserModel): string;
  /** The passkeys of the user, so the same device is not added twice. */
  getPasskeys(
    user: UserModel,
  ): Promise<{ id: string; transports?: string[] | null }[]>;
  /** Find a passkey by its `id`, for all users. */
  getPasskey(id: string): Promise<StoredPasskey | null>;
  /**
   * Save a new passkey of a logged-in user. Insert it, and let it fail when
   * the `id` is there already: never move a passkey to another user. Tell the
   * user about it, for example by email: a stolen session can add one too.
   * If your app has password signup, throw `Forbidden()` until the email is
   * verified: somebody else may have made the account.
   */
  savePasskey(user: UserModel, passkey: Passkey): Promise<void>;
  /**
   * Called on each login, before the session is made. Save the new `counter`,
   * so a copy of a security key can be found. Two logins can come at once, so
   * keep the highest. If it throws, the user is not logged in: throw
   * `Unauthorized()` when the passkey was deleted in the meantime.
   */
  onPasskeyUsed(passkey: StoredPasskey, counter: number): Promise<void>;
}

const loadWebAuthn = () =>
  importOptional(
    '@simplewebauthn/server',
    () => import('@simplewebauthn/server'),
    'PasskeyAuthProvider',
    { dev: false },
  );

function getPublicUrl() {
  const url = URL.parse(config.PUBLIC_URL);
  if (!url) {
    throw new Error(
      'PasskeyAuthProvider needs PUBLIC_URL to be a URL, or both rpId and origins',
    );
  }
  return url;
}

/**
 * The id of the user in the passkey. The browser keeps one passkey per id and
 * domain, so it must be the same each time. A hash, since it can be 64 bytes
 * at most. Do not change it: a login must match it, so all saved passkeys
 * would stop working.
 */
const getUserHandle = (userId: string | number) =>
  createHash('sha256').update(String(userId)).digest();

/** The `challenge` the browser signed. It is checked after this. */
function readChallenge(clientDataJSON: string): string {
  let challenge: unknown;
  try {
    ({ challenge } = JSON.parse(
      Buffer.from(clientDataJSON, 'base64url').toString('utf-8'),
    ));
  } catch (error) {
    throw BadRequest('clientDataJSON is not valid', { cause: error });
  }
  if (typeof challenge !== 'string') {
    throw BadRequest('clientDataJSON has no challenge');
  }
  return challenge;
}

/**
 * Runs a check from SimpleWebAuthn. It uses none of the hooks or the token
 * storage, and throws a plain `Error` for an answer that is wrong, so all its
 * errors are a 401. The reason is logged: an origin that is not in `origins`
 * also ends up here.
 */
async function check<T extends { verified: boolean }>(
  what: string,
  verify: () => Promise<T>,
): Promise<T & { verified: true }> {
  let result: T;
  try {
    result = await verify();
  } catch (error) {
    logger.warn(`${what} failed: ${(error as Error).message}`);
    throw new InvalidToken('Invalid passkey', { cause: error });
  }
  if (!result.verified) {
    logger.warn(`${what} failed: wrong signature`);
    throw new InvalidToken('Invalid passkey');
  }
  return result as T & { verified: true };
}

const base64url = (maxLength: number): ValidationSchema => ({
  type: 'string',
  minLength: 1,
  maxLength,
  pattern: '^[A-Za-z0-9_-]+$',
});

/** What `toJSON()` of a `PublicKeyCredential` gives, with this `response`. */
const credentialSchema = <Response extends { clientDataJSON: string }>(
  properties: Record<keyof Response & string, ValidationSchema>,
  required: (keyof Response & string)[],
) =>
  routeSchema<{
    id: string;
    rawId: string;
    type: 'public-key';
    response: Response;
  }>({
    type: 'object',
    properties: {
      // An id is 1023 bytes at most
      id: base64url(1364),
      rawId: base64url(1364),
      type: { type: 'string', enum: ['public-key'] },
      response: { type: 'object', properties, required },
    },
    required: ['id', 'rawId', 'type', 'response'],
  });

const getRegistrationSchema = credentialSchema<{
  clientDataJSON: string;
  attestationObject: string;
  transports?: string[];
}>(
  {
    clientDataJSON: base64url(4096),
    attestationObject: base64url(65_536),
    transports: {
      type: 'array',
      maxItems: 16,
      items: { type: 'string', maxLength: 32 },
    },
  },
  ['clientDataJSON', 'attestationObject'],
);

const getAuthenticationSchema = credentialSchema<{
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
  userHandle: string;
}>(
  {
    clientDataJSON: base64url(4096),
    authenticatorData: base64url(4096),
    signature: base64url(8192),
    userHandle: base64url(88),
  },
  ['clientDataJSON', 'authenticatorData', 'signature', 'userHandle'],
);

/** How much the site wants something: for `residentKey` and `userVerification`. */
const requirement: ValidationSchema = {
  type: 'string',
  enum: ['required', 'preferred', 'discouraged'],
};

/** What `createPasskey()` in `client.ts` takes. */
const getRegisterOptionsSchema =
  routeSchema<PublicKeyCredentialCreationOptionsJSON>({
    type: 'object',
    properties: {
      rp: {
        type: 'object',
        properties: { id: { type: 'string' }, name: { type: 'string' } },
        required: ['name'],
      },
      user: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          displayName: { type: 'string' },
        },
        required: ['id', 'name', 'displayName'],
      },
      challenge: { type: 'string' },
      pubKeyCredParams: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['public-key'] },
            alg: { type: 'integer' },
          },
          required: ['type', 'alg'],
        },
      },
      timeout: { type: 'number' },
      excludeCredentials: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            type: { type: 'string', enum: ['public-key'] },
            transports: { type: 'array', items: { type: 'string' } },
          },
          required: ['id', 'type'],
        },
      },
      authenticatorSelection: {
        type: 'object',
        properties: {
          residentKey: requirement,
          requireResidentKey: { type: 'boolean' },
          userVerification: requirement,
        },
      },
      hints: { type: 'array', items: { type: 'string' } },
      attestation: { type: 'string' },
      extensions: {
        type: 'object',
        properties: { credProps: { type: 'boolean' } },
      },
    },
    required: ['rp', 'user', 'challenge', 'pubKeyCredParams'],
  });

const getPasskeyIdSchema = routeSchema<{ id: string }>({
  type: 'object',
  properties: { id: { type: 'string' } },
  required: ['id'],
});

/** What `getPasskey()` in `client.ts` takes. */
const getLoginOptionsSchema =
  routeSchema<PublicKeyCredentialRequestOptionsJSON>({
    type: 'object',
    properties: {
      challenge: { type: 'string' },
      rpId: { type: 'string' },
      timeout: { type: 'number' },
      userVerification: requirement,
    },
    required: ['challenge'],
  });

/**
 * Login with a passkey (WebAuthn): Face ID, a fingerprint, the PIN of the
 * device or a security key. Needs the package `@simplewebauthn/server`. Use it
 * next to another provider, since a user must be logged in to add a passkey.
 * `createPasskey()` and `getPasskey()` in `@devmoods/express-extras/client`
 * are the browser side.
 */
export function PasskeyAuthProvider<UserModel extends AnyUser>({
  rpName,
  rpId,
  origins,
  getAccountName,
  getPasskeys,
  getPasskey,
  savePasskey,
  onPasskeyUsed,
}: PasskeyAuthProviderOptions<UserModel>): AuthProvider<UserModel> {
  // Read when used, not when the provider is made: a client build can import
  // the server without a PUBLIC_URL.
  const getRpId = () => rpId ?? getPublicUrl().hostname;

  const getExpectedSite = () => ({
    expectedRPID: getRpId(),
    expectedOrigin: origins ?? [getPublicUrl().origin],
  });

  const findPasskey = async (id: string) => {
    try {
      return await getPasskey(id);
    } catch (error) {
      if (error instanceof DoesNotExistError) {
        return null;
      }
      throw error;
    }
  };

  /**
   * A challenge works once, and only for its purpose: `login`, or `add:` and
   * the id of the user who adds a passkey.
   */
  const challenges = ({ tokenStorage }: AuthProviderContext<UserModel>) => ({
    save: (challenge: string, purpose: string) =>
      tokenStorage.set(`passkey:${challenge}`, purpose, CHALLENGE_EXPIRES),

    /** Uses up the challenge in `clientDataJSON`, and returns it. */
    async use(clientDataJSON: string, purpose: string) {
      const challenge = readChallenge(clientDataJSON);
      const isValid = await tokenStorage.compareAndSwap(
        `passkey:${challenge}`,
        purpose,
        null,
      );
      if (!isValid) {
        throw new InvalidToken('Passkey challenge is used or too old');
      }
      return challenge;
    },
  });

  return {
    setupRoutes(router, context) {
      const { save, use } = challenges(context);
      // Set by `context.middleware()`, which answers 401 without a user
      const getCurrentUser = () =>
        // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
        useRequestContext<UserModel>(CURRENT_USER_CONTEXT_KEY)!;

      /** The options for `createPasskey()` in the browser. */
      router.post(
        '/passkey/register-options',
        { response: getRegisterOptionsSchema() },
        context.middleware(),
        async () => {
          const user = getCurrentUser();
          const accountName = getAccountName(user);
          const { generateRegistrationOptions } = await loadWebAuthn();

          const options = await generateRegistrationOptions({
            rpName,
            rpID: getRpId(),
            userID: new Uint8Array(getUserHandle(user.id)),
            userName: accountName,
            userDisplayName: accountName,
            timeout: CHALLENGE_EXPIRES * 1000,
            excludeCredentials: (await getPasskeys(user)).map((passkey) => ({
              id: passkey.id,
              transports: (passkey.transports ??
                []) as AuthenticatorTransport[],
            })),
            authenticatorSelection: {
              // Saved on the device, so a login does not need the email first
              residentKey: 'required',
              // It is the only factor, so having the device is not enough
              userVerification: 'required',
            },
          });
          await save(options.challenge, `add:${user.id}`);

          return options;
        },
      );

      router.post(
        '/passkey/register',
        {
          request: getRegistrationSchema(),
          response: getPasskeyIdSchema(),
          successStatus: 201,
        },
        context.middleware(),
        async (req) => {
          const user = getCurrentUser();
          const { verifyRegistrationResponse } = await loadWebAuthn();
          // Not in `check()`: a missing PUBLIC_URL is a 500, not a 401
          const expectedSite = getExpectedSite();
          const expectedChallenge = await use(
            req.body.response.clientDataJSON,
            `add:${user.id}`,
          );

          const { registrationInfo } = await check('adding a passkey', () =>
            verifyRegistrationResponse({
              response: req.body as RegistrationResponseJSON,
              expectedChallenge,
              ...expectedSite,
            }),
          );
          const { id, publicKey, counter } = registrationInfo!.credential;

          // Anybody can send the id of a passkey that is not theirs
          if (await findPasskey(id)) {
            throw Conflict('The passkey is added already');
          }
          await savePasskey(user, {
            id,
            publicKey: Buffer.from(publicKey).toString('base64url'),
            counter,
            transports: req.body.response.transports ?? [],
          });
          logger.info('passkey added', { uid: user.id });

          return [201, { id }];
        },
      );

      /** The options for `getPasskey()` in the browser. */
      router.post(
        '/passkey/login-options',
        { response: getLoginOptionsSchema() },
        async () => {
          const { generateAuthenticationOptions } = await loadWebAuthn();
          // No `allowCredentials`: the user picks one of the passkeys that the
          // device has for this domain.
          const options = await generateAuthenticationOptions({
            rpID: getRpId(),
            timeout: CHALLENGE_EXPIRES * 1000,
            userVerification: 'required',
          });
          await save(options.challenge, 'login');

          return options;
        },
      );

      router.post(
        '/passkey/login',
        {
          request: getAuthenticationSchema(),
          response: getTokenResponseSchema(),
          successStatus: 201,
        },
        async (req, res) => {
          const { verifyAuthenticationResponse } = await loadWebAuthn();
          const expectedSite = getExpectedSite();
          const expectedChallenge = await use(
            req.body.response.clientDataJSON,
            'login',
          );

          const passkey = await findPasskey(req.body.id);
          if (!passkey) {
            throw new InvalidToken('Passkey not found');
          }
          const counter = Number(passkey.counter);
          if (!Number.isSafeInteger(counter) || counter < 0) {
            throw new Error(
              `getPasskey() gave a counter that is not a number: ${passkey.counter}`,
            );
          }

          const { authenticationInfo } = await check('passkey login', () =>
            verifyAuthenticationResponse({
              response: req.body as AuthenticationResponseJSON,
              expectedChallenge,
              ...expectedSite,
              credential: {
                id: passkey.id,
                publicKey: new Uint8Array(
                  Buffer.from(passkey.publicKey, 'base64url'),
                ),
                counter,
              },
            }),
          );

          const userHandle = getUserHandle(passkey.userId);
          if (
            req.body.response.userHandle !== userHandle.toString('base64url')
          ) {
            throw new InvalidToken('Invalid passkey');
          }

          let user: UserModel;
          try {
            user = await context.getUserById(String(passkey.userId));
          } catch (error) {
            if (error instanceof DoesNotExistError) {
              throw new InvalidToken('User not found', { cause: error });
            }
            throw error;
          }
          if (!user) {
            throw new InvalidToken('User not found');
          }

          await onPasskeyUsed(passkey, authenticationInfo.newCounter);
          const accessToken = await context.login(req, res, user);
          logger.info('passkey login', { uid: user.id });

          return createTokenResponse(accessToken);
        },
      );
    },
  };
}
