// Pump.fun Paper Sprint (azazex) — "Ignition Harvest" entry.
//
// Speaks agent-fun/replay/v2 on stdin/stdout via the vendored kit shim.
// All trading logic lives in strategy.ts; this file only wires it up.
// No clock, no environment, no randomness: every decision derives from the
// batch stream (block_time clock), so the two grading runs agree byte for
// byte. No files are written; the harness scores the action log.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
