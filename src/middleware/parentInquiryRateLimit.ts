import { NextFunction, Request, Response } from 'express';
import { AppError } from './errorHandler';

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const attempts = new Map<string, RateLimitEntry>();
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 8;
const MAX_ENTRIES = 10_000;
let lastCleanupAt = 0;

export function parentInquiryRateLimit(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const now = Date.now();
  const key = req.ip || req.socket.remoteAddress || 'unknown';

  if (now - lastCleanupAt >= WINDOW_MS) {
    for (const [ip, entry] of attempts) {
      if (entry.resetAt <= now) attempts.delete(ip);
    }
    lastCleanupAt = now;
  }

  const current = attempts.get(key);
  if (!current || current.resetAt <= now) {
    attempts.set(key, { count: 1, resetAt: now + WINDOW_MS });
    if (attempts.size > MAX_ENTRIES) {
      const oldestKey = attempts.keys().next().value;
      if (oldestKey !== undefined) attempts.delete(oldestKey);
    }
    next();
    return;
  }

  if (current.count >= MAX_ATTEMPTS) {
    res.setHeader('Retry-After', String(Math.ceil((current.resetAt - now) / 1000)));
    next(new AppError(
      429,
      'RATE_LIMIT_EXCEEDED',
      'تم تجاوز عدد محاولات الاستعلام المسموح. يرجى المحاولة بعد قليل.'
    ));
    return;
  }

  current.count += 1;
  next();
}
