#!/usr/bin/env node
import { NODE_IO, runCli } from './cli.js';

process.exitCode = runCli(process.argv.slice(2), NODE_IO);
