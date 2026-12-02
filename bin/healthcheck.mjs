#!/usr/bin/env node

/**
 * The container's health check: every server answers /healthz, the one of
 * DM_PORT or, under DM_INSTANCES, each instance's.
 */

import { healthPorts } from '../dist/lib/launcher.js';

let ports;
try {
  ports = healthPorts(process.env);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const answers = await Promise.all(
  ports.map(port =>
    fetch(`http://127.0.0.1:${port}/healthz`, {
      signal: AbortSignal.timeout(4000),
    }).then(
      res => res.ok,
      () => false
    )
  )
);
process.exit(answers.every(Boolean) ? 0 : 1);
