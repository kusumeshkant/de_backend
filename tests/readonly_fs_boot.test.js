/**
 * The backend's module graph must load without writing to disk.
 *
 * History: on 2026-09-29 a release crashed every cold start on Vercel
 * (read-only /var/task) because orderService required the winston logger,
 * whose File transport does mkdir('logs') at import. Local runs missed it
 * because a dev disk is writable and the other suites mock the logger.
 *
 * Since WP-01 the only entry is src/index.js on Render. Render's disk is
 * writable, but logs belong on stdout and a container may run read-only, so
 * the rule stays: loading the code that index.js loads writes nothing.
 * (index.js itself is not required here because it starts the HTTP server.)
 */

const fs = require('fs');
const path = require('path');

const SRC = path.resolve(__dirname, '../src');
const WRITE_FNS = ['mkdirSync', 'writeFileSync', 'appendFileSync', 'mkdir', 'writeFile', 'appendFile', 'createWriteStream'];

// Everything src/index.js requires from the project at startup.
const ENTRY_GRAPH = [
  'schema/typeDefs.js',
  'resolvers.js',
  'middleware/auth.js',
  'utils/logger.js',
  'utils/validate_schema.js',
  'models/User.js',
  'services/subscription_service.js',
];

describe('backend module graph loads on a read-only filesystem', () => {
  let attemptedWrites;
  let originals;
  let originalCwd;

  beforeAll(() => {
    // Load from an empty directory, so a leftover logs/ folder can't hide a mkdir.
    originalCwd = process.cwd();
    process.chdir(fs.mkdtempSync(path.join(require('os').tmpdir(), 'dq-readonly-boot-')));
    process.env.FIREBASE_SERVICE_ACCOUNT = process.env.FIREBASE_SERVICE_ACCOUNT || '';
    attemptedWrites = [];
    originals = {};
    for (const fn of WRITE_FNS) {
      originals[fn] = fs[fn];
      fs[fn] = (target) => {
        attemptedWrites.push(`${fn}(${target})`);
        const err = new Error(`EROFS: read-only file system, ${fn} '${target}'`);
        err.code = 'EROFS';
        throw err;
      };
    }
  });

  afterAll(() => {
    for (const fn of WRITE_FNS) fs[fn] = originals[fn];
    process.chdir(originalCwd);
  });

  it.each(ENTRY_GRAPH)('loads src/%s without writing to disk', (rel) => {
    jest.isolateModules(() => {
      expect(() => require(path.join(SRC, rel))).not.toThrow();
    });
    expect(attemptedWrites).toEqual([]);
  });

  it('no source file requires winston (its File transport writes to disk)', () => {
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js') && /require\(['"]winston['"]\)/.test(fs.readFileSync(full, 'utf8'))) {
          offenders.push(path.relative(SRC, full));
        }
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
  });
});
