import * as crypto from 'node:crypto';

import { config } from '@devmoods/config';
import { startTimer } from '@devmoods/observability';

import { InvalidToken } from './errors.js';
import {
  getChallengeResponseSchema,
  getTokenResponseSchema,
} from './routeSchema.js';
import { createTokenResponse } from './token.js';
import { type AnyUser, type AuthProvider } from './types.js';

import { CURRENT_USER_CONTEXT_KEY, useRequestContext } from '../context.js';
import { BadRequest } from '../errors.js';
import { getLogger } from '../logger.js';
import { jsonSchema } from '../validate.js';

const logger = getLogger('auth');

export interface EmailChangeRequest {
  /** As the user wrote it. Not proved yet, so do not save it. */
  newEmail: string;
  /** Send it to the address the user has now, and only there. */
  currentEmailOtp: string;
  /** Send it to `newEmail`, and only there. */
  newEmailOtp: string;
}

export interface ChangeEmailAuthProviderOptions<UserModel = AnyUser> {
  /**
   * Send the two codes. When `newEmail` has another account, still send
   * `currentEmailOtp`, and tell `newEmail` that it has an account instead of
   * sending `newEmailOtp`. Do not throw for it: the answer would tell the user
   * that the account is there.
   */
  onEmailChangeRequest(
    user: UserModel,
    request: EmailChangeRequest,
  ): Promise<void>;
  /**
   * Save the new address. Both codes are checked. After it, all sessions,
   * temporary tokens and OTP challenges of the user are ended (also when it
   * throws, since it may have saved the address first).
   */
  onEmailChanged(user: UserModel, newEmail: string): Promise<void>;
}

/** What is stored between the two requests */
interface PendingChange {
  newEmail: string;
  currentChallengeId: string;
  newChallengeId: string;
}

const getStorageKey = (challengeId: string) => `change-email:${challengeId}`;

/**
 * Lets a logged-in user change email. It takes a code from both the current
 * and the new address, so a stolen session can not take over the account.
 */
export function ChangeEmailAuthProvider<UserModel extends AnyUser>(
  options: ChangeEmailAuthProviderOptions<UserModel>,
): AuthProvider<UserModel> {
  /** Only for routes behind `context.middleware()` */
  const getCurrentUser = () =>
    // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
    useRequestContext<UserModel>(CURRENT_USER_CONTEXT_KEY)!;

  return {
    setupRoutes(router, context) {
      router.post(
        '/change-email-request',
        {
          request: jsonSchema<{ email: string }>({
            type: 'object',
            properties: {
              email: { type: 'string', minLength: 4, maxLength: 320 },
            },
            required: ['email'],
          }),
          response: getChallengeResponseSchema(),
          successStatus: 202,
        },
        context.middleware(),
        async (req) => {
          const { email: newEmail } = req.body;
          const user = getCurrentUser();
          const timer = startTimer();

          try {
            const current = await context.createOtp(user);
            const next = await context.createOtp(user);

            // The ids of the two challenges stay on the server. With one of
            // them, the code would also work for `/passwordless/login`.
            const pending: PendingChange = {
              newEmail,
              currentChallengeId: current.challengeId,
              newChallengeId: next.challengeId,
            };
            const challengeId = crypto.randomUUID();
            await context.tokenStorage.set(
              getStorageKey(challengeId),
              JSON.stringify(pending),
              config.AUTH_OTP_EXPIRES,
            );

            await options.onEmailChangeRequest(user, {
              newEmail,
              currentEmailOtp: current.otp,
              newEmailOtp: next.otp,
            });
            logger.info('email change requested', { uid: user.id });

            return [202, { challengeId }];
          } finally {
            // The hook may be faster or slower for an address with an account
            await context.jitter(timer.getDuration());
          }
        },
      );

      router.post(
        '/change-email',
        {
          request: jsonSchema<{
            challengeId: string;
            currentEmailOtp: string;
            newEmailOtp: string;
          }>({
            type: 'object',
            properties: {
              challengeId: { type: 'string', maxLength: 64 },
              currentEmailOtp: { type: 'string', maxLength: 64 },
              newEmailOtp: { type: 'string', maxLength: 64 },
            },
            required: ['challengeId', 'currentEmailOtp', 'newEmailOtp'],
          }),
          response: getTokenResponseSchema(),
          successStatus: 201,
        },
        context.middleware(),
        async (req, res) => {
          const { challengeId, currentEmailOtp, newEmailOtp } = req.body;
          const user = getCurrentUser();
          const key = getStorageKey(challengeId);

          const verify = async () => {
            const stored = await context.tokenStorage.get(key);
            if (!stored) {
              throw new InvalidToken('Invalid OTP');
            }
            const pending: PendingChange = JSON.parse(stored);

            // Check both before one is used up, so a typo in one of them does
            // not cost the user the other.
            for (const consume of [false, true]) {
              await context.verifyOtp(
                pending.currentChallengeId,
                currentEmailOtp,
                user,
                consume,
              );
              await context.verifyOtp(
                pending.newChallengeId,
                newEmailOtp,
                user,
                consume,
              );
            }

            return pending.newEmail;
          };

          let newEmail: string;
          try {
            newEmail = await verify();
          } catch (error) {
            if (error instanceof InvalidToken) {
              // Not a 401: the session is fine
              throw BadRequest('Invalid or expired code', { cause: error });
            }
            throw error;
          }

          await context.tokenStorage.invalidate(key);

          try {
            await options.onEmailChanged(user, newEmail);
          } finally {
            // Also when the hook throws: it may have saved the address before
            // it failed. Links and codes in the old inbox must not work.
            await Promise.all([
              context.endSessions(user.id),
              context.endTemporaryTokens(user.id),
            ]);
          }
          logger.info('user changed email', { uid: user.id });

          // This session ended too. The user has just proved both addresses,
          // so start a new one.
          const changedUser = await context.getUserById(String(user.id));

          return createTokenResponse(
            await context.login(req, res, changedUser),
          );
        },
      );
    },
  };
}
