import { NativeHttpBackend } from '../../../../src/http/backend/NativeHttpBackend.js';
import { NativeHttpBackendOptions, type NativeHttpBackendOptionsBuilder } from '../../../../src/http/backend/NativeHttpBackendOptions.js';
import { runHttpBackendSuite } from './HttpBackendSuite.js';

/**
 * The native backend on its `node` listener — `node:http` on every runtime,
 * the server Node itself serves on.  No deviation: the server is the backend's
 * own, so every bound the contract asks for is installed on it.
 */
const nodeListener = (): NativeHttpBackendOptionsBuilder => NativeHttpBackendOptions.create().withListener('node');

runHttpBackendSuite({
  label: 'native (node listener)',
  makeBackend: () => new NativeHttpBackend(nodeListener()),
  makeBackendWithBodyCap: (bytes) => new NativeHttpBackend(nodeListener().withMaxBodyBytes(bytes)),
});
