#!/usr/bin/env node

import { fileURLToPath } from 'url';

// Parse CLI arguments
const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  console.log(`
ldap-rest - Lightweight LDAP directory manager

Usage:
  ldap-rest [OPTIONS]

Description:
  Starts the ldap-rest server which provides a REST API and web interface
  for managing LDAP directories. Configuration is done through environment
  variables or command-line arguments.

Main options:
  --help, -h                Show this help message
  --port PORT               Server port (default: 8081)
  --ldap-url URL            LDAP server URL
  --ldap-dn DN              LDAP bind DN (required)
  --ldap-pwd PASSWORD       LDAP bind password (required)
  --ldap-base BASE          LDAP base DN (required)
  --plugin PLUGIN           Load plugin (can be specified multiple times)
  --api-prefix PREFIX       API prefix (default: /api)
  --log-level LEVEL         Log level (error, warn, info, debug)

See plugin documentation for additional options.

Environment Variables:
  All command-line options can also be set via environment variables
  by prefixing with DM_ and using uppercase with underscores.
  Example: --ldap-url becomes DM_LDAP_URL

Several instances:
  DM_INSTANCES=ui,api runs one server per name, each in its own process,
  with the common environment and its DM_INSTANCE_<NAME>_<VARIABLE>
  settings as DM_<VARIABLE>, e.g. DM_INSTANCE_API_PORT=8082. Command-line
  arguments are then refused. See docs/usage/operations.md.

Examples:
  # Start against a directory
  npx ldap-rest --ldap-url ldap://localhost:389 \\
    --ldap-base dc=example,dc=com \\
    --ldap-dn cn=admin,dc=example,dc=com --ldap-pwd secret

  # Load specific plugins
  npx ldap-rest --plugin ldapGroups --plugin ldapOrganization
`);
  process.exit(0);
}

if (process.env.DM_INSTANCES?.trim()) {
  const { runLauncher } = await import('../dist/lib/launcher.js');
  await runLauncher({
    env: process.env,
    argv: args,
    command: process.execPath,
    args: [...process.execArgv, fileURLToPath(import.meta.url)],
  });
} else {
  // Empty, it names no instance and no option reads it
  delete process.env.DM_INSTANCES;
  if (process.env.LDAP_REST_INSTANCE) {
    const { followLauncher } = await import('../dist/lib/launcher.js');
    followLauncher();
  }
  const { DM } = await import('../dist/bin/index.js');
  const server = new DM();

  await server.ready;
  await server.run();
  server.shutdownOnSignals();
  server.exitOnCrash();
}
