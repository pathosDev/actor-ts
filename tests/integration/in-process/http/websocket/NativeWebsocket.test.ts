import { NativeHttpBackend } from '../../../../../src/http/backend/NativeHttpBackend.js';
import { NativeHttpBackendOptions } from '../../../../../src/http/backend/NativeHttpBackendOptions.js';
import { runWebsocketBackendSuite } from './WebsocketBackendSuite.js';

// The default listener — `Bun.serve`'s own upgrade under `bun test` — and the
// `node` listener, whose upgrade goes through `node:http` and `ws`.
runWebsocketBackendSuite('native', () => new NativeHttpBackend());
runWebsocketBackendSuite('native (node listener)', () => new NativeHttpBackend(NativeHttpBackendOptions.create().withListener('node')));
