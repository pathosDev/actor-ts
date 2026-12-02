import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  closeNodeConnectionAfterResponse,
  type ContinueServer,
  declaredBodyLength,
  deferContinueUntilBodyRead,
  sendDeferredContinue,
  limitedRequestBody,
  nodeRequestBodySource,
  remainderForcesClose,
  type RequestBodySource,
  webRequestBodySource,
} from '../../../src/http/backend/RequestBodyStream.js';
import { STREAMED_BODY_DRAIN_LIMIT_BYTES, STREAMED_BODY_LINGER_BYTES } from '../../../src/http/Constants.js';
import { HttpError, RequestBodyAbortedError, RequestBodyTooLargeError, Status } from '../../../src/http/Types.js';
import { awaitCondition } from '../../util/AwaitCondition.js';

/** A source over fixed chunks that records how many reads it served. */
function scriptedSource(chunks: ReadonlyArray<Uint8Array | Error>): RequestBodySource & { reads: number; stopped: boolean } {
  const queue = [...chunks];
  const source = {
    reads: 0,
    stopped: false,
    read: async (): Promise<Uint8Array | null> => {
      source.reads += 1;
      const next = queue.shift();
      if (next === undefined) return null;
      if (next instanceof Error) throw next;
      return next;
    },
    stop: (): void => {
      source.stopped = true;
    },
  };
  return source;
}

const bytes = (length: number, fill = 1): Uint8Array => new Uint8Array(length).fill(fill);

async function readAll(body: ReadableStream<Uint8Array>): Promise<number> {
  let total = 0;
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) total += chunk.byteLength;
  return total;
}

describe('limitedRequestBody', () => {
  test('reads nothing before the consumer asks — the high-water mark is zero', async () => {
    const source = scriptedSource([bytes(10), bytes(10)]);
    const { body, progress } = limitedRequestBody(source, { maxBytes: 100 });
    // An absence — no read before the consumer asks — cannot be polled for.
    await Bun.sleep(5);
    expect(source.reads).toBe(0);
    expect(progress.state).toBe('unread');

    const reader = body.getReader();
    await reader.read();
    // An absence again: no read ahead of the one asked for.
    await Bun.sleep(5);
    // One read per chunk asked for, and not one ahead of it.
    expect(source.reads).toBe(1);
    expect(progress).toEqual({ state: 'reading', bytesRead: 10 });
  });

  test('yields every chunk and ends', async () => {
    const source = scriptedSource([bytes(3), bytes(0), bytes(4)]);
    const { body, progress } = limitedRequestBody(source, { maxBytes: 7, declaredLength: 7 });
    expect(await readAll(body)).toBe(7);
    expect(progress).toEqual({ state: 'ended', bytesRead: 7 });
  });

  test('calls onFirstPull once, at the first read', async () => {
    let pulls = 0;
    const { body } = limitedRequestBody(scriptedSource([bytes(1), bytes(1)]), {
      maxBytes: 10,
      onFirstPull: () => {
        pulls += 1;
      },
    });
    expect(pulls).toBe(0);
    await readAll(body);
    expect(pulls).toBe(1);
  });

  test('errors with RequestBodyTooLargeError on the chunk that crosses the limit, and never yields it', async () => {
    const source = scriptedSource([bytes(6), bytes(6)]);
    const { body, progress } = limitedRequestBody(source, { maxBytes: 10 });
    const reader = body.getReader();
    expect((await reader.read()).value?.byteLength).toBe(6);
    const failure = await reader.read().then(
      () => null,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(RequestBodyTooLargeError);
    expect(failure).toBeInstanceOf(HttpError);
    expect((failure as HttpError).status).toBe(Status.PayloadTooLarge);
    expect((failure as RequestBodyTooLargeError).maxBytes).toBe(10);
    expect(progress.state).toBe('over-limit');
    expect(source.stopped).toBe(true);
  });

  test('a body exactly at the limit is accepted', async () => {
    const { body, progress } = limitedRequestBody(scriptedSource([bytes(5), bytes(5)]), { maxBytes: 10 });
    expect(await readAll(body)).toBe(10);
    expect(progress.state).toBe('ended');
  });

  test('a failing source errors the stream with RequestBodyAbortedError', async () => {
    const cause = new Error('socket hang up');
    const { body, progress } = limitedRequestBody(scriptedSource([bytes(2), cause]), { maxBytes: 10 });
    const failure = await readAll(body).then(
      () => null,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(RequestBodyAbortedError);
    expect((failure as { cause?: unknown }).cause).toBe(cause);
    expect(progress.state).toBe('aborted');
  });

  test('a body that ends short of its declared length was cut off — aborted', async () => {
    const { body, progress } = limitedRequestBody(scriptedSource([bytes(4)]), { maxBytes: 100, declaredLength: 10 });
    const failure = await readAll(body).then(
      () => null,
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(RequestBodyAbortedError);
    expect(progress.state).toBe('aborted');
  });

  test('cancelling marks the body cancelled and stops the source', async () => {
    const source = scriptedSource([bytes(4), bytes(4)]);
    const { body, progress } = limitedRequestBody(source, { maxBytes: 100 });
    const reader = body.getReader();
    await reader.read();
    await reader.cancel();
    expect(progress.state).toBe('cancelled');
    expect(source.stopped).toBe(true);
  });
});

describe('remainderForcesClose', () => {
  test('a body read to its end keeps the connection', () => {
    expect(remainderForcesClose({ state: 'ended', bytesRead: 10 }, undefined)).toBe(false);
  });

  test.each(['over-limit', 'aborted', 'cancelled'] as const)('a %s body closes it', (state) => {
    expect(remainderForcesClose({ state, bytesRead: 0 }, 0)).toBe(true);
  });

  test('a declared remainder up to the drain limit is drained, one byte more closes', () => {
    const limit = STREAMED_BODY_DRAIN_LIMIT_BYTES;
    expect(remainderForcesClose({ state: 'unread', bytesRead: 0 }, limit)).toBe(false);
    expect(remainderForcesClose({ state: 'unread', bytesRead: 0 }, limit + 1)).toBe(true);
    expect(remainderForcesClose({ state: 'reading', bytesRead: 10 }, limit + 10)).toBe(false);
    expect(remainderForcesClose({ state: 'reading', bytesRead: 10 }, limit + 11)).toBe(true);
  });

  test('an unknown remainder — a chunked body — always closes', () => {
    expect(remainderForcesClose({ state: 'unread', bytesRead: 0 }, undefined)).toBe(true);
  });
});

describe('declaredBodyLength', () => {
  test('reads Content-Length', () => {
    expect(declaredBodyLength({ 'content-length': '42' }, false)).toBe(42);
  });
  test('an HTTP/1.1 request with neither header has no body', () => {
    expect(declaredBodyLength({}, false)).toBe(0);
  });
  test('a chunked or HTTP/2 request without Content-Length has an unknown length', () => {
    expect(declaredBodyLength({ 'transfer-encoding': 'chunked' }, false)).toBeUndefined();
    expect(declaredBodyLength({}, true)).toBeUndefined();
  });
  test('a malformed Content-Length is unknown, not zero', () => {
    expect(declaredBodyLength({ 'content-length': 'many' }, false)).toBeUndefined();
    expect(declaredBodyLength({ 'content-length': '-1' }, false)).toBeUndefined();
  });
});

describe('nodeRequestBodySource', () => {
  test('reads in paused mode — the stream is not consumed until asked', async () => {
    const request = new PassThrough({ highWaterMark: 16 });
    const source = nodeRequestBodySource(request);
    request.write(bytes(8));
    request.write(bytes(8));
    request.write(bytes(8));
    // Lets any flowing-mode consumer run; there must be none.
    await Bun.sleep(5);
    // Nothing drained it: the readable side holds no more than its
    // high-water mark, and the rest waits upstream — the backpressure a
    // socket would feel.
    expect(request.readableLength).toBeLessThanOrEqual(16);
    request.end();
    let total = 0;
    for (let chunk = await source.read(); chunk !== null; chunk = await source.read()) total += chunk.byteLength;
    expect(total).toBe(24);
  });

  test('a request closed before its end rejects with RequestBodyAbortedError', async () => {
    const request = new PassThrough();
    const source = nodeRequestBodySource(request);
    const pending = source.read().then(
      () => null,
      (err: unknown) => err,
    );
    request.destroy();
    expect(await pending).toBeInstanceOf(RequestBodyAbortedError);
  });

  test('an erroring request rejects with RequestBodyAbortedError carrying the cause', async () => {
    const request = new PassThrough();
    const source = nodeRequestBodySource(request);
    const pending = source.read().then(
      () => null,
      (err: unknown) => err,
    );
    const cause = new Error('ECONNRESET');
    request.destroy(cause);
    const failure = await pending;
    expect(failure).toBeInstanceOf(RequestBodyAbortedError);
    expect((failure as { cause?: unknown }).cause).toBe(cause);
  });

  test('stop detaches the listeners', () => {
    const request = new PassThrough();
    const source = nodeRequestBodySource(request);
    expect(request.listenerCount('readable')).toBe(1);
    source.stop();
    expect(request.listenerCount('readable')).toBe(0);
    expect(request.listenerCount('close')).toBe(0);
  });
});

describe('webRequestBodySource', () => {
  test('reads chunks and ends', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes(3));
        controller.close();
      },
    });
    const source = webRequestBodySource(stream);
    expect((await source.read())?.byteLength).toBe(3);
    expect(await source.read()).toBeNull();
  });

  test('a failing stream rejects with RequestBodyAbortedError', async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('reset'));
      },
    });
    const failure = await webRequestBodySource(stream)
      .read()
      .then(
        () => null,
        (err: unknown) => err,
      );
    expect(failure).toBeInstanceOf(RequestBodyAbortedError);
  });

  test('stop cancels the stream and further reads end', async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        /* never */
      },
      cancel() {
        cancelled = true;
      },
    });
    const source = webRequestBodySource(stream);
    source.stop();
    // reader.cancel() settles the source's cancel on a later turn.
    await Bun.sleep(1);
    expect(cancelled).toBe(true);
    expect(await source.read()).toBeNull();
  });

  /*
   * #1878: on Deno 2.9 a taken reader is a claim on the connection, so the
   * source touches neither the stream nor its reader before it has to, and the
   * backend decides when a held reader is let go.
   */

  /** A stream that serves `chunks` on demand, recording cancels. */
  function servedStream(chunks: ReadonlyArray<Uint8Array>, ends = true): { stream: ReadableStream<Uint8Array>; cancels: number } {
    const queue = [...chunks];
    const record = { stream: undefined as unknown as ReadableStream<Uint8Array>, cancels: 0 };
    record.stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const next = queue.shift();
          if (next !== undefined) controller.enqueue(next);
          else if (ends) controller.close();
          // otherwise: never ends, like a client that stopped sending
        },
        cancel() {
          record.cancels += 1;
        },
      },
      { highWaterMark: 0 },
    );
    return record;
  }

  test('a getter is asked for the stream on the first read, not before, and only once', async () => {
    let asked = 0;
    const { stream } = servedStream([bytes(2), bytes(3)]);
    const source = webRequestBodySource(() => {
      asked += 1;
      return stream;
    });
    expect(asked).toBe(0);
    expect(source.taken).toBe(false);
    expect((await source.read())?.byteLength).toBe(2);
    expect((await source.read())?.byteLength).toBe(3);
    expect(await source.read()).toBeNull();
    expect(asked).toBe(1);
    expect(source.taken).toBe(true);
  });

  test('a getter that answers null is a body already over, and nothing is taken', async () => {
    const source = webRequestBodySource(() => null);
    expect(await source.read()).toBeNull();
    source.hold();
    expect(source.taken).toBe(false);
    expect(await source.drain(1024, 1_000)).toBe(true);
  });

  test('hold takes the reader without reading, and release cancels it', async () => {
    const served = servedStream([bytes(4)]);
    const source = webRequestBodySource(served.stream);
    source.hold();
    expect(source.taken).toBe(true);
    expect(served.stream.locked).toBe(true);
    source.release();
    await awaitCondition(() => served.cancels === 1, { timeoutMs: 2_000, label: 'the held reader was cancelled' });
  });

  test('stop without a read cancels the stream it was given', async () => {
    const served = servedStream([bytes(4)]);
    webRequestBodySource(served.stream).stop();
    await awaitCondition(() => served.cancels === 1, { timeoutMs: 2_000, label: 'the unread stream was cancelled' });
  });

  test('stop never asks a getter for a stream nobody read', () => {
    let asked = 0;
    webRequestBodySource(() => {
      asked += 1;
      return servedStream([]).stream;
    }).stop();
    expect(asked).toBe(0);
  });

  test('with deferRelease, stop ends the reads and leaves the reader held until release', async () => {
    const served = servedStream([bytes(1), bytes(1)]);
    const source = webRequestBodySource(served.stream, { deferRelease: true });
    expect((await source.read())?.byteLength).toBe(1);
    source.stop();
    expect(await source.read()).toBeNull();
    expect(served.stream.locked).toBe(true);
    expect(served.cancels).toBe(0);
    source.release();
    await awaitCondition(() => served.cancels === 1, { timeoutMs: 2_000, label: 'release cancelled the deferred reader' });
  });

  test('drain reads a body that ends inside both bounds and answers true', async () => {
    const source = webRequestBodySource(servedStream([bytes(100), bytes(100)]).stream);
    expect(await source.drain(1024, 2_000)).toBe(true);
  });

  test('drain answers false once the body runs past maxBytes', async () => {
    const source = webRequestBodySource(servedStream([bytes(600), bytes(600)]).stream);
    expect(await source.drain(1024, 2_000)).toBe(false);
  });

  test('drain answers false when the body does not end within withinMs', async () => {
    const source = webRequestBodySource(servedStream([bytes(10)], false).stream);
    expect(await source.drain(1024, 50)).toBe(false);
  });

  test('drain answers false for a reader already released', async () => {
    const source = webRequestBodySource(servedStream([bytes(10)]).stream);
    source.hold();
    source.release();
    expect(await source.drain(1024, 2_000)).toBe(false);
  });
});

describe('closeNodeConnectionAfterResponse', () => {
  /** A socket double recording what the lingering close does to it. */
  function fakeSocket(): EventEmitter & {
    ended: number;
    destroyed: boolean;
    bytesRead: number;
    destroySoon?: () => void;
    end(): void;
    destroy(): void;
  } {
    const socket = Object.assign(new EventEmitter(), {
      ended: 0,
      destroyed: false,
      bytesRead: 100,
      end(): void {
        socket.ended += 1;
      },
      destroy(): void {
        socket.destroyed = true;
      },
    });
    return socket;
  }

  function fakeResponse(
    headersSent = false,
  ): EventEmitter & { headersSent: boolean; headers: Record<string, string>; setHeader(name: string, value: string): void } {
    const response = Object.assign(new EventEmitter(), {
      headersSent,
      headers: {} as Record<string, string>,
      setHeader(name: string, value: string): void {
        response.headers[name] = value;
      },
    });
    return response;
  }

  test('HTTP/1.1: says close, and takes over destroySoon with a lingering close', async () => {
    const socket = fakeSocket();
    const request = Object.assign(new PassThrough(), { httpVersionMajor: 1, socket });
    request.on('readable', () => {
      /* the paused-mode reader a streamed route leaves behind */
    });
    const response = fakeResponse();
    closeNodeConnectionAfterResponse(request, response);
    expect(response.headers).toEqual({ connection: 'close' });
    expect(typeof socket.destroySoon).toBe('function');

    socket.destroySoon!();
    // Half-closed, not destroyed: the peer still gets to read the answer.
    expect(socket.ended).toBe(1);
    expect(socket.destroyed).toBe(false);
    expect(request.listenerCount('readable')).toBe(0);
    // The resume runs on a later turn — see lingeringClose — and the request
    // then flows, so node:http's own discard can read the rest off the socket.
    // Why later is Node's IncomingMessage, which this double is not; smoke
    // case 64 on Node holds that half.
    await awaitCondition(() => request.readableFlowing === true, { label: 'the request is switched to discarding' });

    socket.emit('end');
    expect(socket.destroyed).toBe(true);
  });

  test('HTTP/1.1: the byte bound destroys a socket whose peer keeps sending', async () => {
    const socket = fakeSocket();
    const request = Object.assign(new PassThrough(), { httpVersionMajor: 1, socket });
    closeNodeConnectionAfterResponse(request, fakeResponse());
    socket.destroySoon!();
    socket.bytesRead += STREAMED_BODY_LINGER_BYTES + 1;
    await awaitCondition(() => socket.destroyed, { label: 'the linger byte bound fires' });
  });

  test('HTTP/1.1 with the headers already out: destroys the socket once the response finished', () => {
    const socket = fakeSocket();
    const request = Object.assign(new PassThrough(), { httpVersionMajor: 1, socket });
    const response = fakeResponse(true);
    closeNodeConnectionAfterResponse(request, response);
    expect(response.headers).toEqual({});
    expect(socket.destroyed).toBe(false);
    response.emit('finish');
    expect(socket.destroyed).toBe(true);
  });

  test('HTTP/2: never sends the forbidden header, closes the stream with NO_ERROR after the response', () => {
    const closes: Array<number | undefined> = [];
    const request = Object.assign(new PassThrough(), {
      httpVersionMajor: 2,
      stream: {
        close: (code?: number) => {
          closes.push(code);
        },
        closed: false,
        destroyed: false,
      },
    });
    const response = fakeResponse();
    closeNodeConnectionAfterResponse(request, response);
    expect(response.headers).toEqual({});
    expect(closes).toEqual([]);
    response.emit('finish');
    expect(closes).toEqual([0]);
  });
});

describe('deferContinueUntilBodyRead', () => {
  function fakeServer(): EventEmitter {
    return new EventEmitter();
  }

  test('holds the 100 back and hands the request on; the first read sends it, once', () => {
    const server = fakeServer();
    const handled: object[] = [];
    server.on('request', (request: object) => {
      handled.push(request);
    });
    deferContinueUntilBodyRead(server as unknown as ContinueServer);
    let continues = 0;
    const request = {};
    server.emit('checkContinue', request, {
      writeContinue: () => {
        continues += 1;
      },
    });
    expect(handled).toEqual([request]);
    expect(continues).toBe(0);
    sendDeferredContinue(request);
    sendDeferredContinue(request);
    expect(continues).toBe(1);
  });

  test("leaves an application's own checkContinue listener alone", () => {
    const server = fakeServer();
    const own = (): void => {
      /* the application decides */
    };
    server.on('checkContinue', own);
    deferContinueUntilBodyRead(server as unknown as ContinueServer);
    expect(server.listeners('checkContinue')).toEqual([own]);
  });

  test('a request that never asked for a 100 sends none', () => {
    expect(() => sendDeferredContinue({})).not.toThrow();
  });
});
