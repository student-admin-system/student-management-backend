import { NextFunction, Response } from 'express';
import jwt from 'jsonwebtoken';
import prisma from '../prisma';
import { config } from '../config';
import { AppError } from './errorHandler';
import { AuthenticatedRequest } from '../types';

type PlatformRequest = AuthenticatedRequest & { platformAdmin?: { id: string; username: string; name: string } };
export type { PlatformRequest };

const windows = new Map<string, { count: number; start: number }>();
function limit(req: any, scope: string, max: number, durationMs: number, res: Response, next: NextFunction) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const key = `${scope}:${ip}`;
  const now = Date.now();
  const entry = windows.get(key);
  if (!entry || now - entry.start >= durationMs) windows.set(key, { count: 1, start: now });
  else if (entry.count >= max) return next(new AppError(429, 'RATE_LIMIT_EXCEEDED', 'Too many requests. Please try again later.'));
  else entry.count++;
  next();
}
export function platformLoginRateLimiter(req: any, res: Response, next: NextFunction) { limit(req, 'platform-login', 8, 15 * 60_000, res, next); }
export function platformMutationRateLimiter(req: any, res: Response, next: NextFunction) { limit(req, 'platform-mutation', 60, 15 * 60_000, res, next); }

export async function authenticatePlatform(req: PlatformRequest, _res: Response, next: NextFunction) {
  try {
    if (!config.platformJwt.secret || config.platformJwt.secret === config.jwt.secret) throw new AppError(503, 'PLATFORM_AUTH_UNAVAILABLE', 'Platform authentication requires a dedicated signing secret');
    const token = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
    if (!token) throw new AppError(401, 'UNAUTHORIZED', 'No token provided');
    const payload = jwt.verify(token, config.platformJwt.secret, { issuer: 'tollabi-platform', audience: 'tollabi-platform-api' }) as { sub?: string; sessionVersion?: number };
    if (!payload.sub) throw new AppError(401, 'UNAUTHORIZED', 'Invalid token payload');
    const admin = await prisma.superAdmin.findUnique({ where: { id: payload.sub } });
    if (!admin?.isActive || payload.sessionVersion !== admin.sessionVersion) throw new AppError(401, 'UNAUTHORIZED', 'Account inactive');
    req.platformAdmin = { id: admin.id, username: admin.username, name: admin.name };
    next();
  } catch (error) { next(error instanceof AppError ? error : new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token')); }
}
