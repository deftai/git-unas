import { Router, Request, Response } from 'express';
import {
  checkForUpdate,
  getUpdateState,
  startUpdate,
  UpdateConflictError,
} from '../services/updateService';

export const updateRouter = Router();

function sendError(res: Response, err: unknown): void {
  const status = err instanceof UpdateConflictError ? 409 : 502;
  res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
}

// GET /api/update — compare the running version with the latest GitHub release
updateRouter.get('/', async (_req: Request, res: Response) => {
  try {
    res.json(await checkForUpdate());
  } catch (err) {
    sendError(res, err);
  }
});

// GET /api/update/status — progress of an install started below
updateRouter.get('/status', (_req: Request, res: Response) => {
  res.json(getUpdateState());
});

// POST /api/update — install the given version (admin only); the service restarts
updateRouter.post('/', async (req: Request, res: Response) => {
  if (req.session?.role !== 'admin') {
    res.status(403).json({ error: 'Admin required' });
    return;
  }
  const { version } = (req.body ?? {}) as { version?: unknown };
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    res.status(400).json({ error: 'version is required' });
    return;
  }
  try {
    await startUpdate(version);
    res.status(202).json({ success: true });
  } catch (err) {
    sendError(res, err);
  }
});
