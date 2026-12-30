import crypto from "node:crypto";
import { TELEMETRY_POW_MAX_DIFFICULTY } from "@tesroid/shared";

export interface GeneratedTelemetryIdentity {
  readonly instanceId: string;
  readonly publicKeyB64: string;
  readonly privateKeyPem: string;
}

function toBase64Url(buf: Buffer): string {
  return buf.toString("base64url");
}

function hasLeadingZeroBits(digest: Buffer, bits: number): boolean {
  if (bits <= 0) return true;
  const fullBytes = Math.floor(bits / 8);
  const remBits = bits % 8;
  if (fullBytes > digest.length) return false;
  for (let i = 0; i < fullBytes; i++) {
    if (digest[i] !== 0) return false;
  }
  if (remBits > 0) {
    const mask = 0xff << (8 - remBits);
    if (((digest[fullBytes] ?? 0) & mask) !== 0) return false;
  }
  return true;
}

/**
 * Generates an Ed25519 keypair using Node.js built-in crypto (zero external deps).
 * Extracts the raw 32-byte public key from SubjectPublicKeyInfo (SPKI DER trailing 32 bytes)
 * and derives instanceId = sha256(rawPublicKey).slice(0, 32).
 */
export function generateEd25519Identity(): GeneratedTelemetryIdentity {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPublicKey = spkiDer.subarray(spkiDer.length - 32);
  const publicKeyB64 = toBase64Url(rawPublicKey);
  const instanceId = crypto.createHash("sha256").update(rawPublicKey).digest("hex").slice(0, 32);
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  return {
    instanceId,
    publicKeyB64,
    privateKeyPem,
  };
}

export function signTelemetryRequest(
  privateKeyPem: string,
  timestampSec: number,
  rawBody: string,
): string {
  const message = Buffer.from(`${timestampSec}.${rawBody}`, "utf8");
  const sig = crypto.sign(null, message, privateKeyPem);
  return toBase64Url(sig);
}

export function verifyTelemetrySignature(
  publicKeyB64Url: string,
  timestampSec: number,
  rawBody: string,
  signatureB64Url: string,
): boolean {
  try {
    const rawPub = Buffer.from(publicKeyB64Url, "base64url");
    const sig = Buffer.from(signatureB64Url, "base64url");
    if (rawPub.length !== 32 || sig.length !== 64) {
      return false;
    }
    // Ed25519 SPKI prefix (RFC 8410): 30 2a 30 05 06 03 2b 65 70 03 21 00
    const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
    const pubKey = crypto.createPublicKey({
      key: Buffer.concat([spkiPrefix, rawPub]),
      format: "der",
      type: "spki",
    });
    const message = Buffer.from(`${timestampSec}.${rawBody}`, "utf8");
    return crypto.verify(null, message, pubKey, sig);
  } catch {
    return false;
  }
}

export interface SolvePowOptions {
  readonly maxIterations?: number;
  readonly chunkSize?: number;
  readonly maxDurationMs?: number;
}

const DEFAULT_POW_MAX_ITERATIONS = 5_000_000;
const DEFAULT_POW_CHUNK_SIZE = 2_000;
const DEFAULT_POW_MAX_DURATION_MS = 10_000;

export async function solvePowChallenge(
  challenge: string,
  difficulty: number,
  options?: SolvePowOptions,
): Promise<string | null> {
  if (
    !Number.isInteger(difficulty) ||
    difficulty < 0 ||
    difficulty > TELEMETRY_POW_MAX_DIFFICULTY
  ) {
    return null;
  }
  const maxIterations = Math.max(1, options?.maxIterations ?? DEFAULT_POW_MAX_ITERATIONS);
  const chunkSize = Math.max(1, options?.chunkSize ?? DEFAULT_POW_CHUNK_SIZE);
  const maxDurationMs = Math.max(1, options?.maxDurationMs ?? DEFAULT_POW_MAX_DURATION_MS);
  const startedAt = performance.now();

  for (let i = 0; i < maxIterations; i++) {
    if (i > 0 && i % chunkSize === 0) {
      if (performance.now() - startedAt >= maxDurationMs) {
        return null;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    const nonce = i.toString(36);
    const digest = crypto.createHash("sha256").update(`${challenge}:${nonce}`).digest();
    if (hasLeadingZeroBits(digest, difficulty)) {
      return nonce;
    }
  }
  return null;
}
