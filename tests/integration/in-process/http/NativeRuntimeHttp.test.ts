import { NativeHttpBackend } from '../../../../src/http/backend/NativeHttpBackend.js';
import {
  NativeHttpBackendOptions,
  type NativeHttpBackendOptionsBuilder,
} from '../../../../src/http/backend/NativeHttpBackendOptions.js';
import { detectRuntime } from '../../../../src/runtime/Detect.js';
import { runHttpBackendSuite } from './HttpBackendSuite.js';

/**
 * The native backend on its `runtime` listener — `Bun.serve` under `bun test`.
 * `Bun.serve` hands back no `node:http` server, so the bounds actor-ts installs
 * on one have nowhere to go: the same deviations the Hono backend declares on
 * the same runtime, for the same reason, and the reason the `node` listener is
 * the default (#413).
 */
const underBun = detectRuntime() === 'bun';
const bunServe = (what: string): { reason: string } => ({
  reason: `Bun.serve has no ${what} and hands back no node:http server to install one on; the binding reports it not in effect and bind() warns.`,
});
const runtimeListener = (): NativeHttpBackendOptionsBuilder => NativeHttpBackendOptions.create().withListener('runtime');

runHttpBackendSuite({
  label: 'native (runtime listener)',
  makeBackend: () => new NativeHttpBackend(runtimeListener()),
  makeBackendWithBodyCap: (bytes) => new NativeHttpBackend(runtimeListener().withMaxBodyBytes(bytes)),
  deviations: underBun
    ? {
        streamedBodyIsChunked: {
          reason: 'Bun.serve drops a handler-set content-length on a stream body and re-frames it as chunked.',
        },
        idleTimeoutOnFourSecondSweep: { reason: 'Bun.serve counts idleTimeout in whole seconds and checks it on a 4 s sweep.' },
        noHeaderDeadline: bunServe('header deadline'),
        noRequestTimeout: bunServe('request timeout'),
        noConnectionCap: bunServe('connection cap'),
      }
    : {},
});
