import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { LoginLimiter, authenticate } from './auth.ts';
import type { Clock, Config } from './config.ts';
import { registerCalendarRoutes } from './calendar.ts';
import { registerCarRoutes } from './car.ts';
import type { Db } from './db.ts';
import { registerErrorReportRoutes } from './error-report.ts';
import { createErrorRing, type ErrorRing } from './error-ring.ts';
import {
  HttpError,
  Router,
  applySecurityHeaders,
  checkCsrf,
  clientIp,
  errorReply,
  logPath,
  ok,
  sendReply,
  type Ctx,
  type Logger,
} from './http.ts';
import { registerFeedbackRoutes } from './feedback.ts';
import { registerFuelRoutes } from './fuel.ts';
import { startMaintenance, tick } from './maintenance.ts';
import { createNotifier } from './notify.ts';
import { registerOdometerRoutes } from './odometer.ts';
import { createPush, registerPushRoutes } from './push.ts';
import { createReminders, type Reminders } from './reminders.ts';
import { registerClaimRoutes } from './claims.ts';
import { registerReservationRoutes } from './reservations.ts';
import { registerRetentionRoutes } from './retention.ts';
import { registerSeriesRoutes } from './series.ts';
import { registerStatsRoutes } from './stats.ts';
import { serveStatic } from './static.ts';
import { registerTicketRoutes } from './tickets.ts';
import { createTokenAuth, registerTokenRoutes } from './tokens.ts';
import { registerUsageRoutes } from './usage.ts';
import { registerUserRoutes } from './users.ts';
import { registerV1Routes } from './v1.ts';

export interface AppDeps {
  db: Db;
  clock: Clock;
  config: Config;
  log: Logger;
  /** Outbound HTTP; defaults to the global fetch. Tests pass a stub so nothing leaves the machine. */
  fetch?: typeof fetch;
}

export interface App {
  server: http.Server;
  ctx: Ctx;
  router: Router;
  listen(port?: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
  /** Resolves when background work started by requests (the push notifications for what somebody else changed) has finished. */
  idle(): Promise<void>;
  /** The daily purge and backup. Nothing runs until start() is called (by server.ts). */
  maintenance: { tick(): boolean; start(): { stop(): void } };
  /** The push reminder scheduler. Nothing runs until start() is called (by server.ts). */
  reminders: Reminders;
  /** The last server errors, in memory, for the bug report of an error (error-ring.ts). Exposed so a test can look. */
  errorRing: ErrorRing;
}

/**
 * Wire the routes and the request pipeline:
 * security headers -> CSRF -> API router or static files -> error mapper -> access log.
 * No timers are created here.
 */
export function createApp(deps: AppDeps): App {
  const ctx: Ctx = { ...deps, fetch: deps.fetch ?? globalThis.fetch, limiter: new LoginLimiter() };
  const { config, log } = ctx;
  // The bearer check of the read-only /api/v1/ routes has its own failure counter (tokens.ts).
  const tokenAuth = createTokenAuth(ctx);
  const router = new Router((req) => authenticate(ctx, req), config.trustProxy, tokenAuth.authenticate);

  router.add('GET', '/api/health', 'public', () => {
    ctx.db.prepare('SELECT 1').get();
    return ok({ status: 'ok' });
  });
  const push = createPush(ctx);
  // One notifier for everything somebody else enters, changes or removes on a person's behalf (notify.ts).
  const notifier = createNotifier(ctx, push);
  registerUserRoutes(router, ctx, notifier);
  registerTokenRoutes(router, ctx);
  registerReservationRoutes(router, ctx, notifier);
  registerUsageRoutes(router, ctx, notifier);
  registerFuelRoutes(router, ctx, notifier);
  registerTicketRoutes(router, ctx, notifier);
  registerCarRoutes(router, ctx, notifier);
  registerSeriesRoutes(router, ctx, notifier);
  registerClaimRoutes(router, ctx);
  registerOdometerRoutes(router, ctx);
  registerStatsRoutes(router, ctx);
  registerV1Routes(router, ctx);
  registerCalendarRoutes(router, ctx);
  registerFeedbackRoutes(router, ctx);
  // The last server errors, in memory, for the bug report a person can send from the browser (error-ring.ts).
  const errorRing = createErrorRing(ctx.clock);
  registerErrorReportRoutes(router, ctx, errorRing);
  registerPushRoutes(router, ctx, push);
  const reminders = createReminders(ctx, push);
  registerRetentionRoutes(router, ctx);

  // The stack goes to the server log only, never to the client.
  function logError(err: unknown, rid?: string): void {
    log({ event: 'error', rid, message: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
  }

  function sendError(req: http.IncomingMessage, res: http.ServerResponse, err: unknown, rid: string): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (err instanceof HttpError) {
      sendReply(res, errorReply(err));
      return;
    }
    // `rid` is also the X-Request-Id the caller saw, so a report can be traced.
    logError(err, rid);
    // The route pattern and the person, for the report a person can make of this: never the real path or a body.
    // Keeping the record is a convenience for a report: whatever goes wrong in it must never cost the caller the answer
    // (a throw here would leave this request without a response), so it is logged by the name of the error and nothing more.
    try {
      const origin = router.originOf(req);
      errorRing.record({ rid, userId: origin?.userId ?? null, method: req.method ?? 'GET', route: origin?.pattern ?? null, status: 500, error: err });
    } catch (ringErr) {
      log({ event: 'error_ring.failed', rid, error: ringErr instanceof Error ? ringErr.name : typeof ringErr });
    }
    sendReply(res, errorReply(new HttpError(500, 'internal', 'Internal server error')));
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const started = process.hrtime.bigint();
    const rawUrl = req.url ?? '/';
    const q = rawUrl.indexOf('?');
    const rawPath = q < 0 ? rawUrl : rawUrl.slice(0, q);
    const search = q < 0 ? '' : rawUrl.slice(q + 1);
    const isApi = rawPath === '/api' || rawPath.startsWith('/api/');
    applySecurityHeaders(res, isApi);
    // Always generated here, never taken from the request, so a caller cannot forge log correlation.
    const rid = crypto.randomBytes(6).toString('hex');
    res.setHeader('X-Request-Id', rid);
    res.on('finish', () => {
      // Method, path and status only: never bodies, cookies, the Authorization header or query strings. The path
      // goes through logPath(): the calendar feed address carries a secret, and nothing like it may reach the log.
      log({
        event: 'http',
        rid,
        method: req.method,
        path: logPath(rawPath),
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
        ip: clientIp(req, config.trustProxy),
      });
    });
    try {
      if (!rawPath.startsWith('/')) throw new HttpError(400, 'bad_request', 'Bad request');
      checkCsrf(req);
      if (isApi) {
        sendReply(res, await router.dispatch(req, rawPath, new URLSearchParams(search)));
      } else {
        await serveStatic(req, res, rawPath, {
          publicDir: config.publicDir,
          sharedDir: config.sharedDir,
          getUser: (r) => authenticate(ctx, r),
        });
      }
    } catch (err) {
      sendError(req, res, err, rid);
    }
  }

  const server = http.createServer((req, res) => {
    // handle() reports its own errors; this is the last net, so that nothing can
    // turn into an unhandled rejection that takes the whole process down.
    handle(req, res).catch((err: unknown) => {
      logError(err);
      res.destroy();
    });
  });
  // keepAliveTimeout is longer than Caddy's idle upstream connection timeout (2 minutes), so Caddy never
  // reuses a connection we just closed; headersTimeout stays above it, as Node recommends. Caddy in
  // front of us already deals with slow clients.
  server.keepAliveTimeout = 125_000;
  server.headersTimeout = 130_000;
  server.requestTimeout = 300_000;

  return {
    server,
    ctx,
    router,
    listen(port = config.port, host = config.bindHost) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address() as AddressInfo);
        });
      });
    },
    async close() {
      await new Promise<void>((resolve) => {
        const force = setTimeout(() => server.closeAllConnections(), 5_000);
        force.unref();
        server.close(() => {
          clearTimeout(force);
          resolve();
        });
        server.closeIdleConnections();
      });
      // Let the notifications for a change that was just saved finish (each send has its own timeout).
      await notifier.idle();
    },
    idle: () => notifier.idle(),
    maintenance: { tick: () => tick({ ...ctx, notifier }), start: () => startMaintenance({ ...ctx, notifier }) },
    reminders,
    errorRing,
  };
}
