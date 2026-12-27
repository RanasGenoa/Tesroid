import type { Clock } from "../../infra/index.js";

export const AUTH_RATE_LIMIT_DEFAULTS = {
  maxAttempts: 20,
  windowMs: 60_000,
  maxTrackedKeys: 4_096,
} as const;

export type AuthRateLimitDecision =
  | { readonly allowed: true; readonly remaining: number }
  | { readonly allowed: false; readonly retryAfterSec: number };

export interface AuthRateLimiterPort {
  consume(key: string): AuthRateLimitDecision;
}

export interface AuthRateLimiterOptions {
  readonly clock: Clock;
  readonly maxAttempts?: number;
  readonly windowMs?: number;
  readonly maxTrackedKeys?: number;
}

// Spec: docs/specs/01-auth-security.md#2.2 (AuthRateLimiter — LockoutManager と独立した一時抑制)
export class AuthRateLimiter implements AuthRateLimiterPort {
  private readonly clock: Clock;
  private readonly maxAttempts: number;
  private readonly windowMs: number;
  private readonly maxTrackedKeys: number;
  private readonly buckets = new Map<string, number[]>();

  constructor(options: AuthRateLimiterOptions) {
    this.clock = options.clock;
    this.maxAttempts = options.maxAttempts ?? AUTH_RATE_LIMIT_DEFAULTS.maxAttempts;
    this.windowMs = options.windowMs ?? AUTH_RATE_LIMIT_DEFAULTS.windowMs;
    this.maxTrackedKeys = options.maxTrackedKeys ?? AUTH_RATE_LIMIT_DEFAULTS.maxTrackedKeys;
  }

  consume(rawKey: string): AuthRateLimitDecision {
    const key = rawKey.trim().toLowerCase() || "unknown";
    const nowMs = this.clock.nowMs();
    const cutoffMs = nowMs - this.windowMs;

    const existing = this.buckets.get(key);
    const active = existing ? existing.filter((ts) => ts > cutoffMs) : [];

    if (active.length >= this.maxAttempts) {
      const oldestMs = active[0] ?? nowMs;
      const retryAfterSec = Math.max(1, Math.ceil((oldestMs + this.windowMs - nowMs) / 1000));
      this.buckets.set(key, active);
      return { allowed: false, retryAfterSec };
    }

    active.push(nowMs);
    this.buckets.delete(key);
    this.buckets.set(key, active);

    if (this.buckets.size > this.maxTrackedKeys) {
      this.evictStaleOrOldest(cutoffMs);
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxAttempts - active.length),
    };
  }

  private evictStaleOrOldest(cutoffMs: number): void {
    for (const [key, timestamps] of this.buckets) {
      const hasFresh = timestamps.some((ts) => ts > cutoffMs);
      if (!hasFresh) {
        this.buckets.delete(key);
      }
    }
    while (this.buckets.size > this.maxTrackedKeys) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.buckets.delete(oldestKey);
    }
  }
}
