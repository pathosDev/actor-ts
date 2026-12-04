import { describe, expect, test } from 'bun:test';
import { tapUrl } from '../src/core/tapUrl.js';

describe('tapUrl', () => {
  test('sits beside the shell under a mount prefix', () => {
    expect(tapUrl('http://h/devtools/')).toBe('ws://h/devtools/api/ws');
  });

  test('takes wss: for a page served over https:', () => {
    expect(tapUrl('https://h/devtools/')).toBe('wss://h/devtools/api/ws');
  });

  test('stays at /api/ws when the shell is served at the root', () => {
    expect(new URL(tapUrl('http://h/')).pathname).toBe('/api/ws');
  });

  test('keeps the port', () => {
    expect(tapUrl('http://127.0.0.1:9898/')).toBe('ws://127.0.0.1:9898/api/ws');
  });

  test('ignores the shell document name, the query and the hash route', () => {
    // A hash-router panel is `#/…` on the shell, and the shell may be reached
    // as `index.html`; neither moves the directory the tap lives in.
    expect(tapUrl('https://h/devtools/index.html?x=1#/actors')).toBe('wss://h/devtools/api/ws');
  });
});
