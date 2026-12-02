/**
 * Runs the launcher on test/fixtures/launcherChild.ts, with this process's
 * environment, for test/lib/launcher.test.ts.
 */
import path from 'path';
import { fileURLToPath } from 'url';

import { runLauncher } from '../../src/lib/launcher';

void runLauncher({
  env: process.env,
  argv: process.argv.slice(2),
  command: process.execPath,
  args: [
    '--import',
    'tsx',
    path.join(path.dirname(fileURLToPath(import.meta.url)), 'launcherChild.ts'),
  ],
});
