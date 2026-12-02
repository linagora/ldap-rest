/**
 * A stand-in server for test/lib/launcher.test.ts: DM_TEST_LAUNCHER_MODE
 * says whether it serves DM_PORT until SIGTERM (serve), exits with 3 (crash)
 * or serves and ignores SIGTERM (hang). It follows its launcher as the
 * binary does, DM_TEST_LAUNCHER_FOLLOW_DELAY ms after it started serving.
 */
import http from 'http';

import { followLauncher } from '../../src/lib/launcher';

const mode = process.env.DM_TEST_LAUNCHER_MODE ?? 'serve';

if (mode === 'crash') setTimeout(() => process.exit(3), 300);
else {
  const server = http
    .createServer((req, res) => {
      // Not ready: /readyz answers 503, as a server whose directory is away
      if (req.url === '/readyz' && process.env.DM_TEST_LAUNCHER_READY === 'no')
        res.statusCode = 503;
      res.end('ok');
    })
    .listen(Number(process.env.DM_PORT));
  process.on('SIGTERM', () => {
    if (mode !== 'hang') server.close(() => process.exit(0));
  });
  // Late: the launcher may be gone before the server follows it
  setTimeout(
    followLauncher,
    Number(process.env.DM_TEST_LAUNCHER_FOLLOW_DELAY ?? 0)
  );
}
