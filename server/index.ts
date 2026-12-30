import { Hono } from 'hono';
import type { AppDeps, AppHonoEnv } from '../../server/routes/context';
import { createGameRoutes } from './routes/game';

export function createExtensionRoutes(deps: AppDeps) {
  return new Hono<AppHonoEnv>().route('/game', createGameRoutes(deps));
}
