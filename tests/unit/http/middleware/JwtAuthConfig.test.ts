import { describe, expect, test } from 'bun:test';
import type { Clock } from '../../../../src/Clock.js';
import { Config, ConfigError } from '../../../../src/config/Config.js';
import { REFERENCE_CONF } from '../../../../src/config/Reference.js';
import { configDumpLines } from '../../../../src/diagnostics/ConfigDump.js';
import { JwtAuth, readJwtAuthOptionsFromConfig } from '../../../../src/http/middleware/JwtAuth.js';
import {
  DEFAULT_JWKS_CACHE_TTL_MS,
  DEFAULT_JWKS_MAX_RESPONSE_BYTES,
  DEFAULT_JWKS_MIN_REFRESH_INTERVAL_MS,
  DEFAULT_JWKS_TIMEOUT_MS,
  DEFAULT_JWT_CLOCK_SKEW_MS,
  DEFAULT_JWT_MAX_TOKEN_BYTES,
  DEFAULT_JWT_REALM,
  JwtAuthOptions,
  type JwtAuthOptionsType,
} from '../../../../src/http/middleware/JwtAuthOptions.js';
import {
  compile,
  compileServerRoutes,
  completeText,
  defaultErrorResponse,
  get,
  withMiddleware,
  type CompiledRoute,
  type Middleware,
} from '../../../../src/http/Route.js';
import { Status, type HttpRequest, type HttpResponse } from '../../../../src/http/Types.js';
import { OptionsError } from '../../../../src/util/OptionsValidator.js';
import { expectExactOptions } from '../../../util/ExactOptions.js';

/**
 * `actor-ts.http.jwt` (#810): the block `JwtAuth()` falls back to, field by
 * field, under whatever the route names in code.  Key material is read as
 * values — the operator puts it in the secrets file — so the cases below also
 * hold the configuration dump to withholding it.
 */

const encoder = new TextEncoder();
const NOW_MS = 1_800_000_000_000;
const fixedClock: Clock = { now: () => NOW_MS };
const SECRET = 'configured-secret-of-at-least-32-bytes!';
const OTHER_SECRET = 'a-different-secret-of-at-least-32-bytes';

const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
const jsonSegment = (value: unknown): string => base64url(encoder.encode(JSON.stringify(value)));

const hs256Token = async (secret: string, claims: Record<string, unknown> = {}, keyId?: string): Promise<string> => {
  const header = keyId === undefined ? { alg: 'HS256' } : { alg: 'HS256', kid: keyId };
  const signingInput = `${jsonSegment(header)}.${jsonSegment({ sub: 'user-1', exp: NOW_MS / 1000 + 600, ...claims })}`;
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(signingInput)));
  return `${signingInput}.${base64url(signature)}`;
};

const request = (token: string): HttpRequest => ({
  method: 'GET',
  path: '/orders',
  headers: { authorization: `Bearer ${token}` },
  query: {},
  params: {},
  body: null,
});

/** The compiled endpoint for `middleware` under `config` — what `bind()` builds. */
const endpointUnder = (middleware: Middleware, config: Config | undefined): CompiledRoute => {
  const [endpoint] = compile(
    withMiddleware(
      middleware,
      get(() => completeText(Status.OK, 'ok')),
    ),
    [],
    config,
  ) as CompiledRoute[];
  return endpoint!;
};

const answer = async (endpoint: CompiledRoute, token: string): Promise<HttpResponse> => {
  try {
    return await endpoint.handler(request(token));
  } catch (thrown) {
    return defaultErrorResponse(thrown);
  }
};

const PEM = '-----BEGIN PUBLIC KEY-----MIIBIjAN-----END PUBLIC KEY-----';

describe('readJwtAuthOptionsFromConfig', () => {
  test('reads every leaf of the block, kebab mapped to camelCase and the entries field by field', () => {
    const config = Config.parseString(`
      actor-ts.http.jwt {
        algorithms                = [RS256, ES256, HS256]
        issuer                    = "https://auth.example/"
        audience                  = [orders-api, billing-api]
        clock-skew                = 45s
        secrets                   = [ { key-id = main, secret = "${SECRET}" } ]
        public-keys = [
          { key-id = rsa-1, algorithm = RS256, key = "${PEM}" }
          { algorithm = ES256, key { kty = EC, crv = P-256, x = xx, y = yy, kid = ec-1 } }
        ]
        jwks-url                  = "https://auth.example/jwks"
        jwks-timeout              = 2s
        jwks-max-response-bytes   = 32KiB
        jwks-cache-ttl            = 5m
        jwks-min-refresh-interval = 10s
        max-token-bytes           = 4KiB
        realm                     = orders
      }
    `);
    expectExactOptions(readJwtAuthOptionsFromConfig(config), {
      algorithms: ['RS256', 'ES256', 'HS256'],
      issuer: 'https://auth.example/',
      audience: ['orders-api', 'billing-api'],
      clockSkewMs: 45_000,
      secrets: [{ keyId: 'main', secret: SECRET }],
      publicKeys: [
        { keyId: 'rsa-1', algorithm: 'RS256', key: PEM },
        { algorithm: 'ES256', key: { kty: 'EC', crv: 'P-256', x: 'xx', y: 'yy', kid: 'ec-1' } },
      ],
      jwksUrl: 'https://auth.example/jwks',
      jwksTimeoutMs: 2_000,
      jwksMaxResponseBytes: 32_768,
      jwksCacheTtlMs: 300_000,
      jwksMinRefreshIntervalMs: 10_000,
      maxTokenBytes: 4_096,
      realm: 'orders',
    } as Partial<JwtAuthOptionsType>);
  });

  test('issuer as a list and audience as one string — both forms the options take', () => {
    const config = Config.parseString(`
      actor-ts.http.jwt.issuer = ["https://a.example/", "https://b.example/"]
      actor-ts.http.jwt.audience = orders-api
    `);
    expectExactOptions(readJwtAuthOptionsFromConfig(config), {
      issuer: ['https://a.example/', 'https://b.example/'],
      audience: 'orders-api',
    });
  });

  test('an absent block yields nothing at all, not a bag of undefined', () => {
    expectExactOptions(readJwtAuthOptionsFromConfig(Config.parseString('actor-ts.system.name = x')), {});
  });

  test('the shipped reference.conf resolves to the documented defaults, and names no key and no algorithm', () => {
    expectExactOptions(readJwtAuthOptionsFromConfig(Config.parseString(REFERENCE_CONF)), {
      clockSkewMs: DEFAULT_JWT_CLOCK_SKEW_MS,
      maxTokenBytes: DEFAULT_JWT_MAX_TOKEN_BYTES,
      realm: DEFAULT_JWT_REALM,
      jwksTimeoutMs: DEFAULT_JWKS_TIMEOUT_MS,
      jwksMaxResponseBytes: DEFAULT_JWKS_MAX_RESPONSE_BYTES,
      jwksCacheTtlMs: DEFAULT_JWKS_CACHE_TTL_MS,
      jwksMinRefreshIntervalMs: DEFAULT_JWKS_MIN_REFRESH_INTERVAL_MS,
    });
  });

  test('a misspelt field in a key entry is refused, naming the key and the field', () => {
    const config = Config.parseString(`actor-ts.http.jwt.secrets = [ { key-id = main, secert = "${SECRET}" } ]`);
    expect(() => readJwtAuthOptionsFromConfig(config)).toThrow(ConfigError);
    expect(() => readJwtAuthOptionsFromConfig(config)).toThrow('actor-ts.http.jwt.secrets[0]');
    expect(() => readJwtAuthOptionsFromConfig(config)).toThrow('"secert"');
  });

  test('a key entry that is not an object is refused, naming the key', () => {
    const config = Config.parseString(`actor-ts.http.jwt.public-keys = [ "${PEM}" ]`);
    expect(() => readJwtAuthOptionsFromConfig(config)).toThrow(ConfigError);
    expect(() => readJwtAuthOptionsFromConfig(config)).toThrow('actor-ts.http.jwt.public-keys[0]');
  });
});

describe('JwtAuth over actor-ts.http.jwt', () => {
  const hs256Block = Config.parseString(`
    actor-ts.http.jwt {
      algorithms = [HS256]
      issuer     = "https://auth.example/"
      secrets    = [ { key-id = main, secret = "${SECRET}" } ]
    }
  `);

  test('JwtAuth() with no options takes algorithms, issuer and secrets from the block', async () => {
    const endpoint = endpointUnder(JwtAuth({ clock: fixedClock }), hs256Block);
    const accepted = await answer(endpoint, await hs256Token(SECRET, { iss: 'https://auth.example/' }, 'main'));
    expect(accepted.status).toBe(Status.OK);
    const wrongIssuer = await answer(endpoint, await hs256Token(SECRET, { iss: 'https://evil.example/' }, 'main'));
    expect(wrongIssuer.status).toBe(Status.Unauthorized);
    const wrongSecret = await answer(endpoint, await hs256Token(OTHER_SECRET, { iss: 'https://auth.example/' }, 'main'));
    expect(wrongSecret.status).toBe(Status.Unauthorized);
  });

  test("what the route names in code wins per field, and a list from code replaces the block's whole", async () => {
    const jwtOptions = JwtAuthOptions.create()
      .withClock(fixedClock)
      .withIssuer('https://code.example/')
      .withSecrets({ keyId: 'code', secret: OTHER_SECRET });
    const endpoint = endpointUnder(JwtAuth(jwtOptions), hs256Block);
    // The issuer from code, the secret from code — and algorithms still from the block.
    expect((await answer(endpoint, await hs256Token(OTHER_SECRET, { iss: 'https://code.example/' }, 'code'))).status).toBe(
      Status.OK,
    );
    expect((await answer(endpoint, await hs256Token(OTHER_SECRET, { iss: 'https://auth.example/' }, 'code'))).status).toBe(
      Status.Unauthorized,
    );
    // The block's secret is gone, not appended to: a token signed with it names no key here.
    expect((await answer(endpoint, await hs256Token(SECRET, { iss: 'https://code.example/' }, 'main'))).status).toBe(
      Status.Unauthorized,
    );
  });

  test('the realm from the block is the one the challenge advertises', async () => {
    const config = Config.parseString('actor-ts.http.jwt.realm = orders').withFallback(hs256Block);
    const refused = await answer(endpointUnder(JwtAuth({ clock: fixedClock }), config), 'not-a-token');
    expect(refused.headers?.['www-authenticate']).toBe('Bearer realm="orders", error="invalid_token"');
  });

  test('with algorithms neither in code nor in the block, the tree fails to compile, naming both places', () => {
    expect(() => endpointUnder(JwtAuth(), Config.parseString('actor-ts.system.name = x'))).toThrow(/algorithms is required/);
    expect(() => endpointUnder(JwtAuth(), Config.parseString('actor-ts.system.name = x'))).toThrow(
      'actor-ts.http.jwt.algorithms',
    );
  });

  test('a block that cannot work fails the compile with the same OptionsError code gets — "none" included', () => {
    const none = Config.parseString(`
      actor-ts.http.jwt { algorithms = [none], secrets = [ { secret = "${SECRET}" } ] }
    `);
    expect(() => endpointUnder(JwtAuth(), none)).toThrow(OptionsError);
    const shortSecret = Config.parseString('actor-ts.http.jwt { algorithms = [HS256], secrets = [ { secret = short } ] }');
    expect(() => endpointUnder(JwtAuth(), shortSecret)).toThrow(OptionsError);
  });

  test('a configured block with no JwtAuth() in the tree is reported at bind()', () => {
    const route = get(() => completeText(Status.OK, 'ok'));
    const { unreadConfiguration } = compileServerRoutes(route, hs256Block);
    expect(unreadConfiguration.some((message) => message.startsWith('actor-ts.http.jwt is configured'))).toBe(true);
    const guarded = compileServerRoutes(withMiddleware(JwtAuth({ clock: fixedClock }), route), hs256Block);
    expect(guarded.unreadConfiguration.some((message) => message.startsWith('actor-ts.http.jwt'))).toBe(false);
  });
});

describe('the configuration dump withholds the key material', () => {
  test('secrets and public keys print as <redacted>; the tuning leaves print as they are', () => {
    const config = Config.load({
      appConfPath: 'no-such-application.conf',
      secretsConfPath: false,
      overrides: {
        'actor-ts': {
          http: {
            jwt: {
              algorithms: ['HS256'],
              secrets: [{ 'key-id': 'main', secret: SECRET }],
              'public-keys': [{ 'key-id': 'rsa-1', algorithm: 'RS256', key: PEM }],
            },
          },
        },
      },
    });
    const text = configDumpLines(config);
    expect(text).not.toContain(SECRET);
    expect(text).toContain('actor-ts.http.jwt.secrets = <redacted>');
    expect(text).toContain('actor-ts.http.jwt.public-keys = <redacted>');
    expect(text).toContain('actor-ts.http.jwt.max-token-bytes = "8KiB"');
    expect(text).toContain('actor-ts.http.jwt.algorithms = ["HS256"]');
  });
});
