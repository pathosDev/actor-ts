import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import {
  decodeMultipartForm,
  entity,
  multipartParts,
  sanitizeFileName,
  UploadedFile,
  type MultipartPart,
} from '../../../src/http/index.js';
import { HttpError, Status, type HttpRequest, type StreamedHttpRequest } from '../../../src/http/Types.js';

const BOUNDARY = 'xYzBoundary42';
const CONTENT_TYPE = `multipart/form-data; boundary=${BOUNDARY}`;
const encoder = new TextEncoder();

type PartSpec = { name: string; filename?: string; contentType?: string; body: string | Uint8Array; rawDisposition?: string };

function body(parts: ReadonlyArray<PartSpec>, { preamble = '', epilogue = '' } = {}): Uint8Array {
  const chunks: Uint8Array[] = [encoder.encode(preamble)];
  for (const part of parts) {
    const disposition =
      part.rawDisposition
      ?? `form-data; name="${part.name}"${part.filename === undefined ? '' : `; filename="${part.filename}"`}`;
    let head = `--${BOUNDARY}\r\nContent-Disposition: ${disposition}\r\n`;
    if (part.contentType !== undefined) head += `Content-Type: ${part.contentType}\r\n`;
    chunks.push(
      encoder.encode(`${head}\r\n`),
      typeof part.body === 'string' ? encoder.encode(part.body) : part.body,
      encoder.encode('\r\n'),
    );
  }
  chunks.push(encoder.encode(`--${BOUNDARY}--\r\n${epilogue}`));
  return Buffer.concat(chunks);
}

function request(bytes: Uint8Array | null, contentType = CONTENT_TYPE): HttpRequest {
  return { method: 'POST', path: '/', headers: { 'content-type': contentType }, query: {}, params: {}, body: bytes };
}

function streamed(bytes: Uint8Array, chunkSizes: ReadonlyArray<number> = [bytes.byteLength]): StreamedHttpRequest {
  let offset = 0;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const size = Math.max(1, chunkSizes[index++ % chunkSizes.length]!);
      controller.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
  });
  return { method: 'POST', path: '/', headers: { 'content-type': CONTENT_TYPE }, query: {}, params: {}, body: stream };
}

function failureOf(run: () => unknown): HttpError {
  try {
    run();
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error('expected a failure');
}

async function asyncFailureOf(run: () => Promise<unknown>): Promise<HttpError> {
  try {
    await run();
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error('expected a failure');
}

/** Every part of a streamed form, files read whole. */
async function collect(source: StreamedHttpRequest | HttpRequest): Promise<Array<[string, string, string?]>> {
  const out: Array<[string, string, string?]> = [];
  for await (const part of multipartParts(source)) {
    if (part.kind === 'field') out.push([part.name, part.value]);
    else
      out.push([part.name, new TextDecoder().decode(new Uint8Array(await new Response(part.body).arrayBuffer())), part.filename]);
  }
  return out;
}

describe('entity() on a multipart body', () => {
  test('decodes fields and files, repeated names as arrays', () => {
    const form = entity<Record<string, unknown>>(
      request(
        body([
          { name: 'title', body: 'Grüße' },
          { name: 'tag', body: 'a' },
          { name: 'tag', body: 'b' },
          { name: 'doc', filename: 'report.pdf', contentType: 'application/pdf', body: new Uint8Array([0, 1, 2, 13, 10]) },
        ]),
      ),
    );
    expect(form.title).toBe('Grüße');
    expect(form.tag).toEqual(['a', 'b']);
    const doc = form.doc as UploadedFile;
    expect(doc).toBeInstanceOf(UploadedFile);
    expect([doc.filename, doc.contentType, doc.size]).toEqual(['report.pdf', 'application/pdf', 5]);
    expect([...doc.bytes]).toEqual([0, 1, 2, 13, 10]);
  });

  test('ignores a preamble and an epilogue, and accepts a part without a Content-Type', () => {
    const form = decodeMultipartForm(
      request(
        body([{ name: 'f', filename: 'a.bin', body: 'x' }], {
          preamble: 'This is the preamble.\r\n',
          epilogue: 'trailing words',
        }),
      ),
    );
    expect((form.f as UploadedFile).contentType).toBe('application/octet-stream');
  });

  test('a field named __proto__ is a field, not a prototype write', () => {
    const form = decodeMultipartForm(request(body([{ name: '__proto__', body: 'polluted' }])));
    expect(Object.getPrototypeOf(form)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(form, '__proto__')?.value).toBe('polluted');
  });

  test('a filename* in UTF-8 wins over the plain one', () => {
    const form = decodeMultipartForm(
      request(
        body([
          {
            name: 'f',
            rawDisposition: `form-data; name="f"; filename="fallback.txt"; filename*=UTF-8''%E2%82%AC-rate.txt`,
            body: 'x',
          },
        ]),
      ),
    );
    expect((form.f as UploadedFile).filename).toBe('€-rate.txt');
  });

  test('a quoted name may contain a semicolon and an escaped quote', () => {
    const form = decodeMultipartForm(request(body([{ name: '', rawDisposition: 'form-data; name="a;\\"b"', body: 'v' }])));
    expect(form['a;"b']).toBe('v');
  });
});

describe('file names are sanitized', () => {
  test.each([
    ['C:\\fakepath\\photo.jpg', 'photo.jpg'],
    ['../../etc/passwd', 'passwd'],
    ['..', ''],
    ['.', ''],
    ['a\u0000b\nc.txt', 'abc.txt'],
    ['plain.txt', 'plain.txt'],
  ])('%j → %j', (raw, safe) => {
    expect(sanitizeFileName(raw)).toBe(safe);
  });

  test('the decoded form carries the sanitized name', () => {
    const form = decodeMultipartForm(request(body([{ name: 'f', filename: '../../secret.txt', body: 'x' }])));
    expect((form.f as UploadedFile).filename).toBe('secret.txt');
  });
});

describe('caps answer 413', () => {
  test('more parts than maxParts', () => {
    const parts = Array.from({ length: 4 }, (_, i) => ({ name: `f${i}`, body: 'x' }));
    const error = failureOf(() => decodeMultipartForm(request(body(parts)), { maxParts: 3 }));
    expect(error.status).toBe(Status.PayloadTooLarge);
    expect(error.extra).toEqual({ maxParts: 3 });
    expect(() => decodeMultipartForm(request(body(parts.slice(0, 3))), { maxParts: 3 })).not.toThrow();
  });

  test('a field over maxFieldBytes, a file of the same size under maxFileBytes', () => {
    const big = 'x'.repeat(100);
    expect(failureOf(() => decodeMultipartForm(request(body([{ name: 'f', body: big }])), { maxFieldBytes: 99 })).status).toBe(
      Status.PayloadTooLarge,
    );
    const form = decodeMultipartForm(request(body([{ name: 'f', filename: 'a', body: big }])), { maxFieldBytes: 99 });
    expect((form.f as UploadedFile).size).toBe(100);
  });

  test('a file over maxFileBytes', () => {
    const error = failureOf(() =>
      decodeMultipartForm(request(body([{ name: 'f', filename: 'a', body: 'x'.repeat(11) }])), { maxFileBytes: 10 }),
    );
    expect(error.status).toBe(Status.PayloadTooLarge);
    expect(error.extra).toEqual({ maxFileBytes: 10 });
  });

  test('a part header block over maxPartHeaderBytes', () => {
    const longName = 'n'.repeat(200);
    const error = failureOf(() =>
      decodeMultipartForm(request(body([{ name: longName, body: 'x' }])), { maxPartHeaderBytes: 100 }),
    );
    expect(error.status).toBe(Status.PayloadTooLarge);
  });

  test('a header block that never ends is capped, not buffered', () => {
    const endless = encoder.encode(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="f"\r\nX-Pad: ${'p'.repeat(20_000)}`);
    const error = failureOf(() => decodeMultipartForm(request(endless)));
    expect(error.status).toBe(Status.PayloadTooLarge);
  });

  test('a bad cap is the route’s bug, refused before the body is read', () => {
    expect(() => decodeMultipartForm(request(body([])), { maxParts: 0 })).toThrow(/maxParts/);
  });
});

describe('malformed bodies answer 400', () => {
  test.each([
    ['no boundary parameter', 'multipart/form-data', body([{ name: 'a', body: 'x' }])],
    ['a boundary over 70 characters', `multipart/form-data; boundary=${'b'.repeat(71)}`, body([{ name: 'a', body: 'x' }])],
    ['no closing boundary', CONTENT_TYPE, encoder.encode(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="a"\r\n\r\nx`)],
    ['no boundary at all', CONTENT_TYPE, encoder.encode('just some text')],
    ['a part without a name', CONTENT_TYPE, body([{ name: '', rawDisposition: 'form-data', body: 'x' }])],
    ['a part that is not form-data', CONTENT_TYPE, body([{ name: '', rawDisposition: 'attachment; name="a"', body: 'x' }])],
    [
      'text after a boundary',
      CONTENT_TYPE,
      encoder.encode(`--${BOUNDARY}garbage\r\nContent-Disposition: form-data; name="a"\r\n\r\nx\r\n--${BOUNDARY}--`),
    ],
    ['a header line without a colon', CONTENT_TYPE, encoder.encode(`--${BOUNDARY}\r\nno colon here\r\n\r\nx\r\n--${BOUNDARY}--`)],
  ])('%s', (_what, contentType, bytes) => {
    expect(failureOf(() => decodeMultipartForm(request(bytes, contentType))).status).toBe(Status.BadRequest);
  });

  test('an empty body is the usual missing-body 400', () => {
    expect(failureOf(() => entity(request(null))).message).toBe('Missing request body');
  });

  test('a 415 now advertises multipart/form-data among the accepted types', () => {
    const error = failureOf(() => entity(request(encoder.encode('x'), 'application/x-unknown')));
    expect(error.status).toBe(Status.UnsupportedMediaType);
    expect(error.extra?.accepted).toContain('multipart/form-data');
  });
});

describe('multipartParts() over a streamed body', () => {
  const sample = body([
    { name: 'owner', body: 'ada' },
    { name: 'photo', filename: 'cat.jpg', body: 'J'.repeat(5_000) },
    { name: 'note', body: 'after the file' },
  ]);

  test('yields the parts in order, a file as a stream', async () => {
    expect(await collect(streamed(sample, [7]))).toEqual([
      ['owner', 'ada'],
      ['photo', 'J'.repeat(5_000), 'cat.jpg'],
      ['note', 'after the file'],
    ]);
  });

  test('a buffered request is read the same way', async () => {
    expect(await collect(request(sample))).toEqual(await collect(streamed(sample, [13])));
  });

  test('a file left unread is skipped, and a later read of it fails', async () => {
    const seen: string[] = [];
    let skipped: ReadableStream<Uint8Array> | null = null;
    for await (const part of multipartParts(streamed(sample, [64]))) {
      seen.push(part.name);
      if (part.kind === 'file') skipped = part.body;
    }
    expect(seen).toEqual(['owner', 'photo', 'note']);
    await expect(new Response(skipped!).text()).rejects.toThrow(/after the next part was requested/);
  });

  test('a file over maxFileBytes errors its stream with 413, and the iteration too', async () => {
    let readFailure: unknown;
    const iteration = asyncFailureOf(async () => {
      for await (const part of multipartParts(streamed(sample, [100]), { maxFileBytes: 1_000 })) {
        if (part.kind === 'file') {
          try {
            await new Response(part.body).arrayBuffer();
          } catch (e) {
            readFailure = e; // the handler swallows it; the iteration must not carry on regardless
          }
        }
      }
    });
    expect((await iteration).status).toBe(Status.PayloadTooLarge);
    expect((readFailure as HttpError).status).toBe(Status.PayloadTooLarge);
  });

  test('breaking out early cancels the request stream', async () => {
    let cancelled = false;
    const source = streamed(sample, [10]);
    const reader = source.body.getReader();
    const watched = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const part of multipartParts({ ...source, body: watched })) {
      if (part.name === 'owner') break;
    }
    expect(cancelled).toBe(true);
  });

  test('a body cut short rejects the iteration with a 400', async () => {
    const cut = sample.slice(0, sample.byteLength - 20);
    const error = await asyncFailureOf(() => collect(streamed(cut, [9])));
    expect(error.status).toBe(Status.BadRequest);
  });
});

describe('properties', () => {
  const partArbitrary = fc.record({
    name: fc.string({ minLength: 1, maxLength: 8 }).filter((s) => !/["\\\r\n]/.test(s)),
    file: fc.boolean(),
    // Bodies that like to contain pieces of the delimiter.
    body: fc
      .array(fc.constantFrom('a', '-', '\r', '\n', `--${BOUNDARY}`, '\r\n--', BOUNDARY.slice(0, 5)), { maxLength: 12 })
      .map((pieces) => pieces.join(''))
      // A sender picks a boundary its content does not contain; a body holding
      // the delimiter itself is not a valid form, whatever the chunking.  The
      // delimiter has no self-overlap, so excluding it whole is enough.
      .filter((text) => !text.includes(`\r\n--${BOUNDARY}`)),
  });

  test('any chunking of a valid body yields what the buffered decoder reads', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(partArbitrary, { minLength: 1, maxLength: 5 }),
        fc.array(fc.integer({ min: 1, max: 40 }), { minLength: 1, maxLength: 6 }),
        async (parts, chunkSizes) => {
          const bytes = body(
            parts.map((part) => ({ name: part.name, body: part.body, ...(part.file ? { filename: 'f.bin' } : {}) })),
          );
          const streamedParts = await collect(streamed(bytes, chunkSizes));
          expect(streamedParts.map(([name, value]) => [name, value])).toEqual(parts.map((part) => [part.name, part.body]));
        },
      ),
    );
  });

  test('arbitrary bytes are answered with a 400 or a 413, never anything else', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.uint8Array({ maxLength: 300 }),
          fc
            .array(fc.constantFrom(`--${BOUNDARY}`, '\r\n', 'Content-Disposition: form-data; name="a"', 'x', '--', ';', ': '), {
              maxLength: 20,
            })
            .map((pieces) => encoder.encode(pieces.join(''))),
        ),
        (bytes) => {
          try {
            decodeMultipartForm(request(bytes));
          } catch (e) {
            if (!(e instanceof HttpError)) throw e;
            expect<number[]>([Status.BadRequest, Status.PayloadTooLarge]).toContain(e.status);
          }
        },
      ),
    );
  });
});

// Parts typed as the union, so a new kind is a compile error here.
const _exhaustive = (part: MultipartPart): string => (part.kind === 'field' ? part.value : part.filename);
void _exhaustive;
