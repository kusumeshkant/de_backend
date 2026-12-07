require('dotenv').config();

// Application Insights — must be initialised before anything else
const appInsights = require('applicationinsights');
if (process.env.APPLICATIONINSIGHTS_CONNECTION_STRING) {
  appInsights.setup(process.env.APPLICATIONINSIGHTS_CONNECTION_STRING).start();
}

const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { ApolloServer } = require('@apollo/server');
const { expressMiddleware } = require('@apollo/server/express4');
const depthLimit = require('graphql-depth-limit');
const mongoose = require('mongoose');
const typeDefs = require('./schema/typeDefs');
const resolvers = require('./resolvers');
const { verifyToken } = require('./middleware/auth');
const logger = require('./utils/logger');
const validateSchema = require('./utils/validate_schema');

if (process.env.NODE_ENV !== 'production') validateSchema();

// ── CORS allowlist ────────────────────────────────────────────────────────────
// Only origins listed here can send cross-origin requests to the API.
// Mobile apps (Flutter) are not subject to CORS — this protects any web client
// (dqstore.in, future admin web panel) from third-party sites making requests
// on behalf of a logged-in user.
const ALLOWED_ORIGINS = [
  // Production
  'https://dqstore.in',
  'https://app.dqstore.in',
  'https://staff.dqstore.in',
  'https://dq.dqstore.in',
  // UAT
  'https://uat-app.dqstore.in',
  'https://uat-staff.dqstore.in',
  'https://uat-admin.dqstore.in',
  // UAT Cloudflare Pages preview URLs
  'https://develop.dq-uat-admin.pages.dev',
  'https://develop.dq-uat-staff.pages.dev',
  'https://develop.dq-uat-app.pages.dev',
  // DEV
  'https://dev-app.dqstore.in',
  'https://dev-staff.dqstore.in',
  'https://dev-admin.dqstore.in',
  ...(process.env.NODE_ENV !== 'production' ? ['http://localhost:3000', 'http://localhost:5000', 'http://localhost:8080'] : []),
  // Extra origins from the environment (comma-separated). The Vercel entry read
  // its whole list from ALLOWED_ORIGINS; keeping the variable means an origin
  // added there (e.g. a Pages preview) keeps working after the move to Render.
  ...(process.env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean),
];

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no Origin header (mobile apps, Postman, server-to-server).
    // A disallowed origin gets no CORS headers (the browser blocks it) instead of
    // a 500 from a thrown error.
    callback(null, !origin || ALLOWED_ORIGINS.includes(origin));
  },
  credentials: false,
};

const startServer = async () => {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');

  const app = express();
  const port = Number(process.env.PORT) || 4000;

  // Render (and any load balancer) sits one proxy hop in front of the app.
  // Without this, req.ip is the proxy's address, so the rate limiter below
  // would count every user against one shared 200-request budget.
  app.set('trust proxy', 1);

  // Health check — responds immediately (no DB, no auth) so the platform's
  // health check passes before MongoDB finishes connecting.
  // /graphql/health is the path the old Vercel entry answered; kept as an alias.
  const health = (req, res) => res.json({ status: 'ok', db: mongoose.connection.readyState === 1 ? 'connected' : 'not_connected' });
  app.get('/health', health);
  app.get('/graphql/health', health);

  // Version check — which commit is running. Render sets RENDER_GIT_COMMIT.
  app.get('/version', (req, res) => {
    res.json({
      env: process.env.NODE_ENV || 'unknown',
      commit: (process.env.RENDER_GIT_COMMIT || 'local').slice(0, 7),
      service: process.env.RENDER_SERVICE_NAME || 'local',
      timestamp: new Date().toISOString(),
    });
  });

  // Rate limiting — 200 requests per 15 minutes per IP
  const limiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 200,
  });

  const server = new ApolloServer({
    typeDefs,
    resolvers,
    validationRules: [depthLimit(7)],
    // Apollo Server v4 disables introspection automatically in production
    // (when NODE_ENV=production). Explicit override only needed in dev.
    introspection: process.env.NODE_ENV !== 'production',
    formatError: (formattedError, error) => {
      // Log unexpected server errors with their real message; the client only
      // ever sees the formatted error (carried over from the Vercel entry).
      if (formattedError.extensions?.code === 'INTERNAL_SERVER_ERROR') {
        logger.error(`[graphql] Internal error: ${error?.message ?? formattedError.message}`);
      }
      return formattedError;
    },
  });

  await server.start();

  // User model — loaded once here so the context function doesn't require() it
  // on every request (require() is cached, but explicit import is cleaner).
  const User = require('./models/User');
  // app.use(express.json());
  app.use(
    '/graphql',
    limiter,
    cors(corsOptions),
    // cors() answers preflights for allowed origins. A preflight from any other
    // origin would fall through to Apollo and become a 500; answer it with an
    // empty 204 (no CORS headers, so the browser still blocks the origin).
    (req, res, next) => (req.method === 'OPTIONS' ? res.sendStatus(204) : next()),
    express.json(),
    expressMiddleware(server, {
      /**
       * Request context — built once per GraphQL request, shared by all resolvers.
       *
       * Shape:
       *   context.user   — Firebase identity  { uid, email, phone } | null
       *   context.dbUser — MongoDB User doc    { _id, roles, ... }  | null
       *
       * Keeping backward compatibility: existing resolvers that read context.user
       * continue to work unchanged. The new context.dbUser eliminates the
       * per-resolver getOrCreateUser() call (N+1 MongoDB queries → 1 per request).
       *
       * User auto-creation (getOrCreateUser) intentionally stays in the
       * validateAppAccess resolver — it is the explicit first-login gate and
       * should only create documents when the user actively authenticates,
       * not silently on every request.
       */
      context: async ({ req }) => {
        const user = await verifyToken(req);

        if (!user) {
          return { user: null, dbUser: null };
        }

        // Single MongoDB lookup per request — result shared across all resolvers.
        // Using .lean() returns a plain JS object (faster, no Mongoose overhead)
        // which is sufficient for read-only access in resolvers.
        const dbUser = await User.findOne({ firebase_uid: user.uid }).lean() ?? null;

        return { user, dbUser };
      },
    })
  );

  // Start listening BEFORE connecting to MongoDB so the startup probe passes
  const httpServer = app.listen(port, () => {
    logger.info(`Server listening on port ${port}`);
  });

  // Render sends SIGTERM to the old instance on every deploy. Stop taking new
  // connections, let in-flight requests finish, then close the DB connection.
  const shutdown = (signal) => {
    logger.info(`${signal} received — shutting down`);
    httpServer.close(() => {
      mongoose.connection.close(false)
        .catch(() => {})
        .finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  // Connect to MongoDB in the background
  mongoose.connect(process.env.MONGO_URI)
    .then(() => {
      logger.info('Connected to MongoDB');
      _startSubscriptionExpirySweep();
    })
    .catch((err) => {
      logger.error(`MongoDB connection failed: ${err.message}`);
      process.exit(1);
    });
};

// ── Subscription expiry sweep ─────────────────────────────────────────────────
// Runs inside this long-lived process (Render web service). With more than one
// instance the sweep would run on each, so move it to a Render cron job before
// the service is ever scaled out.
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000; // 6 hours

function _startSubscriptionExpirySweep() {
  if (process.env.SUBSCRIPTION_ENABLED === 'false') return;

  const { checkSubscriptionExpirySweep } = require('./services/subscription_service');

  const runSweep = () => {
    checkSubscriptionExpirySweep()
      .then((result) => {
        if (result.enteredGracePeriod.length || result.expired.length || result.errors.length) {
          logger.info(`Subscription expiry sweep: ${result.enteredGracePeriod.length} entered grace period, ${result.expired.length} expired, ${result.errors.length} errors`);
        }
      })
      .catch((err) => logger.error(`Subscription expiry sweep failed: ${err.message}`));
  };

  runSweep(); // run once shortly after startup, then on the interval
  setInterval(runSweep, SWEEP_INTERVAL_MS);
}

startServer().catch((err) => {
  logger.error(`Fatal error: ${err.message}`);
  process.exit(1);
});
