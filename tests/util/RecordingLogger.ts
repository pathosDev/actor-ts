/**
 * The recording logger the suite asserts on logging with — the testkit's own
 * since #1374, re-exported here so the tree has one copy, not a fork.
 */
export { RecordingLogger } from '../../src/testkit/RecordingLogger.js';
export type { RecordedLog, RecordedLogLevel, LogMessageMatcher } from '../../src/testkit/RecordingLogger.js';
