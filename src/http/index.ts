export { HttpExtension, HttpExtensionId } from './HttpExtension.js';
export type { ServerBuilder } from './HttpExtension.js';

export {
  concat,
  complete,
  completeJson,
  completeText,
  compile,
  defaultErrorResponse,
  del,
  fallback,
  get,
  handleErrors,
  head,
  options,
  patch,
  path,
  pathParam,
  pathPrefix,
  post,
  put,
  queryParam,
  redirect,
  redirectExternal,
  reject,
  withMiddleware,
} from './Route.js';
export type {
  CompiledRoute,
  CompiledWebsocketRoute,
  CompiledFallback,
  CompiledEndpoint,
  ExceptionHandler,
  Middleware,
  Route,
  WebsocketConnectHandler,
} from './Route.js';

// Auth + IP-allowlist middleware (#312) and the security-header suite
// (#353).  Exported from `./middleware/index.js`; the barrel re-exports.
export {
  BearerTokenAuth,
  IpAllowlist,
  DEFAULT_FORWARDED_HEADER,
  IpAllowlistOptions,
  IpAllowlistOptionsBuilder,
  IpAllowlistOptionsValidator,
  clientIpResolver,
  resolveClientIp,
  strictTransportSecurity,
  hsts,
  HstsOptions,
  HstsOptionsBuilder,
  HstsOptionsValidator,
  contentSecurityPolicy,
  CspOptions,
  CspOptionsBuilder,
  securityHeaders,
  SecurityHeadersOptions,
  SecurityHeadersOptionsBuilder,
  cors,
  CorsOptions,
  CorsOptionsBuilder,
  CorsOptionsValidator,
  csrfProtection,
  requireSameOrigin,
  readCsrfToken,
  CsrfOptions,
  CsrfOptionsBuilder,
  CsrfOptionsValidator,
  DEFAULT_CSRF_COOKIE_NAME,
  SameOriginOptions,
  SameOriginOptionsBuilder,
  SameOriginOptionsValidator,
  requestId,
  requestIdOf,
  requestIdOfError,
  DEFAULT_REQUEST_ID_HEADER,
  RequestIdOptions,
  RequestIdOptionsBuilder,
  BasicAuth,
  BasicAuthOptions,
  BasicAuthOptionsBuilder,
  requestTimeout,
  TimeoutOptions,
  TimeoutOptionsBuilder,
  TimeoutOptionsValidator,
  JwtAuth,
  jwtClaimsOf,
  JwtAuthOptions,
  JwtAuthOptionsBuilder,
  JwtAuthOptionsValidator,
} from './middleware/index.js';
export type {
  BearerTokenAuthOptions,
  IpAllowlistOptionsType,
  ClientIpResolver,
  HstsOptionsType,
  CspOptionsType,
  CspDirectives,
  SecurityHeadersOptionsType,
  CorsOptionsType,
  CorsOrigin,
  CsrfOptionsType,
  CsrfCookieOptions,
  OriginScheme,
  SameOriginOptionsType,
  RequestIdOptionsType,
  RequestIdCorrelation,
  BasicAuthOptionsType,
  TimeoutOptionsType,
  JwtClaims,
  JwtAlgorithm,
  JwtAuthOptionsType,
  JwtPublicJwk,
  JwtPublicKey,
  JwtSecret,
} from './middleware/index.js';

export { entity, marshal, pickRequestSerializer, pickResponseSerializer } from './Marshalling.js';
export { isStandardSchema, validateAgainstSchema } from './StandardSchema.js';
export type {
  InferSchemaOutput,
  StandardSchemaV1,
  StandardSchemaV1Failure,
  StandardSchemaV1Issue,
  StandardSchemaV1PathSegment,
  StandardSchemaV1Properties,
  StandardSchemaV1Result,
  StandardSchemaV1Success,
  StandardSchemaV1Types,
  ValidationIssue,
} from './StandardSchema.js';
export { EntityOptions, EntityOptionsBuilder, EntityOptionsValidator } from './EntityOptions.js';
export type { EntityOptionsType } from './EntityOptions.js';

// HTML form bodies — `application/x-www-form-urlencoded`, the one request
// media type that is not also a cluster-wire codec, hence its home here.
export { FormUrlEncodedSerializer } from './FormUrlEncodedSerializer.js';
export type { FormFields } from './FormUrlEncodedSerializer.js';
export { decodeMultipartForm, isMultipartRequest, multipartParts, sanitizeFileName, UploadedFile } from './Multipart.js';
export type { FieldPart, FilePart, MultipartForm, MultipartPart, MultipartValue } from './Multipart.js';
export {
  DEFAULT_MULTIPART_MAX_FIELD_BYTES,
  DEFAULT_MULTIPART_MAX_FILE_BYTES,
  DEFAULT_MULTIPART_MAX_PART_HEADER_BYTES,
  DEFAULT_MULTIPART_MAX_PARTS,
  MultipartOptions,
  MultipartOptionsBuilder,
  MultipartOptionsValidator,
} from './MultipartOptions.js';
export type { MultipartOptionsType } from './MultipartOptions.js';

// MIME-type registry — extension → content-type for static-file responses.
export { contentTypeFor, DEFAULT_MIME_TYPES } from './MimeTypes.js';

// Static file serving — getFromFile / getFromDirectory / directory browsing.
export {
  getFromFile,
  getFromDirectory,
  getFromBrowseableDirectory,
  StaticFilesOptions,
  StaticFilesOptionsBuilder,
  StaticFilesOptionsValidator,
} from './static/index.js';
export type { StaticFilesOptionsType } from './static/index.js';

// HTML response helpers — escaping + the `html` tagged template (#352).
export { escapeHtml, html, rawHtml, completeHtml, SafeHtml } from './Html.js';

// Cookie parse/serialise helpers — used by CSRF, handy for handlers too.
export { parseCookies, serializeCookie } from './Cookies.js';
export type { CookieAttributes } from './Cookies.js';

export { HttpClient, HttpRedirectError, HttpResponseTooLargeError } from './HttpClient.js';
export type { HttpClientRequest, HttpClientResponse } from './HttpClient.js';
export {
  HttpClientOptions,
  HttpClientOptionsBuilder,
  HttpClientOptionsValidator,
  HttpClientRequestLimitsValidator,
  DEFAULT_HTTP_CLIENT_MAX_REDIRECTS,
  DEFAULT_HTTP_CLIENT_MAX_RESPONSE_BYTES,
  DEFAULT_HTTP_CLIENT_REDIRECT_MODE,
  DEFAULT_HTTP_CLIENT_TIMEOUT_MS,
} from './HttpClientOptions.js';
export type {
  HttpClientOptionsType,
  HttpClientRequestLimits,
  HttpRedirectMode,
} from './HttpClientOptions.js';

export { NativeHttpBackend } from './backend/NativeHttpBackend.js';
export {
  NativeHttpBackendOptions,
  NativeHttpBackendOptionsBuilder,
  NativeHttpBackendOptionsValidator,
} from './backend/NativeHttpBackendOptions.js';
export type { NativeHttpBackendOptionsType, NativeHttpListener } from './backend/NativeHttpBackendOptions.js';
export { FastifyBackend, fastifyFactoryOptions } from './backend/FastifyBackend.js';
export { ExpressBackend } from './backend/ExpressBackend.js';
export {
  ExpressBackendOptions,
  ExpressBackendOptionsBuilder,
  ExpressBackendOptionsValidator,
} from './backend/ExpressBackendOptions.js';
export type { ExpressBackendOptionsType } from './backend/ExpressBackendOptions.js';
export { HonoBackend } from './backend/HonoBackend.js';
export { HonoBackendOptions, HonoBackendOptionsBuilder, HonoBackendOptionsValidator } from './backend/HonoBackendOptions.js';
export type { HonoBackendOptionsType } from './backend/HonoBackendOptions.js';
export { DEFAULT_HTTP_MAX_BODY_BYTES, MAX_VALIDATION_ISSUES } from './Constants.js';
export {
  DEFAULT_HTTP_SERVER_HEADER_TIMEOUT_MS,
  DEFAULT_HTTP_SERVER_HTTP2,
  DEFAULT_HTTP_SERVER_REQUEST_TIMEOUT_MS,
  HttpServerOptions,
  HttpServerOptionsBuilder,
  HttpServerOptionsValidator,
} from './HttpServerOptions.js';
export type { HttpServerOptionsType, HttpTlsOptionsType } from './HttpServerOptions.js';
export {
  DEFAULT_RESPONSE_SECURITY_HEADERS,
  NOT_FOUND_RESPONSE,
  PAYLOAD_TOO_LARGE_RESPONSE,
} from './backend/HttpServerBackend.js';
export type {
  HttpServerBackend,
  RouteRegistration,
  WebsocketRouteRegistration,
  ServerBinding,
  ServerListenOptions,
  ServerOptionsReport,
} from './backend/HttpServerBackend.js';
export type {
  WebsocketSocketAdapter,
  WebsocketListeners,
  PreAttachBufferLimits,
} from './websocket/SocketAdapter.js';

// Typed WebSocket stack — websocket() directive, server actor, codecs.
export * from './websocket/index.js';

export {
  HttpError,
  RequestBodyAbortedError,
  RequestBodyTooLargeError,
  Status,
} from './Types.js';
export type { HttpMethod, HttpRequest, HttpResponse, StreamedHttpRequest } from './Types.js';

// Streamed request bodies (#1868) — a route whose handler gets the body unread.
export { streamedBody } from './StreamedBody.js';
export type { StreamedBodyHandler, StreamedBodyRoute } from './StreamedBody.js';
export {
  DEFAULT_STREAMED_BODY_MAX_BYTES,
  StreamedBodyOptions,
  StreamedBodyOptionsBuilder,
  StreamedBodyOptionsValidator,
} from './StreamedBodyOptions.js';
export type { StreamedBodyOptionsType } from './StreamedBodyOptions.js';

// Request attributes — the slot a middleware hands a handler what it
// established about a request (verified claims, a session).
export { RequestAttributeKey, attribute, withAttribute } from './RequestAttributes.js';

// HTTP caching middleware (response-cache, rate-limit, idempotency-key).
export {
  rateLimit,
  RateLimitOptions,
  RateLimitOptionsBuilder,
  RateLimitOptionsValidator,
  DEFAULT_RATE_LIMIT_FAILURE_MODE,
  idempotent,
  DEFAULT_IDEMPOTENCY_HANDLER_ERROR_POLICY,
  DEFAULT_IDEMPOTENCY_LOCK_TTL_MS,
  DEFAULT_IDEMPOTENCY_MAX_KEY_LENGTH,
  DEFAULT_IDEMPOTENCY_MAX_SCOPE_LENGTH,
  DEFAULT_IDEMPOTENCY_TTL_MS,
  IdempotencyOptions,
  IdempotencyOptionsBuilder,
  IdempotencyOptionsValidator,
  cached,
  ResponseCacheOptionsValidator,
} from './cache/index.js';
export type {
  RateLimitOptionsType,
  RateLimitContext,
  RateLimitBackendErrorContext,
  RateLimitFailureMode,
  IdempotencyHandlerErrorPolicy,
  IdempotencyOptionsType,
  ResponseCacheOptions,
} from './cache/index.js';
