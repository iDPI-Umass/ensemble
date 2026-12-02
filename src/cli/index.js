import { Command } from 'commander';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('../../package.json');

export function createCli() {
  const program = new Command();

  program
    .name('ensemble')
    .description(pkg.description)
    .version(pkg.version);

  return program;
}

export async function run(argv = process.argv) {
  const program = createCli();
  await program.parseAsync(argv);
}
