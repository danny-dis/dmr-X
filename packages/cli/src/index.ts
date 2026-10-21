#!/usr/bin/env bun

import { createRequire } from 'node:module';

const { version }: { version: string } = createRequire(import.meta.url)('../package.json');
const argv = process.argv;
if (argv.length === 3 && (argv[2] === '--version' || argv[2] === '-V')) {
  console.log(version);
} else {
  const { runProgram } = await import('./program.js');
  runProgram(version, argv);
}
