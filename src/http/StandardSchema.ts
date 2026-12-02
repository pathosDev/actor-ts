import { MAX_VALIDATION_ISSUES } from './Constants.js';
import { HttpError, Status } from './Types.js';

/**
 * [Standard Schema v1](https://standardschema.dev), structurally (#693).
 *
 * The interface zod, valibot, arktype and the rest implement, written out here
 * rather than imported so that validating a request costs no dependency: any
 * value carrying a `~standard` property of this shape is a schema to
 * `entity()`, `queryParam()` and `pathParam()`, whichever library built it.
 * Mirrors the specification's names, so it reads against the published text.
 */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaV1Properties<Input, Output>;
}

/** The `~standard` property of a {@link StandardSchemaV1}. */
export interface StandardSchemaV1Properties<Input = unknown, Output = Input> {
  readonly version: 1;
  readonly vendor: string;
  /** Validate `value`; a library may answer asynchronously, so callers await it. */
  validate(value: unknown): StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>;
  /** Carried for type inference only — never read at runtime. */
  readonly types?: StandardSchemaV1Types<Input, Output> | undefined;
}

export type StandardSchemaV1Types<Input = unknown, Output = Input> = {
  readonly input: Input;
  readonly output: Output;
};

export type StandardSchemaV1Result<Output> = StandardSchemaV1Success<Output> | StandardSchemaV1Failure;

export type StandardSchemaV1Success<Output> = {
  readonly value: Output;
  readonly issues?: undefined;
};

export type StandardSchemaV1Failure = {
  readonly issues: ReadonlyArray<StandardSchemaV1Issue>;
};

export type StandardSchemaV1Issue = {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | StandardSchemaV1PathSegment> | undefined;
};

export type StandardSchemaV1PathSegment = {
  readonly key: PropertyKey;
};

/** The value a schema produces once it accepted its input. */
export type InferSchemaOutput<S extends StandardSchemaV1> = NonNullable<S['~standard']['types']>['output'];

/**
 * One rejected field, as a 400 carries it: where, as a list of keys from the
 * root of the validated value, and the schema library's message.
 */
export type ValidationIssue = {
  readonly path: ReadonlyArray<string | number>;
  readonly message: string;
};

/** True when `candidate` carries a Standard Schema v1 `~standard` property. */
export function isStandardSchema(candidate: unknown): candidate is StandardSchemaV1 {
  if (typeof candidate !== 'object' && typeof candidate !== 'function') return false;
  if (candidate === null) return false;
  const properties = (candidate as { '~standard'?: unknown })['~standard'];
  return (
    typeof properties === 'object'
    && properties !== null
    && (properties as { version?: unknown }).version === 1
    && typeof (properties as { validate?: unknown }).validate === 'function'
  );
}

/**
 * Run `schema` over `value`, answering its output or throwing a 400 that names
 * `subject` and lists what the schema rejected.
 *
 * `prefix` is prepended to every issue's path, so a query or path parameter's
 * issues say which parameter they are about.  A schema that throws, rather
 * than reporting issues, is the route's bug and propagates as it is — a 500,
 * not the client's 400.
 *
 * The list is capped at {@link MAX_VALIDATION_ISSUES}, with the remainder
 * counted in `issuesOmitted`: a schema over an array reports one issue per bad
 * element, so the body a client sends would otherwise decide how large the
 * error response grows.
 */
export async function validateAgainstSchema<S extends StandardSchemaV1>(
  schema: S,
  value: unknown,
  subject: string,
  prefix: ReadonlyArray<string | number> = [],
): Promise<InferSchemaOutput<S>> {
  if (!isStandardSchema(schema)) {
    throw new TypeError(`${subject}: the schema is not a Standard Schema v1 value (no "~standard" with version 1 and validate)`);
  }
  const result = await schema['~standard'].validate(value);
  if (result.issues === undefined) return result.value as InferSchemaOutput<S>;
  const issues = result.issues.slice(0, MAX_VALIDATION_ISSUES).map((issue) => issueOf(issue, prefix));
  const omitted = result.issues.length - issues.length;
  throw new HttpError(Status.BadRequest, `Invalid ${subject}`, {
    issues,
    ...(omitted > 0 ? { issuesOmitted: omitted } : {}),
  });
}

function issueOf(issue: StandardSchemaV1Issue, prefix: ReadonlyArray<string | number>): ValidationIssue {
  const path = [...prefix];
  for (const segment of issue.path ?? []) {
    const key = typeof segment === 'object' && segment !== null ? segment.key : segment;
    path.push(typeof key === 'number' ? key : String(key));
  }
  return { path, message: String(issue.message) };
}
