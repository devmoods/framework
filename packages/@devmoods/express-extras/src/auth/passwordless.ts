import * as crypto from 'node:crypto';

import { startTimer } from '@devmoods/observability';
import { DoesNotExistError } from '@devmoods/postgres';

import { prefersHtml } from './contentNegotiation.js';
import { InvalidToken } from './errors.js';
import { getSafeNext } from './next.js';
import {
  getChallengeResponseSchema,
  getTokenResponseSchema,
} from './routeSchema.js';
import { createTokenResponse } from './token.js';
import { type AnyUser, type AuthProvider } from './types.js';

import { BadRequest } from '../errors.js';
import { getLogger } from '../logger.js';
import { jsonSchema } from '../validate.js';

const logger = getLogger('auth');

export interface PasswordlessAuthProviderOptions<UserModel = AnyUser> {
  getUserByEmail(email: string): Promise<UserModel | null>;
  /**
   * Send the email. `next` is the page to go to after the login: put it in the
   * link, encoded. It is always a path on this site, and `/` when the client
   * gave none.
   */
  onLoginRequest(
    user: UserModel,
    challengeId: string,
    temporaryToken: string,
    otp: string,
    next: string,
  ): Promise<void>;
  /**
   * Called when the token or OTP is checked, before the session is made. The
   * user got it by email, so the address is theirs. But somebody else may have
   * made the account with it, to get in later. If the address was not proved
   * before, remove the password, then call `auth.endSessions(user.id)`, then
   * mark the email as verified. If it throws, the user is not logged in.
   */
  onEmailProved?(user: UserModel): Promise<void>;
}

export function PasswordlessAuthProvider<UserModel extends AnyUser>(
  options: PasswordlessAuthProviderOptions<UserModel>,
): AuthProvider<UserModel> {
  const getUserOrNull = async (email: string) => {
    try {
      return await options.getUserByEmail(email);
    } catch (error) {
      /* v8 ignore next -- @preserve */
      if (error instanceof DoesNotExistError) {
        return null;
      }
      /* v8 ignore next -- @preserve */
      throw error;
    }
  };

  return {
    setupRoutes(router, context) {
      router.post(
        '/passwordless/login',
        {
          request: jsonSchema<{
            type: 'otp' | 'token';
            challengeId?: string | null;
            otp?: string | null;
            token?: string | null;
            next?: string;
          }>({
            type: 'object',
            properties: {
              type: { type: 'string', enum: ['otp', 'token'] },
              challengeId: { type: 'string' },
              otp: { type: 'string' },
              token: { type: 'string' },
              next: { type: 'string' },
            },
            required: ['type'],
          }),
          // A browser that sends a form gets a redirect
          response: getTokenResponseSchema(),
          successStatus: 201,
        },
        async (req, res) => {
          const {
            challengeId,
            token: temporaryToken,
            otp,
            type: tokenType,
          } = req.body;

          if (tokenType === 'otp' && (!challengeId || !otp)) {
            throw BadRequest('OTP logins require challengeId and otp');
          }

          if (tokenType === 'token' && !temporaryToken) {
            throw BadRequest('Token logins require token');
          }

          const uid =
            tokenType === 'otp'
              ? await context.verifyOtp(
                  String(challengeId),
                  String(otp),
                  null,
                  false,
                )
              : await context.verifyTemporaryToken(
                  String(temporaryToken),
                  null,
                  { purpose: 'passwordless-login', consume: false },
                );
          if (uid === 'anonymous') {
            throw new InvalidToken('Anonymous token');
          }
          let user: UserModel;
          try {
            user = await context.getUserById(uid);
          } catch (error) {
            if (error instanceof DoesNotExistError) {
              throw new InvalidToken('User not found', { cause: error });
            }
            throw error;
          }
          if (!user) {
            throw new InvalidToken('User not found');
          }
          if (tokenType === 'otp') {
            await context.verifyOtp(String(challengeId), String(otp), user);
          } else {
            await context.verifyTemporaryToken(String(temporaryToken), user, {
              purpose: 'passwordless-login',
            });
          }

          if (options.onEmailProved) {
            await options.onEmailProved(user);
            // The hook may have changed the user
            user = await context.getUserById(uid);
          }

          const accessToken = await context.login(req, res, user);
          logger.info('passwordless login', { tokenType, uid: user.id });

          if (prefersHtml(req)) {
            // `never`: the redirect is the answer, so there is no body to return
            return res.redirect(getSafeNext(req.body.next)) as never;
          }

          return createTokenResponse(accessToken);
        },
      );

      /**
       * Request a one-time password for login.
       */
      router.post(
        '/passwordless/request-token',
        {
          request: jsonSchema<{
            email: string;
            next?: string;
          }>({
            type: 'object',
            properties: {
              email: { type: 'string' },
              next: { type: 'string' },
            },
            required: ['email'],
          }),
          response: getChallengeResponseSchema(),
          successStatus: 202,
        },
        async (req) => {
          const { email, next } = req.body;
          const timer = startTimer();

          try {
            const user = await getUserOrNull(email);

            if (!user) {
              logger.warn('passwordless: user not found', { email });
              return [202, { challengeId: crypto.randomUUID() }];
            }

            const token = await context.createTemporaryToken(user, {
              purpose: 'passwordless-login',
            });
            const { challengeId, otp } = await context.createOtp(user);
            await options.onLoginRequest(
              user,
              challengeId,
              token,
              otp,
              getSafeNext(next),
            );
            logger.info('passwordless login requested', { email });
            return [202, { challengeId }];
          } finally {
            // Unknown emails would answer faster than known ones
            await context.jitter(timer.getDuration());
          }
        },
      );
    },
  };
}
