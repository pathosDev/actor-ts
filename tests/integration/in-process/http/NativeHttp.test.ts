import { NativeHttpBackend } from '../../../../src/http/backend/NativeHttpBackend.js';
import { NativeHttpBackendOptions } from '../../../../src/http/backend/NativeHttpBackendOptions.js';
import { runHttpBackendSuite } from './HttpBackendSuite.js';

/**
 * The native backend as the framework builds it by default — its `node`
 * listener, `node:http` on every runtime.  No deviation: the server is the
 * backend's own, so every bound the contract asks for is installed on it.
 * `NativeRuntimeHttp.test.ts` runs the contract against the `runtime`
 * listener, `Bun.serve` under `bun test`.
 */
runHttpBackendSuite({
  label: 'native',
  makeBackend: () => new NativeHttpBackend(),
  makeBackendWithBodyCap: (bytes) => new NativeHttpBackend(NativeHttpBackendOptions.create().withMaxBodyBytes(bytes)),
});
