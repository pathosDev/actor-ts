import { NativeHttpBackend } from '../../../../../src/http/backend/NativeHttpBackend.js';
import { NativeHttpBackendOptions } from '../../../../../src/http/backend/NativeHttpBackendOptions.js';
import { runWebsocketBackendSuite } from './WebsocketBackendSuite.js';

// The default `node` listener, whose upgrade goes through `node:http` and `ws`,
// and the `runtime` listener — `Bun.serve`'s own upgrade under `bun test`.
runWebsocketBackendSuite('native', () => new NativeHttpBackend());
runWebsocketBackendSuite(
  'native (runtime listener)',
  () => new NativeHttpBackend(NativeHttpBackendOptions.create().withListener('runtime')),
);
