#!/usr/bin/env node
import { runCli } from './main'

await runCli(process.argv.slice(2))
