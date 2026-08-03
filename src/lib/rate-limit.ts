import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";

/**
 * In-memory rate limiter. Resets on serverless cold starts and does not coordinate
 * across instances. Used as fallback when Upstash Redis is not configured.
 */
const rateLimitMap = new Map<string, { count: number; resetTime: number }>();

const CLEANUP_INTERVAL_MS = 60_000;

setInterval(() => {
  const now = Date.now();
  rateLimitMap.forEach((entry, ip) => {
    if (now > entry.resetTime) {
      rateLimitMap.delete(ip);
    }
  });
}, CLEANUP_INTERVAL_MS).unref?.();

const upstashEnabled =
  Boolean(process.env.UPSTASH_REDIS_REST_URL) &&
  Boolean(process.env.UPSTASH_REDIS_REST_TOKEN);

const upstashRatelimitCache = new Map<string, Ratelimit>();

function getUpstashRatelimit(limit: number, windowMs: number): Ratelimit {
  const key = `${limit}:${windowMs}`;
  let instance = upstashRatelimitCache.get(key);
  if (!instance) {
    const redis = Redis.fromEnv();
    instance = new Ratelimit({
      redis,
      limiter: Ratelimit.slidingWindow(limit, `${windowMs} ms`),
    });
    upstashRatelimitCache.set(key, instance);
  }
  return instance;
}

export function rateLimit(ip: string, limit = 10, windowMs = 60000): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now > entry.resetTime) {
    rateLimitMap.set(ip, { count: 1, resetTime: now + windowMs });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count++;
  return true;
}

/** Uses Upstash Redis when configured; otherwise falls back to in-memory `rateLimit`. */
export async function rateLimitAsync(
  ip: string,
  limit = 10,
  windowMs = 60000
): Promise<boolean> {
  if (!upstashEnabled) {
    return rateLimit(ip, limit, windowMs);
  }
  const { success } = await getUpstashRatelimit(limit, windowMs).limit(ip);
  return success;
}

/**
 * The client address to rate-limit on.
 *
 * **`x-forwarded-for` is caller-controlled and must not be trusted first.** It is a list that
 * each proxy appends to, so the leading entry is whatever the original client sent — including
 * a client that invented it. Reading `split(",")[0]` (which this did) lets an attacker rotate
 * a header value per request and get a fresh bucket every time, which makes the limiter on
 * `/api/checkout/hold` decorative: that endpoint reserves real inventory before any payment,
 * so a bypass is a way to hold an event sold out for free.
 *
 * On Vercel, `x-vercel-forwarded-for` is set by the platform and cannot be spoofed by the
 * caller, so it is preferred; `x-real-ip` is the equivalent behind most other proxies. The
 * `x-forwarded-for` fallback is kept last for local development, where nothing sets either and
 * where the e2e suite uses it deliberately to give each spec its own bucket.
 */
export function getClientIp(req: Request): string {
  const platform =
    req.headers.get("x-vercel-forwarded-for") ?? req.headers.get("x-real-ip");
  if (platform?.trim()) return platform.trim();

  const forwarded = req.headers.get("x-forwarded-for");
  return forwarded?.split(",")[0]?.trim() || "unknown";
}
