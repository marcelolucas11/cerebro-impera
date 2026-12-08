/*
 * Passkeys in the browser (D92): turns the server's options (JSON, base64url) into what
 * navigator.credentials takes, and the browser's answer back into JSON for the server.
 */

const toBytes = (text: string): ArrayBuffer => {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
};

const toText = (buffer: ArrayBuffer): string => {
  let binary = '';
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

interface Descriptor {
  id: string;
  type: 'public-key';
  transports?: string[];
}

export interface RequestOptionsJson {
  challenge: string;
  rpId?: string;
  timeout?: number;
  userVerification?: UserVerificationRequirement;
  allowCredentials?: Descriptor[];
}

export interface CreationOptionsJson {
  challenge: string;
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: 'public-key'; alg: number }[];
  timeout?: number;
  excludeCredentials?: Descriptor[];
  authenticatorSelection?: AuthenticatorSelectionCriteria;
  attestation?: AttestationConveyancePreference;
}

const descriptor = (item: Descriptor): PublicKeyCredentialDescriptor => ({
  id: toBytes(item.id),
  type: 'public-key',
  ...(item.transports ? { transports: item.transports as AuthenticatorTransport[] } : {}),
});

/** Whether this browser can use passkeys at all. */
export const passkeysSupported = (): boolean => typeof window.PublicKeyCredential === 'function';

/** Asks the browser for a passkey to answer a sign-in; null if the person backs out. */
export async function answerWithPasskey(options: RequestOptionsJson) {
  const credential = (await navigator.credentials.get({
    publicKey: {
      challenge: toBytes(options.challenge),
      ...(options.rpId ? { rpId: options.rpId } : {}),
      ...(options.timeout ? { timeout: options.timeout } : {}),
      ...(options.userVerification ? { userVerification: options.userVerification } : {}),
      allowCredentials: (options.allowCredentials ?? []).map(descriptor),
    },
  })) as PublicKeyCredential | null;
  if (credential === null) return null;
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: toText(credential.rawId),
    type: 'public-key' as const,
    response: {
      clientDataJSON: toText(response.clientDataJSON),
      authenticatorData: toText(response.authenticatorData),
      signature: toText(response.signature),
      ...(response.userHandle ? { userHandle: toText(response.userHandle) } : {}),
    },
    clientExtensionResults: {},
    ...(credential.authenticatorAttachment === 'platform' ||
    credential.authenticatorAttachment === 'cross-platform'
      ? { authenticatorAttachment: credential.authenticatorAttachment }
      : {}),
  };
}

/** Asks the browser to make a new passkey; null if the person backs out. */
export async function makePasskey(options: CreationOptionsJson) {
  const credential = (await navigator.credentials.create({
    publicKey: {
      challenge: toBytes(options.challenge),
      rp: options.rp,
      user: {
        id: toBytes(options.user.id),
        name: options.user.name,
        displayName: options.user.displayName,
      },
      pubKeyCredParams: options.pubKeyCredParams,
      ...(options.timeout ? { timeout: options.timeout } : {}),
      excludeCredentials: (options.excludeCredentials ?? []).map(descriptor),
      ...(options.authenticatorSelection
        ? { authenticatorSelection: options.authenticatorSelection }
        : {}),
      attestation: options.attestation ?? 'none',
    },
  })) as PublicKeyCredential | null;
  if (credential === null) return null;
  const response = credential.response as AuthenticatorAttestationResponse;
  return {
    id: credential.id,
    rawId: toText(credential.rawId),
    type: 'public-key' as const,
    response: {
      clientDataJSON: toText(response.clientDataJSON),
      attestationObject: toText(response.attestationObject),
      transports: response.getTransports(),
    },
    clientExtensionResults: {},
    ...(credential.authenticatorAttachment === 'platform' ||
    credential.authenticatorAttachment === 'cross-platform'
      ? { authenticatorAttachment: credential.authenticatorAttachment }
      : {}),
  };
}

export type PasskeyAnswer = NonNullable<Awaited<ReturnType<typeof answerWithPasskey>>>;
export type NewPasskey = NonNullable<Awaited<ReturnType<typeof makePasskey>>>;
