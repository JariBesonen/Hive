import type { NextFunction, Request, Response } from "express";

export function requireAuthentication(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (!req.session.userId) {
    res.status(401).json({ message: "Not authenticated." });
    return;
  }

  next();
}
