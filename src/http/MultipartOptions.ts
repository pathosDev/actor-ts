/**
 * Options for reading a `multipart/form-data` body (#807) — the caps a parser
 * of untrusted input needs, one per way such a body can grow.
 *
 * There is no total-size cap here on purpose: the whole body is already capped
 * by the route — the server's body limit for `entity()`, `streamedBody()`'s
 * `maxBytes` for `multipartParts()` — and a second total would only be a
 * second number to keep in step with it.
 */
import { OptionsBuilder } from '../util/OptionsBuilder.js';
import { OptionsValidator } from '../util/OptionsValidator.js';

/**
 * Most parts one body may carry, fields and files together.  Each part costs
 * a header parse and an entry in the decoded form, so the count is bounded
 * independently of the bytes.
 */
export const DEFAULT_MULTIPART_MAX_PARTS = 100;

/**
 * Largest value one text field may have.  A field is held in memory whole,
 * as a string, so it is capped well below a file: 64 KiB is more than any form
 * input a person types.
 */
export const DEFAULT_MULTIPART_MAX_FIELD_BYTES = 64 * 1024;

/**
 * Largest file one part may carry — the same 64 MiB a `streamedBody()` route
 * admits by default, so a single upload is bounded however the route's own
 * cap was raised.
 */
export const DEFAULT_MULTIPART_MAX_FILE_BYTES = 64 * 1024 * 1024;

/**
 * Largest header block one part may have.  Two or three short headers is the
 * norm; 8 KiB leaves room for a long file name and stops a part that never
 * ends its headers.
 */
export const DEFAULT_MULTIPART_MAX_PART_HEADER_BYTES = 8 * 1024;

export type MultipartOptionsType = {
  /** Most parts, fields and files together.  Over it: 413.  Default {@link DEFAULT_MULTIPART_MAX_PARTS}. */
  readonly maxParts?: number;
  /** Largest text field value, in bytes.  Over it: 413.  Default {@link DEFAULT_MULTIPART_MAX_FIELD_BYTES}. */
  readonly maxFieldBytes?: number;
  /** Largest file, in bytes.  Over it: 413.  Default {@link DEFAULT_MULTIPART_MAX_FILE_BYTES}. */
  readonly maxFileBytes?: number;
  /** Largest header block of one part, in bytes.  Over it: 413.  Default {@link DEFAULT_MULTIPART_MAX_PART_HEADER_BYTES}. */
  readonly maxPartHeaderBytes?: number;
};

export class MultipartOptionsBuilder extends OptionsBuilder<MultipartOptionsType> {
  /** Start a fresh builder.  Equivalent to `new MultipartOptionsBuilder()`. */
  static create(): MultipartOptionsBuilder {
    return new MultipartOptionsBuilder();
  }

  withMaxParts(maxParts: number): this {
    return this.set('maxParts', maxParts);
  }

  withMaxFieldBytes(maxFieldBytes: number): this {
    return this.set('maxFieldBytes', maxFieldBytes);
  }

  withMaxFileBytes(maxFileBytes: number): this {
    return this.set('maxFileBytes', maxFileBytes);
  }

  withMaxPartHeaderBytes(maxPartHeaderBytes: number): this {
    return this.set('maxPartHeaderBytes', maxPartHeaderBytes);
  }
}

/** Accepted input: the builder or a plain object. */
export type MultipartOptions = MultipartOptionsBuilder | Partial<MultipartOptionsType>;
export const MultipartOptions = MultipartOptionsBuilder;

export class MultipartOptionsValidator extends OptionsValidator<MultipartOptionsType> {
  constructor() {
    super('MultipartOptions');
  }

  protected rules(): void {
    this.positiveInt('maxParts');
    this.positiveInt('maxFieldBytes');
    this.positiveInt('maxFileBytes');
    this.positiveInt('maxPartHeaderBytes');
  }
}
