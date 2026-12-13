/**
 * WebAuthn for the OAuth login of `exocortex mcp --http` (req 4153eb29):
 * registration and assertion of a passkey with ES256 (P-256, SHA-256), user
 * verification required. Built on `node:crypto` with a minimal CBOR reader
 * (definite lengths only), so the CLI bundle gains no dependency.
 *
 * Attestation statements are not verified: the server asks for
 * `attestation: "none"`; the trust in a new passkey comes from the one-time
 * enrolment link the owner created with the CLI.
 */
import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "crypto";
import { base64url, constantTimeEqual, fromBase64url, sha256 } from "./crypto.js";

/** COSE algorithm id of ES256. */
export const COSE_ALG_ES256 = -7;
/** Authenticator-data flag bits. */
export const FLAG_USER_PRESENT = 0x01;
export const FLAG_USER_VERIFIED = 0x04;
export const FLAG_ATTESTED_CREDENTIAL = 0x40;

/** Decoded CBOR value. Maps keep their keys as decoded (numbers or strings). */
export type CborValue = number | bigint | string | Buffer | boolean | null | CborValue[] | Map<CborValue, CborValue>;

const MAX_CBOR_DEPTH = 16;

/** Read one CBOR item at `offset`; throws on malformed or unsupported input. */
export function decodeCbor(data: Buffer, offset = 0, depth = 0): { value: CborValue; offset: number } {
  if (depth > MAX_CBOR_DEPTH) throw new Error("CBOR nesting too deep");
  if (offset >= data.length) throw new Error("CBOR truncated");
  const initial = data[offset];
  const major = initial >> 5;
  const info = initial & 0x1f;
  let position = offset + 1;
  let length: number;
  if (info < 24) {
    length = info;
  } else if (info === 24) {
    length = data.readUInt8(position);
    position += 1;
  } else if (info === 25) {
    length = data.readUInt16BE(position);
    position += 2;
  } else if (info === 26) {
    length = data.readUInt32BE(position);
    position += 4;
  } else if (info === 27) {
    const big = data.readBigUInt64BE(position);
    position += 8;
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("CBOR integer too large");
    length = Number(big);
  } else {
    throw new Error("CBOR indefinite length is not supported");
  }
  switch (major) {
    case 0:
      return { value: length, offset: position };
    case 1:
      return { value: -1 - length, offset: position };
    case 2:
    case 3: {
      if (position + length > data.length) throw new Error("CBOR truncated");
      const bytes = data.subarray(position, position + length);
      return { value: major === 2 ? Buffer.from(bytes) : bytes.toString("utf8"), offset: position + length };
    }
    case 4: {
      const items: CborValue[] = [];
      for (let i = 0; i < length; i++) {
        const item = decodeCbor(data, position, depth + 1);
        items.push(item.value);
        position = item.offset;
      }
      return { value: items, offset: position };
    }
    case 5: {
      const map = new Map<CborValue, CborValue>();
      for (let i = 0; i < length; i++) {
        const key = decodeCbor(data, position, depth + 1);
        const value = decodeCbor(data, key.offset, depth + 1);
        map.set(key.value, value.value);
        position = value.offset;
      }
      return { value: map, offset: position };
    }
    case 7:
      if (info === 20) return { value: false, offset: position };
      if (info === 21) return { value: true, offset: position };
      if (info === 22) return { value: null, offset: position };
      throw new Error("CBOR simple value is not supported");
    default:
      throw new Error("CBOR tags are not supported");
  }
}

export interface AuthenticatorData {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  credentialId?: Buffer;
  credentialPublicKey?: Map<CborValue, CborValue>;
}

/** Parse authenticator data (WebAuthn §6.1). */
export function parseAuthenticatorData(data: Buffer): AuthenticatorData {
  if (data.length < 37) throw new Error("authenticator data too short");
  const parsed: AuthenticatorData = {
    rpIdHash: data.subarray(0, 32),
    flags: data[32],
    signCount: data.readUInt32BE(33),
  };
  if ((parsed.flags & FLAG_ATTESTED_CREDENTIAL) !== 0) {
    if (data.length < 55) throw new Error("attested credential data too short");
    const idLength = data.readUInt16BE(53);
    if (55 + idLength > data.length) throw new Error("credential id truncated");
    parsed.credentialId = data.subarray(55, 55 + idLength);
    const key = decodeCbor(data, 55 + idLength);
    if (!(key.value instanceof Map)) throw new Error("credential public key is not a COSE map");
    parsed.credentialPublicKey = key.value;
  }
  return parsed;
}

/** The JWK of an ES256 COSE key; throws for any other key type. */
export function coseToJwk(cose: Map<CborValue, CborValue>): JsonWebKey {
  const x = cose.get(-2);
  const y = cose.get(-3);
  if (cose.get(1) !== 2 || cose.get(3) !== COSE_ALG_ES256 || cose.get(-1) !== 1) {
    throw new Error("only ES256 (EC2, P-256) passkeys are accepted");
  }
  if (!Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
    throw new Error("malformed EC2 public key");
  }
  return { kty: "EC", crv: "P-256", x: base64url(x), y: base64url(y) };
}

export interface ClientDataCheck {
  type: "webauthn.create" | "webauthn.get";
  challenge: string;
  origin: string;
}

/** Check client data JSON: type, challenge and origin, and no cross-origin use. */
function checkClientData(clientDataJSON: Buffer, expected: ClientDataCheck): void {
  let clientData: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  try {
    clientData = JSON.parse(clientDataJSON.toString("utf8"));
  } catch {
    throw new Error("client data is not JSON");
  }
  if (clientData.type !== expected.type) throw new Error("wrong client data type");
  if (typeof clientData.challenge !== "string" || !constantTimeEqual(clientData.challenge, expected.challenge)) {
    throw new Error("challenge mismatch");
  }
  if (clientData.origin !== expected.origin) throw new Error("origin mismatch");
  if (clientData.crossOrigin === true) throw new Error("cross-origin use refused");
}

/** Check the RP id hash and that the user was present and verified. */
function checkAuthenticatorData(authData: AuthenticatorData, rpId: string): void {
  const expected = sha256(rpId);
  if (authData.rpIdHash.length !== expected.length || !constantTimeEqual(authData.rpIdHash.toString("hex"), expected.toString("hex"))) {
    throw new Error("relying party mismatch");
  }
  if ((authData.flags & FLAG_USER_PRESENT) === 0) throw new Error("user not present");
  if ((authData.flags & FLAG_USER_VERIFIED) === 0) throw new Error("user verification required");
}

export interface RegisteredPasskey {
  id: string;
  jwk: JsonWebKey;
  signCount: number;
}

/** Verify a registration (navigator.credentials.create) response. */
export function verifyRegistration(
  response: { clientDataJSON: string; attestationObject: string },
  expected: { challenge: string; origin: string; rpId: string },
): RegisteredPasskey {
  const clientDataJSON = fromBase64url(response.clientDataJSON);
  const attestation = fromBase64url(response.attestationObject);
  if (clientDataJSON === null || attestation === null) throw new Error("malformed registration response");
  checkClientData(clientDataJSON, { type: "webauthn.create", challenge: expected.challenge, origin: expected.origin });
  const decoded = decodeCbor(attestation).value;
  if (!(decoded instanceof Map)) throw new Error("attestation object is not a map");
  const authBytes = decoded.get("authData");
  if (!Buffer.isBuffer(authBytes)) throw new Error("attestation object has no authData");
  const authData = parseAuthenticatorData(authBytes);
  checkAuthenticatorData(authData, expected.rpId);
  if (authData.credentialId === undefined || authData.credentialPublicKey === undefined) {
    throw new Error("no attested credential");
  }
  return {
    id: base64url(authData.credentialId),
    jwk: coseToJwk(authData.credentialPublicKey),
    signCount: authData.signCount,
  };
}

/** Verify an assertion (navigator.credentials.get) by a known passkey; returns the new signature counter. */
export function verifyAssertion(
  response: { clientDataJSON: string; authenticatorData: string; signature: string },
  passkey: RegisteredPasskey,
  expected: { challenge: string; origin: string; rpId: string },
): number {
  const clientDataJSON = fromBase64url(response.clientDataJSON);
  const authBytes = fromBase64url(response.authenticatorData);
  const signature = fromBase64url(response.signature);
  if (clientDataJSON === null || authBytes === null || signature === null) throw new Error("malformed assertion");
  checkClientData(clientDataJSON, { type: "webauthn.get", challenge: expected.challenge, origin: expected.origin });
  const authData = parseAuthenticatorData(authBytes);
  checkAuthenticatorData(authData, expected.rpId);
  let key: KeyObject;
  try {
    key = createPublicKey({ key: passkey.jwk, format: "jwk" });
  } catch {
    throw new Error("stored passkey key is unusable");
  }
  const signed = Buffer.concat([authBytes, sha256(clientDataJSON)]);
  if (!verify("sha256", signed, { key, dsaEncoding: "der" }, signature)) throw new Error("signature invalid");
  // A counter that does not grow means a cloned authenticator; zero on both sides means none is kept.
  if ((authData.signCount !== 0 || passkey.signCount !== 0) && authData.signCount <= passkey.signCount) {
    throw new Error("signature counter did not increase");
  }
  return authData.signCount;
}
