#!/usr/bin/env node

/**
 * The container's health check: every server answers /healthz, the one of
 * DM_PORT or, under DM_INSTANCES, each instance's. With --ready, /readyz.
 */

import { serversAnswer } from '../dist/lib/launcher.js';

const path = process.argv.includes('--ready') ? '/readyz' : '/healthz';

try {
  process.exit((await serversAnswer(process.env, path)) ? 0 : 1);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
