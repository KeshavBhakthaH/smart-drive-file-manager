import { Request, Response, NextFunction } from 'express';

// Extend Express Request type with authenticated user UID
declare global {
  namespace Express {
    interface Request {
      userUid?: string;
    }
  }
}

/**
 * Express middleware to authenticate requests via signed `sid` session cookie.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const rawSid = req.signedCookies?.sid;

  if (!rawSid) {
    res.status(401).json({
      error: 'unauthorized',
      message: 'Authentication required. Missing or invalid session cookie.',
    });
    return;
  }

  let uid: string | undefined;

  if (typeof rawSid === 'object' && rawSid !== null && 'uid' in rawSid) {
    uid = (rawSid as { uid: string }).uid;
  } else if (typeof rawSid === 'string' && rawSid.trim().length > 0) {
    uid = rawSid.trim();
  }

  if (!uid) {
    res.status(401).json({
      error: 'unauthorized',
      message: 'Invalid session payload. Please re-authenticate.',
    });
    return;
  }

  req.userUid = uid;
  next();
}
