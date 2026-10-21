import { plugin } from 'bun';
import { fileURLToPath } from 'node:url';

const cliRoot = fileURLToPath(new URL('../../../packages/cli/', import.meta.url)).replaceAll('\\', '/');
plugin({
  name: 'reject-own-cli-command-loads',
  setup(build) {
    build.onLoad({ filter: /[/\\]commands[/\\]/ }, ({ path }) => {
      const normalized = path.replaceAll('\\', '/');
      if (normalized.startsWith(`${cliRoot}src/commands/`) || normalized.startsWith(`${cliRoot}dist/commands/`)) {
        throw new Error('DMRX_CLI_COMMAND_LOAD_CANARY');
      }
    });
  },
});
