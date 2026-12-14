import type { Request, Response, NextFunction } from 'express';
import { z, ZodError } from 'zod';
import { Prisma } from '../generated/prisma/client';
import { ApiError } from '../lib/http';
import { env } from '../config/env';

export function notFound(_req: Request, res: Response) {
  res.status(404).json({ error: 'Route not found' });
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: err.message, details: err.details });
  }
  if (err instanceof ZodError) {
    // z.flattenError = zod 4's replacement for .flatten(); same response shape.
    return res.status(400).json({ error: 'Validation failed', details: z.flattenError(err) });
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      return res.status(409).json({ error: 'A record with that unique value already exists' });
    }
    if (err.code === 'P2025') {
      return res.status(404).json({ error: 'Record not found' });
    }
    return res.status(400).json({ error: 'Database request error', code: err.code });
  }

  // express.json() (body-parser) throws http-errors-style errors that carry their
  // own correct status: malformed JSON → 400 (entity.parse.failed), oversized body
  // → 413 (entity.too.large). Honor that 4xx instead of mislabeling routine client
  // input as a 500 (and logging it as an unhandled error / tripping 5xx alerts).
  // Never echo a raw SyntaxError message — it can contain bytes of the bad body.
  const httpStatus =
    (err as { status?: number; statusCode?: number })?.status ??
    (err as { statusCode?: number })?.statusCode;
  if (typeof httpStatus === 'number' && httpStatus >= 400 && httpStatus < 500) {
    const safe =
      err instanceof SyntaxError
        ? 'Malformed request body'
        : (err as { expose?: boolean })?.expose && err instanceof Error
          ? err.message
          : 'Bad request';
    return res.status(httpStatus).json({ error: safe });
  }

  const message = err instanceof Error ? err.message : String(err);
  console.error('[unhandled error]', {
    method: req.method,
    path: req.originalUrl,
    user: req.user?.email,
    message,
    stack: err instanceof Error ? err.stack : undefined,
  });
  return res.status(500).json({ error: env.isProd ? 'Internal server error' : message });
}
