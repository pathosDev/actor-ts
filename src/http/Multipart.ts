/**
 * `multipart/form-data` (RFC 7578) for the marshalling layer (#807).
 *
 * One parser, two ways to read with it:
 *
 * - `entity(request)` on a buffered route decodes the whole body into a form
 *   object — text fields as strings, files as {@link UploadedFile}.  The body
 *   is in memory already, under the server's body cap, so nothing more is
 *   held than the route already holds.
 * - {@link multipartParts} on a `streamedBody()` route yields the parts one at
 *   a time, a file's bytes as a `ReadableStream`, pulled from the request as
 *   the handler reads them — an upload of any size in constant memory.
 *
 * Everything here works on bytes the backend handed over, so it behaves the
 * same on Fastify, Express and Hono.
 */
import { Buffer } from 'node:buffer';
import {
  DEFAULT_MULTIPART_MAX_FIELD_BYTES,
  DEFAULT_MULTIPART_MAX_FILE_BYTES,
  DEFAULT_MULTIPART_MAX_PART_HEADER_BYTES,
  DEFAULT_MULTIPART_MAX_PARTS,
  MultipartOptionsValidator,
  type MultipartOptions,
  type MultipartOptionsType,
} from './MultipartOptions.js';
import { MULTIPART_MAX_DELIMITER_LINE_BYTES } from './Constants.js';
import { HttpError, Status, type HttpRequest, type StreamedHttpRequest } from './Types.js';

/** A file a buffered `multipart/form-data` body carried, held in memory. */
export class UploadedFile {
  constructor(
    /** The client's file name with any directory part removed — see {@link sanitizeFileName}. */
    readonly filename: string,
    /** The part's own `Content-Type`; `application/octet-stream` when it named none. */
    readonly contentType: string,
    readonly bytes: Uint8Array,
  ) {}

  get size(): number {
    return this.bytes.byteLength;
  }

  /** The bytes decoded as UTF-8. */
  text(): string {
    return new TextDecoder().decode(this.bytes);
  }
}

/** The decoded form: each field name to its value, or to all of them when it repeats. */
export type MultipartForm = Record<string, MultipartValue | MultipartValue[]>;
export type MultipartValue = string | UploadedFile;

/** A text field of a streamed form. */
export type FieldPart = {
  readonly kind: 'field';
  readonly name: string;
  readonly value: string;
};

/**
 * A file of a streamed form.  `body` has to be read — or cancelled — before
 * the next part is asked for: the parts arrive one after another on one
 * request stream, so moving on discards what was left of this one, and a
 * read of it afterwards fails.
 */
export type FilePart = {
  readonly kind: 'file';
  readonly name: string;
  readonly filename: string;
  readonly contentType: string;
  readonly body: ReadableStream<Uint8Array>;
};

export type MultipartPart = FieldPart | FilePart;

/** The resolved caps, every one set. */
type MultipartLimits = Required<MultipartOptionsType>;

/** True when `request` declares a `multipart/form-data` body. */
export function isMultipartRequest(request: Pick<HttpRequest, 'headers'>): boolean {
  return mediaTypeOf(request.headers['content-type']) === 'multipart/form-data';
}

/**
 * Decode a buffered `multipart/form-data` body.  `entity()` calls this for a
 * request of that type; call it directly for the form without content-type
 * negotiation.  Malformed bodies are a 400, a breached cap a 413.
 */
export function decodeMultipartForm(request: HttpRequest, options: MultipartOptions = {}): MultipartForm {
  const limits = resolveLimits(options);
  if (request.body === null || request.body.byteLength === 0) {
    throw new HttpError(Status.BadRequest, 'Missing request body');
  }
  const parser = new MultipartParser(boundaryOf(request.headers['content-type']), limits);
  const events = [...parser.feed(request.body), ...parser.finish()];
  const form: MultipartForm = {};
  let current: { readonly descriptor: PartDescriptor; readonly chunks: Uint8Array[]; size: number } | null = null;
  for (const event of events) {
    if (event.kind === 'part-start') {
      current = { descriptor: describePart(event.headers), chunks: [], size: 0 };
    } else if (event.kind === 'part-data') {
      if (current === null) throw new Error('multipart: data outside a part');
      current.size += event.bytes.byteLength;
      enforcePartSize(current.descriptor, current.size, limits);
      current.chunks.push(event.bytes);
    } else if (event.kind === 'part-end') {
      if (current === null) throw new Error('multipart: a part ended that never started');
      const bytes = concatenate(current.chunks, current.size);
      const { descriptor } = current;
      const value: MultipartValue =
        descriptor.filename === undefined
          ? decodeText(bytes)
          : new UploadedFile(descriptor.filename, descriptor.contentType ?? 'application/octet-stream', bytes);
      addField(form, descriptor.name, value);
      current = null;
    }
  }
  return form;
}

/**
 * The parts of a streamed `multipart/form-data` body, one at a time, for a
 * `streamedBody()` route:
 *
 * ```ts
 * put(streamedBody(async (request) => {
 *   for await (const part of multipartParts(request)) {
 *     if (part.kind === 'file') await save(part.filename, part.body);
 *   }
 *   return complete(Status.Created);
 * }))
 * ```
 *
 * A text field arrives whole, capped at `maxFieldBytes`; a file arrives as a
 * stream that errors with a 413 once it passes `maxFileBytes`.  The request
 * stream is read only as fast as the handler reads the parts.  A malformed
 * body rejects the iteration with a 400.  A buffered request — one whose
 * `body` is bytes — is accepted too, and read the same way.
 */
export async function* multipartParts(
  request: HttpRequest | StreamedHttpRequest,
  options: MultipartOptions = {},
): AsyncGenerator<MultipartPart, void, undefined> {
  const limits = resolveLimits(options);
  const parser = new MultipartParser(boundaryOf(request.headers['content-type']), limits);
  const source = new EventSource(parser, request.body);
  try {
    while (true) {
      const event = await source.next();
      if (event.kind === 'done') return;
      if (event.kind !== 'part-start') throw new Error(`multipart: ${event.kind} outside a part`);
      const descriptor = describePart(event.headers);
      if (descriptor.filename === undefined) {
        yield { kind: 'field', name: descriptor.name, value: await source.readField(descriptor, limits) };
        continue;
      }
      const file = source.openFile(descriptor, limits);
      yield {
        kind: 'file',
        name: descriptor.name,
        filename: descriptor.filename,
        contentType: descriptor.contentType ?? 'application/octet-stream',
        body: file,
      };
      // The handler moved on: whatever of this file it left unread is skipped,
      // and its stream fails a later read instead of answering another part's bytes.
      await source.skipRestOfPart();
    }
  } finally {
    await source.release();
  }
}

/**
 * The file name a part declared, made safe to use as one: the directory part
 * removed (both separators — a Windows client sends `C:\Users\…\photo.jpg`),
 * control characters dropped, and `.` / `..` refused as names.  An empty
 * result means the client sent no usable name.
 */
export function sanitizeFileName(raw: string): string {
  const base = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1);
  const visible = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return visible === '.' || visible === '..' ? '' : visible;
}

/* -------------------------------- Parsing --------------------------------- */

type PartStartEvent = { readonly kind: 'part-start'; readonly headers: ReadonlyMap<string, string> };
type PartDataEvent = { readonly kind: 'part-data'; readonly bytes: Uint8Array };
type PartEndEvent = { readonly kind: 'part-end' };
type DoneEvent = { readonly kind: 'done' };
type ParserEvent = PartStartEvent | PartDataEvent | PartEndEvent | DoneEvent;

type ParserState = 'preamble' | 'after-delimiter' | 'headers' | 'body' | 'epilogue';

const CRLF = new Uint8Array([13, 10]);
const HEADER_END = new Uint8Array([13, 10, 13, 10]);

/**
 * The body as a sequence of part boundaries, fed in chunks of any size.
 *
 * Synchronous and push-driven, so the buffered decoder can run it over one
 * chunk and the streamed one over each chunk as it is pulled.  It holds at
 * most one chunk plus a delimiter's length: body bytes are handed out as soon
 * as they cannot be the start of the next delimiter.  It knows nothing of
 * fields and files — the per-part caps that depend on which one a part is are
 * the reader's — only of the part count and the header block, which it is the
 * one to see.
 */
class MultipartParser {
  private state: ParserState = 'preamble';
  /**
   * Starts as CRLF, so the first `--boundary` — which needs no CRLF before it
   * — is found by the same search as every later one.
   */
  private pending: Uint8Array = CRLF;
  private parts = 0;
  private readonly delimiter: Uint8Array;

  constructor(
    boundary: string,
    private readonly limits: MultipartLimits,
  ) {
    this.delimiter = new TextEncoder().encode(`\r\n--${boundary}`);
  }

  feed(chunk: Uint8Array): ParserEvent[] {
    this.pending = this.pending.byteLength === 0 ? chunk : concatenate([this.pending, chunk]);
    const events: ParserEvent[] = [];
    while (this.step(events)) {
      /* each step consumes input or waits for more */
    }
    return events;
  }

  /** The end of the body: refused unless the closing boundary was seen. */
  finish(): ParserEvent[] {
    if (this.state !== 'epilogue') {
      throw new HttpError(Status.BadRequest, 'Malformed multipart body: it ended before its closing boundary');
    }
    return [];
  }

  /** One transition; false when it needs more input. */
  private step(events: ParserEvent[]): boolean {
    switch (this.state) {
      case 'preamble':
        return this.onPreamble();
      case 'after-delimiter':
        return this.onAfterDelimiter(events);
      case 'headers':
        return this.onHeaders(events);
      case 'body':
        return this.onBody(events);
      case 'epilogue':
        this.pending = new Uint8Array(0);
        return false;
      default: {
        const never: never = this.state;
        return never;
      }
    }
  }

  private onPreamble(): boolean {
    const at = indexOf(this.pending, this.delimiter);
    if (at < 0) {
      // Whatever came before the first boundary is discarded, keeping only
      // what could still be its beginning.
      this.pending = this.pending.subarray(Math.max(0, this.pending.byteLength - this.delimiter.byteLength + 1));
      return false;
    }
    this.pending = this.pending.subarray(at + this.delimiter.byteLength);
    this.state = 'after-delimiter';
    return true;
  }

  private onAfterDelimiter(events: ParserEvent[]): boolean {
    if (this.pending.byteLength >= 2 && this.pending[0] === 45 && this.pending[1] === 45) {
      this.state = 'epilogue';
      events.push({ kind: 'done' });
      return true;
    }
    const lineEnd = indexOf(this.pending, CRLF);
    if (lineEnd < 0) {
      if (this.pending.byteLength > MULTIPART_MAX_DELIMITER_LINE_BYTES) {
        throw new HttpError(Status.BadRequest, 'Malformed multipart body: no line break after a boundary');
      }
      return false;
    }
    // Only transport padding — spaces and tabs — may stand between a boundary and its line break.
    for (let i = 0; i < lineEnd; i++) {
      if (this.pending[i] !== 32 && this.pending[i] !== 9) {
        throw new HttpError(Status.BadRequest, 'Malformed multipart body: text after a boundary');
      }
    }
    this.parts++;
    if (this.parts > this.limits.maxParts) {
      throw new HttpError(Status.PayloadTooLarge, `multipart body has more than ${this.limits.maxParts} parts`, {
        maxParts: this.limits.maxParts,
      });
    }
    this.pending = this.pending.subarray(lineEnd + 2);
    this.state = 'headers';
    return true;
  }

  private onHeaders(events: ParserEvent[]): boolean {
    // A part may have no headers at all: its body then starts right here.
    const empty = this.pending.byteLength >= 2 && this.pending[0] === 13 && this.pending[1] === 10;
    const at = empty ? -2 : indexOf(this.pending, HEADER_END);
    const blockBytes = empty ? 0 : at < 0 ? this.pending.byteLength : at;
    if (blockBytes > this.limits.maxPartHeaderBytes) {
      throw new HttpError(
        Status.PayloadTooLarge,
        `a multipart part has more than ${this.limits.maxPartHeaderBytes} header bytes`,
        {
          maxPartHeaderBytes: this.limits.maxPartHeaderBytes,
        },
      );
    }
    if (at < 0 && !empty) return false;
    const block = empty ? '' : decodeText(this.pending.subarray(0, at));
    this.pending = this.pending.subarray(empty ? 2 : at + 4);
    events.push({ kind: 'part-start', headers: parseHeaderBlock(block) });
    this.state = 'body';
    return true;
  }

  private onBody(events: ParserEvent[]): boolean {
    const at = indexOf(this.pending, this.delimiter);
    if (at < 0) {
      // Hand out everything that cannot be the start of the delimiter.
      const safe = this.pending.byteLength - this.delimiter.byteLength + 1;
      if (safe > 0) {
        events.push({ kind: 'part-data', bytes: this.pending.slice(0, safe) });
        this.pending = this.pending.subarray(safe);
      }
      return false;
    }
    if (at > 0) events.push({ kind: 'part-data', bytes: this.pending.slice(0, at) });
    events.push({ kind: 'part-end' });
    this.pending = this.pending.subarray(at + this.delimiter.byteLength);
    this.state = 'after-delimiter';
    return true;
  }
}

/* --------------------------- Streamed reading ----------------------------- */

/**
 * The parser's events over a body that arrives in chunks: the next chunk is
 * pulled only when every event of the last one was taken.  Calls are chained,
 * so a file stream's read and the generator moving on never interleave.
 */
class EventSource {
  private readonly queue: ParserEvent[] = [];
  private readonly reader: ReadableStreamDefaultReader<Uint8Array> | null;
  private bytes: Uint8Array | null;
  private chain: Promise<unknown> = Promise.resolve();
  private finished = false;
  /** The part being read: whether its end was taken, and the file stream reading it, if one is. */
  private partOpen = false;
  private openFileController: ReadableStreamDefaultController<Uint8Array> | null = null;
  private failure: unknown = undefined;

  constructor(
    private readonly parser: MultipartParser,
    body: Uint8Array | ReadableStream<Uint8Array> | null,
  ) {
    if (body === null) throw new HttpError(Status.BadRequest, 'Missing request body');
    this.reader = body instanceof Uint8Array ? null : body.getReader();
    this.bytes = body instanceof Uint8Array ? body : null;
  }

  next(): Promise<ParserEvent> {
    const result = this.chain.then(() => this.take());
    this.chain = result.catch(() => undefined);
    return result;
  }

  async readField(descriptor: PartDescriptor, limits: MultipartLimits): Promise<string> {
    this.partOpen = true;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (let event = await this.next(); event.kind !== 'part-end'; event = await this.next()) {
      if (event.kind !== 'part-data') throw new Error(`multipart: ${event.kind} inside a part`);
      size += event.bytes.byteLength;
      enforcePartSize(descriptor, size, limits);
      chunks.push(event.bytes);
    }
    this.partOpen = false;
    return decodeText(concatenate(chunks, size));
  }

  openFile(descriptor: PartDescriptor, limits: MultipartLimits): ReadableStream<Uint8Array> {
    this.partOpen = true;
    let size = 0;
    return new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.openFileController = controller;
        },
        pull: async (controller) => {
          if (!this.partOpen || this.openFileController !== controller) {
            controller.error(new Error('multipart: this file was read after the next part was requested'));
            return;
          }
          try {
            const event = await this.next();
            if (event.kind === 'part-end') {
              this.partOpen = false;
              this.openFileController = null;
              controller.close();
              return;
            }
            if (event.kind !== 'part-data') throw new Error(`multipart: ${event.kind} inside a part`);
            size += event.bytes.byteLength;
            enforcePartSize(descriptor, size, limits);
            controller.enqueue(event.bytes);
          } catch (error) {
            // The handler sees it on its read; the iteration sees it when the
            // handler asks for the next part, so a caught read does not let the
            // upload carry on past the breach.
            this.failure = error;
            this.openFileController = null;
            controller.error(error);
          }
        },
        cancel: () => {
          this.openFileController = null;
        },
        // One chunk at a time: the request is read as fast as the file is.
      },
      { highWaterMark: 0 },
    );
  }

  /** Skip what remains of the current part, failing any stream still reading it. */
  async skipRestOfPart(): Promise<void> {
    if (this.failure !== undefined) throw this.failure;
    const controller = this.openFileController;
    this.openFileController = null;
    if (controller !== null) {
      try {
        controller.error(new Error('multipart: this file was read after the next part was requested'));
      } catch {
        /* already closed or errored */
      }
    }
    while (this.partOpen) {
      const event = await this.next();
      if (event.kind === 'part-end') this.partOpen = false;
      else if (event.kind !== 'part-data') throw new Error(`multipart: ${event.kind} inside a part`);
    }
  }

  async release(): Promise<void> {
    if (this.reader !== null && !this.finished) {
      // Stopped early — a break, an error: the rest of the request is not wanted.
      await this.reader.cancel().catch(() => undefined);
    }
  }

  private async take(): Promise<ParserEvent> {
    while (this.queue.length === 0) {
      if (this.finished) throw new HttpError(Status.BadRequest, 'Malformed multipart body: read past its end');
      const chunk = await this.pull();
      if (chunk === null) {
        this.finished = true;
        this.queue.push(...this.parser.finish());
        // finish() throws unless the closing boundary — and with it `done` — was already queued.
        if (this.queue.length === 0) throw new HttpError(Status.BadRequest, 'Malformed multipart body: read past its end');
      } else {
        this.queue.push(...this.parser.feed(chunk));
      }
    }
    const event = this.queue.shift()!;
    if (event.kind === 'done') this.finished = true;
    return event;
  }

  private async pull(): Promise<Uint8Array | null> {
    if (this.reader === null) {
      const bytes = this.bytes;
      this.bytes = null;
      return bytes;
    }
    const { done, value } = await this.reader.read();
    return done ? null : value;
  }
}

/* -------------------------------- Helpers --------------------------------- */

type PartDescriptor = {
  readonly name: string;
  /** Present for a file part, sanitized; absent for a text field. */
  readonly filename?: string;
  readonly contentType?: string;
};

function resolveLimits(options: MultipartOptions): MultipartLimits {
  const settings = options as MultipartOptionsType;
  new MultipartOptionsValidator().validate(settings);
  return {
    maxParts: settings.maxParts ?? DEFAULT_MULTIPART_MAX_PARTS,
    maxFieldBytes: settings.maxFieldBytes ?? DEFAULT_MULTIPART_MAX_FIELD_BYTES,
    maxFileBytes: settings.maxFileBytes ?? DEFAULT_MULTIPART_MAX_FILE_BYTES,
    maxPartHeaderBytes: settings.maxPartHeaderBytes ?? DEFAULT_MULTIPART_MAX_PART_HEADER_BYTES,
  };
}

function enforcePartSize(descriptor: PartDescriptor, size: number, limits: MultipartLimits): void {
  const isFile = descriptor.filename !== undefined;
  const cap = isFile ? limits.maxFileBytes : limits.maxFieldBytes;
  if (size <= cap) return;
  const what = isFile ? `file "${descriptor.name}"` : `field "${descriptor.name}"`;
  throw new HttpError(
    Status.PayloadTooLarge,
    `multipart ${what} exceeds ${cap} bytes`,
    isFile ? { maxFileBytes: cap } : { maxFieldBytes: cap },
  );
}

function mediaTypeOf(contentType: string | undefined): string {
  return (contentType ?? '').split(';')[0]!.trim().toLowerCase();
}

/**
 * The `boundary` parameter of a multipart Content-Type: 1 to 70 characters
 * (RFC 2046), quoted or not.  Anything else is a 400 — there is no reading a
 * body whose delimiter is unknown.
 */
function boundaryOf(contentType: string | undefined): string {
  if (mediaTypeOf(contentType) !== 'multipart/form-data') {
    throw new HttpError(Status.UnsupportedMediaType, 'Expected a multipart/form-data body');
  }
  const boundary = parameterOf(contentType ?? '', 'boundary');
  if (boundary === undefined || boundary.length === 0 || boundary.length > 70) {
    throw new HttpError(Status.BadRequest, 'Malformed multipart body: the Content-Type names no valid boundary');
  }
  return boundary;
}

function parseHeaderBlock(block: string): ReadonlyMap<string, string> {
  const headers = new Map<string, string>();
  if (block === '') return headers;
  for (const line of block.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) throw new HttpError(Status.BadRequest, 'Malformed multipart body: a part header has no name');
    headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return headers;
}

function describePart(headers: ReadonlyMap<string, string>): PartDescriptor {
  const disposition = headers.get('content-disposition');
  if (disposition === undefined || disposition.split(';')[0]!.trim().toLowerCase() !== 'form-data') {
    throw new HttpError(Status.BadRequest, 'Malformed multipart body: a part is not form-data');
  }
  const name = parameterOf(disposition, 'name');
  if (name === undefined || name === '') {
    throw new HttpError(Status.BadRequest, 'Malformed multipart body: a part has no name');
  }
  const extended = parameterOf(disposition, 'filename*');
  const plain = parameterOf(disposition, 'filename');
  const declared = extended === undefined ? plain : (decodeExtendedValue(extended) ?? plain);
  const contentType = headers.get('content-type');
  return {
    name,
    ...(declared === undefined ? {} : { filename: sanitizeFileName(declared) }),
    ...(contentType === undefined ? {} : { contentType }),
  };
}

/**
 * One parameter of a header value — `name="a b"; filename=x` — by its
 * case-insensitive name, unquoted.  Quoted strings may hold `;` and escaped
 * quotes.
 */
function parameterOf(value: string, wanted: string): string | undefined {
  let i = value.indexOf(';');
  while (i >= 0 && i < value.length) {
    i++;
    while (value[i] === ' ' || value[i] === '\t') i++;
    const equals = value.indexOf('=', i);
    if (equals < 0) return undefined;
    const name = value.slice(i, equals).trim().toLowerCase();
    let j = equals + 1;
    let parsed = '';
    if (value[j] === '"') {
      j++;
      while (j < value.length && value[j] !== '"') {
        if (value[j] === '\\' && j + 1 < value.length) j++;
        parsed += value[j];
        j++;
      }
      j++;
      const next = value.indexOf(';', j);
      i = next;
    } else {
      const next = value.indexOf(';', j);
      parsed = value.slice(j, next < 0 ? value.length : next).trim();
      i = next;
    }
    if (name === wanted) return parsed;
  }
  return undefined;
}

/** An RFC 8187 `charset'language'percent-encoded` value, decoded; undefined when it is not one. */
function decodeExtendedValue(value: string): string | undefined {
  const match = /^([^']*)'[^']*'(.*)$/.exec(value);
  if (match === null || match[1]!.toLowerCase() !== 'utf-8') return undefined;
  try {
    return decodeURIComponent(match[2]!);
  } catch {
    return undefined;
  }
}

function addField(form: MultipartForm, name: string, value: MultipartValue): void {
  const existing = Object.hasOwn(form, name) ? form[name] : undefined;
  const next = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value];
  // defineProperty, not assignment: a field named `__proto__` is a field like
  // any other, never a write to the form's prototype.
  Object.defineProperty(form, name, { value: next, enumerable: true, writable: true, configurable: true });
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function indexOf(haystack: Uint8Array, needle: Uint8Array): number {
  return Buffer.from(haystack.buffer, haystack.byteOffset, haystack.byteLength).indexOf(needle);
}

function concatenate(chunks: ReadonlyArray<Uint8Array>, size?: number): Uint8Array {
  const total = size ?? chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
