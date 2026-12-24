import {
  createHash,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from 'node:crypto';

const sha256 = (data: string | Buffer) =>
  createHash('sha256').update(data).digest();

/** A CBOR byte string, of 24 to 255 bytes. */
const cborBytes = (data: Buffer) =>
  Buffer.concat([Buffer.from([0x58, data.length]), data]);

/** A CBOR text, of up to 23 bytes. */
const cborText = (text: string) =>
  Buffer.concat([Buffer.from([0x60 + text.length]), Buffer.from(text)]);

/** An ES256 public key as a COSE key, the format of WebAuthn. */
function toCoseKey(publicKey: KeyObject) {
  const { x, y } = publicKey.export({ format: 'jwk' });
  return Buffer.concat([
    // A map of 5: kty (1) EC2 (2), alg (3) ES256 (-7), crv (-1) P-256 (1)
    Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01]),
    // x (-2) and y (-3)
    Buffer.from([0x21]),
    cborBytes(Buffer.from(x!, 'base64url')),
    Buffer.from([0x22]),
    cborBytes(Buffer.from(y!, 'base64url')),
  ]);
}

interface TestCredential {
  id: Buffer;
  rpId: string;
  userHandle: string;
  privateKey: KeyObject;
}

export interface TestPasskeysOptions {
  /** The origin of the page, like `PUBLIC_URL`. */
  origin: string;
  /**
   * How many times the passkeys say they were used: a number that goes up,
   * like on a security key, or `0`, like most phones and password managers.
   */
  counter?: number;
  /** Whether the user gave a PIN or a fingerprint. Default `true`. */
  userVerified?: boolean;
}

/**
 * A device with passkeys, for tests of `PasskeyAuthProvider`. `create()` and
 * `get()` answer like `createPasskey()` and `getPasskey()` in a browser where
 * the user says yes. Change `options` to test what the server says no to.
 *
 * ```ts
 * const passkeys = createTestPasskeys({ origin: config.PUBLIC_URL });
 * const { jsonData } = await client.post('/auth/passkey/register-options');
 * await client.post('/auth/passkey/register', {
 *   body: JSON.stringify(passkeys.create(jsonData)),
 * });
 * ```
 */
export function createTestPasskeys(options: TestPasskeysOptions) {
  const credentials: TestCredential[] = [];

  const createClientData = (type: string, challenge: string) =>
    Buffer.from(
      JSON.stringify({
        type,
        challenge,
        origin: new URL(options.origin).origin,
        crossOrigin: false,
      }),
    );

  /** The part the device signs: the domain, the flags and the counter. */
  const createAuthenticatorData = (rpId: string, credentialData?: Buffer) => {
    const flags =
      // User present
      0x01 |
      ((options.userVerified ?? true) ? 0x04 : 0) |
      (credentialData ? 0x40 : 0);
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(options.counter ?? 0);

    return Buffer.concat([
      sha256(rpId),
      Buffer.from([flags]),
      counter,
      credentialData ?? Buffer.alloc(0),
    ]);
  };

  return {
    /** The device. Change it between calls, like `options.counter += 1`. */
    options,

    /** Adds a passkey. The body for `POST /passkey/register`. */
    create(creation: {
      challenge: string;
      rp: { id: string };
      user: { id: string };
    }) {
      const { publicKey, privateKey } = generateKeyPairSync('ec', {
        namedCurve: 'P-256',
      });
      const id = randomBytes(16);
      const rpId = creation.rp.id;
      credentials.push({ id, rpId, userHandle: creation.user.id, privateKey });

      const idLength = Buffer.alloc(2);
      idLength.writeUInt16BE(id.length);
      const authenticatorData = createAuthenticatorData(
        rpId,
        Buffer.concat([
          // The model of the device: not told
          Buffer.alloc(16),
          idLength,
          id,
          toCoseKey(publicKey),
        ]),
      );
      const attestationObject = Buffer.concat([
        // A map of 3
        Buffer.from([0xa3]),
        cborText('fmt'),
        cborText('none'),
        cborText('attStmt'),
        Buffer.from([0xa0]),
        cborText('authData'),
        cborBytes(authenticatorData),
      ]);

      return {
        id: id.toString('base64url'),
        rawId: id.toString('base64url'),
        type: 'public-key' as const,
        response: {
          clientDataJSON: createClientData(
            'webauthn.create',
            creation.challenge,
          ).toString('base64url'),
          attestationObject: attestationObject.toString('base64url'),
          transports: ['internal'],
        },
        clientExtensionResults: {},
      };
    },

    /** Uses the newest passkey. The body for `POST /passkey/login`. */
    get({ challenge, rpId }: { challenge: string; rpId: string }) {
      const credential = credentials
        .filter((item) => item.rpId === rpId)
        .at(-1);
      if (!credential) {
        throw new Error(`No passkey for ${rpId}. Call create() first`);
      }

      const clientData = createClientData('webauthn.get', challenge);
      const authenticatorData = createAuthenticatorData(rpId);
      const signature = sign(
        'sha256',
        Buffer.concat([authenticatorData, sha256(clientData)]),
        credential.privateKey,
      );

      return {
        id: credential.id.toString('base64url'),
        rawId: credential.id.toString('base64url'),
        type: 'public-key' as const,
        response: {
          clientDataJSON: clientData.toString('base64url'),
          authenticatorData: authenticatorData.toString('base64url'),
          signature: signature.toString('base64url'),
          userHandle: credential.userHandle,
        },
        clientExtensionResults: {},
      };
    },
  };
}
