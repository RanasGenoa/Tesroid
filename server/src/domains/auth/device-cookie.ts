import { createHmac, timingSafeEqual } from "node:crypto";

export type DeviceCookieScope = "device" | "admin";

const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function computeSignature(secret: string, scope: DeviceCookieScope, id: string): string {
  return createHmac("sha256", secret).update(`${scope}:${id}`).digest("base64url");
}

// Spec: docs/specs/01-auth-security.md#2.5
export function signDeviceCookie(secret: string, scope: DeviceCookieScope, id: string): string {
  return `${id}.${computeSignature(secret, scope, id)}`;
}

// Spec: docs/specs/01-auth-security.md#2.5
export function verifyDeviceCookie(
  secret: string,
  scope: DeviceCookieScope,
  rawValue: string | null | undefined,
): string | null {
  if (typeof rawValue !== "string") {
    return null;
  }
  const dotIndex = rawValue.indexOf(".");
  if (dotIndex <= 0 || rawValue.indexOf(".", dotIndex + 1) !== -1) {
    return null;
  }
  const id = rawValue.slice(0, dotIndex);
  const sig = rawValue.slice(dotIndex + 1);
  if (!DEVICE_ID_PATTERN.test(id) || !SIGNATURE_PATTERN.test(sig)) {
    return null;
  }
  const expected = Buffer.from(computeSignature(secret, scope, id), "utf8");
  const actual = Buffer.from(sig, "utf8");
  if (expected.byteLength !== actual.byteLength) {
    return null;
  }
  return timingSafeEqual(expected, actual) ? id : null;
}

export function parseCookieHeader(header: string | undefined): Readonly<Record<string, string>> {
  const cookies: Record<string, string> = Object.create(null) as Record<string, string>;
  if (typeof header !== "string" || header.trim().length === 0) {
    return cookies;
  }
  for (const part of header.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    const rawValue = part.slice(eqIndex + 1).trim();
    if (name.length === 0 || name in cookies) {
      continue;
    }
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }
  return cookies;
}

export interface SignedCookieOptions {
  readonly path: string;
  readonly maxAgeSec: number;
  readonly secure?: boolean;
}

// Spec: docs/specs/01-auth-security.md#2.5 (HttpOnly; Secure; SameSite=Strict)
export function buildSignedCookieHeader(
  name: string,
  value: string,
  options: SignedCookieOptions,
): string {
  const attributes = [
    `${name}=${encodeURIComponent(value)}`,
    `Path=${options.path}`,
    `Max-Age=${options.maxAgeSec}`,
    "HttpOnly",
    "SameSite=Strict",
  ];
  if (options.secure !== false) {
    attributes.push("Secure");
  }
  return attributes.join("; ");
}

export function buildExpiredCookieHeader(name: string, path: string, secure = true): string {
  const attributes = [`${name}=`, `Path=${path}`, "Max-Age=0", "HttpOnly", "SameSite=Strict"];
  if (secure) {
    attributes.push("Secure");
  }
  return attributes.join("; ");
}
