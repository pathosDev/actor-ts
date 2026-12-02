import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { ConfigKeys } from './ConfigKeys.js';
import {
  APPLICATION_CONF_ENVIRONMENT_VARIABLE,
  DEFAULT_APPLICATION_CONF_FILENAME,
  DEFAULT_ENVIRONMENT_FILENAME,
  DEFAULT_REFERENCE_CONF_FILENAME,
  DEFAULT_SECRETS_CONF_FILENAME,
  ENVIRONMENT_FILE_ENVIRONMENT_VARIABLE,
  PROFILE_ENVIRONMENT_VARIABLE,
  PROFILES_ROOT_KEY,
  REFERENCE_CONF_ENVIRONMENT_VARIABLE,
  SECRETS_CONF_ENVIRONMENT_VARIABLE,
} from './Constants.js';
import { parseEnvironmentFile } from './EnvironmentFile.js';
import { parseDuration } from './Duration.js';
import {
  type ConfigObject,
  type ConfigValue,
  deepMerge,
  isConcatenation,
  isForbiddenConfigKey,
  isPlainObject,
  isSubstitution,
  isUnresolved,
  parseHocon,
  resolveLayer,
  resolveSubstitutions,
  stripUndefined,
} from './HoconParser.js';
import { REFERENCE_CONF } from './Reference.js';
import { parseSize } from './Size.js';
import { MAX_TIMER_DELAY_MS } from '../util/Constants.js';

/** The carried secret paths of every config that carries none — shared, never written. */
const NO_SECRET_PATHS: ReadonlySet<string> = new Set();

/** The variables of every config whose leaves no variable supplied — shared, never written. */
const NO_VARIABLES: ReadonlyMap<string, ReadonlySet<string>> = new Map();

/**
 * What every `Config` carries, whichever copy of actor-ts built it.
 *
 * Registered with `Symbol.for`, so two copies of the package in one process —
 * two in one dependency tree, or one file reached through two specifiers —
 * agree on it where they cannot agree on `instanceof`.  It is how
 * {@link Config.fromObject} tells another copy's instance from a tree: without
 * it that instance passed the plain-object test, and its own fields were read
 * as the configuration (found while #1425).
 */
const CONFIG_BRAND: unique symbol = Symbol.for('actor-ts.config');

/**
 * Immutable configuration tree loaded from HOCON files and/or code
 * overrides.  All accessors throw `ConfigError` on missing or
 * incorrectly-typed paths; `hasPath` lets callers probe beforehand.
 *
 *  Primary entry points:
 *  - `Config.load()` — merge reference.conf + application.conf + the secrets
 *    file, each with its active profile, + env.
 *  - `Config.parseString(s)` — parse an inline HOCON snippet.
 *  - `Config.parseFile(path)` — parse a file.  A raw parse: a `profiles`
 *    block is an ordinary key here, and only `load` reads it as profiles.
 *  - `Config.fromObject(obj)` — build from a plain JS object (code overrides).
 */
/**
 * Where each key in a loaded {@link Config} could have come from.
 *
 * Kept as whole layers rather than a per-key map: attribution is then a
 * lookup in each, in precedence order, and cannot disagree with the merge
 * — a precomputed map is a second answer to the same question.
 *
 * Eight of them, lowest first: the bundled reference, the project's own
 * `reference.conf` and its active profile (#1785), the application file's
 * root and its active profile, the secrets file's root and its active
 * profile, and the code overrides (#1546).  The two layers of one file are
 * resolved in the same pass as the file itself — the profile laid over the
 * root first, the substitutions after — so each holds what the file actually
 * produced: a root alias reads what the profile gave its target, and a
 * profile key whose `${?VAR}` found nothing is not in the profile layer.
 */
export type ConfigLayers = {
  /** `reference.conf`, bundled with the package. */
  readonly reference: Config;
  /** The project's own `reference.conf` — its root — or empty when there was none (#1785). */
  readonly projectReference: Config;
  /** The project `reference.conf`'s `profiles.<profile>` block, or empty. */
  readonly projectReferenceProfile: Config;
  /** The application file's root — all of it but `profiles` — or empty when there was none. */
  readonly application: Config;
  /** The application file's `profiles.<profile>` block, or empty when it has none or no profile is active. */
  readonly applicationProfile: Config;
  /** The secrets file's root, or empty when there was none. */
  readonly secrets: Config;
  /** The secrets file's `profiles.<profile>` block, or empty. */
  readonly secretsProfile: Config;
  /** Passed in code — `ActorSystemOptions.config`. */
  readonly overrides: Config;
  /**
   * Where the application file was looked for, whether or not one was there:
   * the path is what tells "my file is ignored" apart from "my file was never
   * where I thought it was".  `applicationFound` says which.
   */
  readonly applicationPath: string | null;
  /** True when a file existed at `applicationPath` and was read. */
  readonly applicationFound: boolean;
  /** Where the secrets file was looked for, whether or not one was there. */
  readonly secretsPath: string | null;
  /** True when a file existed at `secretsPath` and was read. */
  readonly secretsFound: boolean;
  /** Where the project `reference.conf` was looked for, or `null` when `false` switched it off. */
  readonly projectReferencePath: string | null;
  /** True when a file existed at `projectReferencePath` and was read. */
  readonly projectReferenceFound: boolean;
  /** Where the `.env` file was looked for, or `null` when `false` switched it off. */
  readonly environmentFilePath: string | null;
  /** True when a file existed at `environmentFilePath` and was read. */
  readonly environmentFileFound: boolean;
  /**
   * For each layer above, by its key in this object: leaf path
   * (`pathKey`-encoded) → the environment variables that supplied the leaf's
   * value in that layer (#1788).  The config dump withholds a value one of
   * them names a credential, in any layer.
   */
  readonly variables: Readonly<Partial<Record<VariableLayerName, ReadonlyMap<string, ReadonlySet<string>>>>>;
  /** The active profile, or `null` when none was selected. */
  readonly profile: string | null;
};

/** The layers of {@link ConfigLayers} a file's substitutions can fill from the environment. */
export type VariableLayerName =
  | 'projectReference'
  | 'projectReferenceProfile'
  | 'application'
  | 'applicationProfile'
  | 'secrets'
  | 'secretsProfile';

export class Config {
  private constructor(private readonly tree: ConfigObject) {}

  /**
   * The layers {@link load} merged, kept for attribution (#553).
   *
   * Only the object `load` returns carries them — a `merge` or `atPath`
   * derived from it does not, because the layers would no longer describe
   * the tree.  `null` everywhere else, which is the honest answer: a
   * config built by `parseString` has one source and no precedence to
   * explain.
   */
  private layers: ConfigLayers | null = null;

  /**
   * Leaf paths a secrets layer of another load set, carried with a tree that
   * left that load as plain data — see {@link _withSecretPaths}.  Empty for
   * every config not built by it.
   */
  private carriedSecretPaths: ReadonlySet<string> = NO_SECRET_PATHS;

  /**
   * Leaf path, the leaf's keys as a JSON array, → the names of the environment
   * variables whose values make up the leaf (#1788).
   *
   * Recorded where this config's own substitutions resolved — `parseString`
   * and `parseFile`; kept through `merge` and `withFallback` as the union of
   * both sides; carried in by {@link _withSecretPaths} for a tree that left a
   * load as plain data; and, on what {@link load} returns, the union over
   * every layer it merged, so a loaded config passed back in as overrides
   * keeps it.  A sub-tree read with `getConfig` or `atPath` has none.  Both
   * renderers of the configuration withhold a leaf a credential-named
   * variable supplied, and name the variables behind every leaf.
   */
  private ownVariables: ReadonlyMap<string, ReadonlySet<string>> = NO_VARIABLES;

  /** The brand — see {@link CONFIG_BRAND}.  On the prototype, so it is never an own key. */
  get [CONFIG_BRAND](): true {
    return true;
  }

  /* ------------------------------ Constructors ----------------------------- */

  static empty(): Config {
    return new Config({});
  }

  static parseString(source: string): Config {
    const resolved = resolveLayer(parseHocon(source));
    return new Config(stripUndefined(resolved.tree)).withOwnVariables(resolved.variablesByPath);
  }

  static parseFile(path: string): Config {
    return Config.parseString(readConfigFile(path));
  }

  /**
   * A config built from a plain object of overrides.
   *
   * This copy's own `Config` comes back as it is.  Anything else that is not a
   * plain object is refused, because the fallback used to be worse than an
   * error: a class instance passed the plain-object test, its own fields were
   * read as the tree, and the keys the caller meant went unread without a word
   * — an empty `Map` is an empty config.  A `Config` built by another copy of
   * actor-ts is the case that matters, and it gets its own message, since its
   * layers and the secret paths the boot dump withholds are private to the
   * copy that built it: reading only its tree could print a secrets-file value
   * in clear text.
   *
   * The same defect had two more routes, closed here for every caller —
   * `ActorSystemOptions.withConfig` and `Config.load({ overrides })` among
   * them (#1473).  A spread of a `Config` (`{ ...config }`) passes the
   * plain-object test, because the brand sits on the prototype a spread does
   * not copy, and is refused by name; and a class instance below the top
   * level is refused, naming its path, as one at the top level is.
   */
  static fromObject(obj: unknown): Config {
    if (obj === undefined || obj === null) return Config.empty();
    if (obj instanceof Config) return obj;
    if (isConfigOfAnotherCopy(obj)) {
      throw new ConfigError(
        'A Config built by another copy of actor-ts was passed in (ActorSystemOptions.withConfig, '
          + 'LoadOptions.overrides or Config.fromObject) — two copies of the package in one dependency tree, '
          + 'or one module reached through two specifiers.  Its layers and the secret paths it withholds belong '
          + 'to the copy that built it, so it cannot be read here.  Resolve a single copy of actor-ts, or build '
          + 'the Config with the copy that creates the system.',
      );
    }
    if (!isPlainObject(obj)) {
      throw new ConfigError(`Config.fromObject expects a plain object, got ${typeof obj}`);
    }
    if (!hasPlainPrototype(obj)) {
      throw new ConfigError(
        `Config.fromObject expects a plain object or a Config, got an instance of ${constructorNameOf(obj)}: `
          + 'the own fields of a class instance are not a configuration tree',
      );
    }
    if (isSpreadConfig(obj)) {
      throw new ConfigError(
        'A spread of a Config ({ ...config }) was passed in (ActorSystemOptions.withConfig, LoadOptions.overrides '
          + "or Config.fromObject).  A spread copies the instance's private fields, not its configuration, so it "
          + 'would be read as if no configuration had been given.  Pass the Config itself, or a plain object of '
          + 'configuration keys.',
      );
    }
    return new Config(cloneTree(obj as ConfigObject, []));
  }

  /**
   * A config built from `tree`, as {@link fromObject} builds one, whose
   * leaves at `secretPaths` both renderers of the configuration withhold —
   * wherever it is merged as the overrides of a {@link load}.  The paths are
   * spelled the way those renderers print them (`secretLayerPaths` in
   * `src/diagnostics/ConfigDump.ts`): a key that is not a bare one, a key
   * holding a dot among them, in double quotes.
   *
   * @internal  How a WorkerMesh worker keeps its main thread's secrets-file
   * values out of its own boot dump (#1546).  The worker receives the main
   * thread's effective tree as one plain object, since a `Config` does not
   * survive `postMessage`, and its own `load` may not see the file the main
   * thread read: code can name that file in a way no environment variable
   * carries into the worker.  So the paths travel beside the tree.
   *
   * `variables` does the same for the variables behind each leaf (#1788),
   * keyed as {@link _variables} keys them: the tree says nothing about a
   * value having come out of `${DB_PASSWORD}`, and a value the main thread's
   * code overrides read out of one is in no file a worker could read again.
   */
  static _withSecretPaths(
    tree: unknown,
    secretPaths: Iterable<string>,
    variables: Readonly<Record<string, ReadonlyArray<string>>> = {},
  ): Config {
    const config = Config.fromObject(tree);
    config.carriedSecretPaths = new Set(secretPaths);
    const carried = new Map<string, ReadonlySet<string>>();
    for (const [path, names] of Object.entries(variables)) {
      // A frame is data: anything but a list of names is no record at all.
      if (Array.isArray(names)) carried.set(path, new Set(names.filter((name) => typeof name === 'string')));
    }
    return config.withOwnVariables(carried);
  }

  /**
   * Load the standard config chain.  Precedence (highest first):
   *
   *   1. `overrides` passed in code.
   *   2. The secrets file's active profile — its `profiles.<profile>` block.
   *   3. The secrets file, resolved via `secretsConfPath` →
   *      `process.env.ACTOR_TS_SECRETS_CONF` → `./secrets.conf` in CWD.
   *   4. The application file's active profile.
   *   5. `application.conf` resolved via `appConfPath` → `process.env.ACTOR_TS_CONFIG`
   *      → `./application.conf` in CWD.
   *   6. The project `reference.conf`'s active profile.
   *   7. The project's own `reference.conf`, resolved via `referenceConfPath` →
   *      `process.env.ACTOR_TS_REFERENCE_CONFIG` → `./reference.conf` in CWD
   *      (#1785).
   *   8. `reference.conf` bundled with this package.
   *
   * The profile is `profile` → `process.env.ACTOR_TS_PROFILE` → none, and a
   * name no file defines is refused rather than read as "no overlay".  Every
   * file is optional: a path with no file behind it is an empty layer, and
   * `false` for a path reads no such file at all.  A file that is there and
   * cannot be loaded is refused naming the file and what made `load` read it
   * — the files in the working directory are read whenever nothing names
   * others.
   *
   * Substitutions read, in order: the file's own keys, with its active
   * profile laid over its root *before* they resolve — so an alias in the root
   * follows the profile, and an inactive profile is never resolved at all —
   * then the resolved layers beneath it, then the real environment, then the
   * variables of a `.env` file (#1785).  Downward only: `application.conf` may
   * read a key the project `reference.conf` sets, but a lower file never sees
   * a higher one, so there is no late binding and each layer still holds
   * exactly what its file produced.  The `.env` file is found through the
   * option, then the real `ACTOR_TS_ENV_FILE`, then `./.env`, and may itself
   * name the other files and the profile; it never writes `process.env`.
   */
  static load(options: LoadOptions = {}): Config {
    const processVariables = processEnvironment();
    const selectedEnvironmentFile = selectedFile(
      'environment file',
      { name: 'withEnvironmentFile / LoadOptions.environmentFilePath', value: options.environmentFilePath },
      { name: ENVIRONMENT_FILE_ENVIRONMENT_VARIABLE, value: processVariables[ENVIRONMENT_FILE_ENVIRONMENT_VARIABLE] },
      DEFAULT_ENVIRONMENT_FILENAME,
    );
    const environmentFileText =
      selectedEnvironmentFile.path === undefined
        ? null
        : readSelectedFile(selectedEnvironmentFile, selectedEnvironmentFile.path, true);
    const fileVariables = environmentFileText === null ? {} : parseEnvironmentFile(environmentFileText);
    const environment = [processVariables, fileVariables];
    // The names `load` itself reads go through the same chain, so a `.env`
    // can name the files and the profile as the real environment can.
    const variable = (name: string): string | undefined => firstNonEmpty(environment, name);

    const reference = Config.loadReference();
    const selectedProjectReference = selectedFile(
      'project reference file',
      { name: 'withReferenceConfigFile / LoadOptions.referenceConfPath', value: options.referenceConfPath },
      { name: REFERENCE_CONF_ENVIRONMENT_VARIABLE, value: variable(REFERENCE_CONF_ENVIRONMENT_VARIABLE) },
      DEFAULT_REFERENCE_CONF_FILENAME,
    );
    const selectedApplication = selectedFile(
      'application file',
      { name: 'withConfigFile / LoadOptions.appConfPath', value: options.appConfPath },
      { name: APPLICATION_CONF_ENVIRONMENT_VARIABLE, value: variable(APPLICATION_CONF_ENVIRONMENT_VARIABLE) },
      DEFAULT_APPLICATION_CONF_FILENAME,
    );
    const selectedSecrets = selectedFile(
      'secrets file',
      { name: 'withSecretsFile / LoadOptions.secretsConfPath', value: options.secretsConfPath },
      { name: SECRETS_CONF_ENVIRONMENT_VARIABLE, value: variable(SECRETS_CONF_ENVIRONMENT_VARIABLE) },
      DEFAULT_SECRETS_CONF_FILENAME,
    );
    const projectReferencePath = selectedProjectReference.path;
    const applicationPath = selectedApplication.path;
    const secretsPath = selectedSecrets.path;
    const profile = selectedProfile(options.profile, variable(PROFILE_ENVIRONMENT_VARIABLE));
    const projectReferenceFile = readProfiledFile(selectedProjectReference);
    const applicationFile = readProfiledFile(selectedApplication);
    const secretsFile = readProfiledFile(selectedSecrets);
    if (profile !== null) {
      requireDefinedProfile(profile, [
        { description: 'project reference file', path: projectReferencePath, file: projectReferenceFile },
        { description: 'application file', path: applicationPath, file: applicationFile },
        { description: 'secrets file', path: secretsPath, file: secretsFile },
      ]);
    }
    const profileName = profile?.name ?? null;

    // Bottom up: each file resolves against the layers already resolved
    // beneath it, and the provenance of those layers travels with what a
    // substitution reads out of them.
    const beneath = new LayersBeneath(reference.tree);
    const projectReference = resolveProfiledFile(
      projectReferenceFile,
      projectReferencePath,
      profileName,
      beneath.scope(environment),
    );
    beneath.add(projectReference);
    const application = resolveProfiledFile(applicationFile, applicationPath, profileName, beneath.scope(environment));
    beneath.add(application);
    const secrets = resolveProfiledFile(secretsFile, secretsPath, profileName, beneath.scope(environment));
    const overrides = Config.overridesLayer(options.overrides);
    // Build from reference up, with each layer overriding the last.  A file's
    // two layers arrive already merged — its profile over its root — because
    // they were resolved as one document.
    const merged = reference
      .merge(new Config(projectReference.effective))
      .merge(new Config(application.effective))
      .merge(new Config(secrets.effective))
      .merge(overrides);
    merged.layers = {
      reference,
      projectReference: new Config(projectReference.root),
      projectReferenceProfile: new Config(projectReference.profile),
      application: new Config(application.root),
      applicationProfile: new Config(application.profile),
      secrets: new Config(secrets.root),
      secretsProfile: new Config(secrets.profile),
      overrides,
      applicationPath: applicationPath ?? null,
      applicationFound: applicationFile !== null,
      secretsPath: secretsPath ?? null,
      secretsFound: secretsFile !== null,
      projectReferencePath: projectReferencePath ?? null,
      projectReferenceFound: projectReferenceFile !== null,
      environmentFilePath: selectedEnvironmentFile.path ?? null,
      environmentFileFound: environmentFileText !== null,
      variables: {
        projectReference: projectReference.rootVariables,
        projectReferenceProfile: projectReference.profileVariables,
        application: application.rootVariables,
        applicationProfile: application.profileVariables,
        secrets: secrets.rootVariables,
        secretsProfile: secrets.profileVariables,
      },
      profile: profileName,
    };
    // Every layer's, so a loaded config passed back in as the overrides of
    // another load — or handed to a worker — still says which variables
    // supplied its leaves, in whichever layer they did.
    merged.withOwnVariables(
      unionOfVariables([
        projectReference.rootVariables,
        projectReference.profileVariables,
        application.rootVariables,
        application.profileVariables,
        secrets.rootVariables,
        secrets.profileVariables,
        overrides.ownVariables,
      ]),
    );
    return merged;
  }

  /**
   * The code-supplied layer, refused when it carries a root `profiles` key.
   *
   * Refused rather than stripped: profiles are read from the two files `load`
   * reads itself, and a block passed in code would otherwise vanish with
   * nothing to say so — a silently ignored key is the failure the project
   * refuses everywhere else.  A loaded `Config` passed back in never trips
   * this, since `load` leaves no `profiles` key in what it returns.
   */
  private static overridesLayer(overrides: Config | unknown): Config {
    if (!overrides) return Config.empty();
    const layer = overrides instanceof Config ? overrides : Config.fromObject(overrides);
    if (Object.hasOwn(layer.tree, PROFILES_ROOT_KEY)) {
      throw new ConfigError(
        `A root "${PROFILES_ROOT_KEY}" key in the config passed in code (ActorSystemOptions.withConfig, `
          + 'LoadOptions.overrides) is refused: the key is reserved for the profile blocks of the application '
          + 'and secrets files, which Config.load lays over their own roots and strips.  Move the block into '
          + 'application.conf, or read the file with Config.load({ appConfPath, profile }) and pass that.',
      );
    }
    return layer;
  }

  /** Load the bundled reference defaults.  Cached for the process. */
  private static _referenceCache: Config | null = null;
  static loadReference(): Config {
    if (Config._referenceCache) return Config._referenceCache;
    Config._referenceCache = Config.parseString(REFERENCE_CONF);
    return Config._referenceCache;
  }

  /* --------------------------------- Access -------------------------------- */

  hasPath(path: string): boolean {
    return this.lookup(path) !== undefined;
  }

  /**
   * {@link hasPath} for a path already cut into its keys.
   *
   * A quoted HOCON key may hold a dot — `my-app { "stripe.live" = … }` — and a
   * dotted path cannot name it, because every dot in one is a cut.  Asked as
   * `my-app.stripe.live`, a layer that holds that key says it does not.
   *
   * @internal  Read by `src/diagnostics/ConfigDump.ts`, which walks the
   * merged tree key by key and asks each layer about the same keys — the
   * question that decides which layer set a leaf and whether the secrets file
   * did (#1546).
   */
  _hasPathSegments(segments: readonly string[]): boolean {
    return this.lookupSegments(segments) !== undefined;
  }

  getString(path: string): string {
    const value = this.requireValue(path);
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    throw typeError(path, 'string', value);
  }

  getInt(path: string): number {
    const numberValue = this.getNumber(path);
    if (!Number.isInteger(numberValue)) throw typeError(path, 'integer', numberValue);
    return numberValue;
  }

  getNumber(path: string): number {
    const value = this.requireValue(path);
    if (typeof value === 'number') return requireFinite(path, 'number', value);
    // The string branch is not merely symmetry here.  `HoconParser` keeps a
    // numeric literal as a *string* exactly when it is not finite, so a literal
    // long enough to overflow a double arrives as one — and the regex below
    // matches it, which is how `Number(...)` hands back the `Infinity` the
    // parser declined to build.  `getDuration` and `getBytes` are covered on
    // this branch already, by the parsers they delegate to.
    if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) {
      return requireFinite(path, 'number', Number(value));
    }
    throw typeError(path, 'number', value);
  }

  getBoolean(path: string): boolean {
    const value = this.requireValue(path);
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const normalized = value.toLowerCase();
      if (normalized === 'true' || normalized === 'yes' || normalized === 'on') return true;
      if (normalized === 'false' || normalized === 'no' || normalized === 'off') return false;
    }
    throw typeError(path, 'boolean', value);
  }

  /**
   * A duration that is armed as one host timer: {@link getDuration}, refused
   * past `MAX_TIMER_DELAY_MS` (~24.9 days) with a `ConfigError` naming the key
   * (#1764).  A host timer cannot hold a longer delay and fires it after
   * about 1 ms, so a 30-day value would mean "at once".
   */
  getTimerDuration(path: string): number {
    const ms = this.getDuration(path);
    if (ms > MAX_TIMER_DELAY_MS) {
      throw new ConfigError(
        `Config at "${path}" is ${ms} ms, more than MAX_TIMER_DELAY_MS (${MAX_TIMER_DELAY_MS} ms) — `
          + 'a host timer cannot hold a longer delay and fires it after about 1 ms',
      );
    }
    return ms;
  }

  /** Duration in milliseconds. */
  getDuration(path: string): number {
    const value = this.requireValue(path);
    if (typeof value === 'number') return requireFinite(path, 'duration', value);
    if (typeof value === 'string') return parsedAt(path, 'duration', () => parseDuration(value));
    throw typeError(path, 'duration', value);
  }

  /**
   * Byte count: a whole number of bytes.
   *
   * A bare number never reaches `parseSize`, which refuses a size that is not
   * whole, so the number branch checks it here — where, unlike the parser, it
   * can name the key.  It used to hand a bare `10.5` back as it was (#1728).
   * The check comes after `requireFinite` and passes `Infinity`, the size that
   * function lets through at the one key documenting it as "no cap".
   */
  getBytes(path: string): number {
    const value = this.requireValue(path);
    if (typeof value === 'number') {
      const bytes = requireFinite(path, 'size', value);
      if (Number.isFinite(bytes) && !Number.isInteger(bytes)) {
        throw new ConfigError(`Config at "${path}" is not a whole number of bytes (got ${bytes})`);
      }
      return bytes;
    }
    if (typeof value === 'string') return parsedAt(path, 'size', () => parseSize(value));
    throw typeError(path, 'size', value);
  }

  getStringList(path: string): string[] {
    const value = this.requireValue(path);
    if (!Array.isArray(value)) throw typeError(path, 'list', value);
    return value.map((x, i) => {
      if (typeof x === 'string') return x;
      if (typeof x === 'number' || typeof x === 'boolean') return String(x);
      throw new ConfigError(`${path}[${i}] is not a string (got ${typeof x})`);
    });
  }

  getList(path: string): ConfigValue[] {
    const value = this.requireValue(path);
    if (!Array.isArray(value)) throw typeError(path, 'list', value);
    return value as ConfigValue[];
  }

  getObject(path: string): ConfigObject {
    const value = this.requireValue(path);
    if (!isPlainObject(value)) throw typeError(path, 'object', value);
    return value as ConfigObject;
  }

  getConfig(path: string): Config {
    return new Config(this.getObject(path));
  }

  /* ------------------------------- Layering ------------------------------- */

  /**
   * Merge `other` underneath this config — i.e. values defined here win,
   * keys that only exist in `other` are filled in.
   */
  withFallback(other: Config): Config {
    return new Config(deepMerge(other.tree, this.tree)).withOwnVariables(
      unionOfVariables([other.ownVariables, this.ownVariables]),
    );
  }

  /** Inverse of withFallback — layer `overlay` on top. */
  merge(overlay: Config): Config {
    return new Config(deepMerge(this.tree, overlay.tree)).withOwnVariables(
      unionOfVariables([this.ownVariables, overlay.ownVariables]),
    );
  }

  /** Wrap the tree under the given path: `{a:{b:1}}`.atPath("x.y") → `{x:{y:{a:{b:1}}}}`. */
  atPath(path: string): Config {
    const parts = path.split('.').filter(Boolean);
    let cur: ConfigObject = this.tree;
    for (let i = parts.length - 1; i >= 0; i--) {
      const key = parts[i]!;
      cur = { [key]: cur };
    }
    return new Config(cur);
  }

  /** Deep-clone the underlying tree as a plain object. */
  /**
   * The layers this config was merged from, or `null`.
   *
   * @internal  DevTools' resolved-config panel (#553) — it is what lets
   * a key say which file it came from rather than only what it is now.  Also
   * read by `WorkerMesh`, which hands its workers the application path, so
   * a worker reads the file its main thread read (#1546).
   */
  _sources(): ConfigLayers | null {
    return this.layers;
  }

  /**
   * The paths {@link _withSecretPaths} attached, empty for every other config.
   *
   * @internal  Read by `src/diagnostics/ConfigDump.ts`, which decides what
   * the two renderers withhold.
   */
  _secretPaths(): ReadonlySet<string> {
    return this.carriedSecretPaths;
  }

  /**
   * The variables behind each leaf — see {@link ownVariables}.
   *
   * @internal  Read by `src/diagnostics/ConfigDump.ts`, and by `WorkerMesh`,
   * which hands them to its workers beside the tree.
   */
  _variables(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.ownVariables;
  }

  /** This config, recording `variables` as its own — see {@link ownVariables}. */
  private withOwnVariables(variables: ReadonlyMap<string, ReadonlySet<string>>): this {
    this.ownVariables = variables.size === 0 ? NO_VARIABLES : variables;
    return this;
  }

  toJSON(): ConfigObject {
    return cloneTree(this.tree);
  }

  /* ------------------------------- Internal ------------------------------- */

  private lookup(path: string): ConfigValue | undefined {
    return this.lookupSegments(path.split('.'));
  }

  /**
   * Descends **own** properties only, so no path can reach `Object.prototype`.
   *
   * Without the `Object.hasOwn` guard every inherited member answers a lookup:
   * `hasPath('toString')` came back `true` and `getString('toString')` then
   * threw a type error on a native function, which reads as a config bug rather
   * than the bad path it is.  A blocklist of prototype member names cannot do
   * this job — the chain is open-ended — so the guard is positive.
   *
   * No forbidden-key check is needed alongside it: every builder of a tree
   * (`cloneTree`, `deepMerge`, `stripUndefined`) drops those keys, so an *own*
   * `__proto__` — the one case `Object.hasOwn` would wave through — cannot be
   * in `this.tree` to begin with.
   */
  private lookupSegments(parts: readonly string[]): ConfigValue | undefined {
    let cur: ConfigValue | undefined = this.tree;
    for (const part of parts) {
      if (!isPlainObject(cur)) return undefined;
      if (!Object.hasOwn(cur, part)) return undefined;
      cur = (cur as ConfigObject)[part];
      if (cur === undefined) return undefined;
    }
    return cur;
  }

  private requireValue(path: string): ConfigValue {
    const value = this.lookup(path);
    if (value === undefined) throw new ConfigError(`Missing config value at path "${path}"`);
    return value;
  }
}

export type LoadOptions = {
  /**
   * The application file, ahead of `ACTOR_TS_CONFIG` and `./application.conf`.
   * `false` reads no application file at all.
   */
  readonly appConfPath?: string | false;
  /**
   * The project's own `reference.conf` — its defaults, over the bundled ones
   * and under the application file — ahead of `ACTOR_TS_REFERENCE_CONFIG` and
   * `./reference.conf` (#1785).  Optional: a path with no file behind it is
   * an empty layer.  `false` reads none.
   */
  readonly referenceConfPath?: string | false;
  /**
   * The secrets file, ahead of `ACTOR_TS_SECRETS_CONF` and `./secrets.conf`.
   * Optional as the application file is: a path with no file behind it is an
   * empty layer, so a deployment that keeps no secrets in a file needs
   * nothing (#1546).  `false` reads none.
   */
  readonly secretsConfPath?: string | false;
  /**
   * The `.env` file whose variables answer substitutions behind the real
   * environment, ahead of `ACTOR_TS_ENV_FILE` and `./.env` (#1785).  Optional;
   * `false` reads none.
   */
  readonly environmentFilePath?: string | false;
  /**
   * The active profile, ahead of `ACTOR_TS_PROFILE`.  A name neither file
   * defines under `profiles` is refused.  An empty string selects no profile
   * whatever the environment says, which is how code opts out of one the
   * environment selected.
   */
  readonly profile?: string;
  readonly overrides?: Config | unknown;
};

/** Thrown on type mismatches or missing paths. */
/**
 * Run a string parser for the value at `path`, and name the key when it
 * refuses (#1761).  The parsers never see the key — they are shared with
 * callers that have none — so their `Error` said what was wrong with `5x`
 * and not where `5x` was, which in a merged configuration of a few hundred
 * keys is the half that matters.  The parser's text is kept, and its error
 * is the `cause`.
 */
function parsedAt(path: string, what: 'duration' | 'size', parse: () => number): number {
  try {
    return parse();
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new ConfigError(`Config at "${path}" is not a valid ${what}: ${reason}`, { cause });
  }
}

export class ConfigError extends Error {
  /**
   * @param options  `cause` keeps the error this one explains — the parser's,
   *   when a file `Config.load` read does not parse.
   */
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ConfigError';
  }
}

function typeError(path: string, expected: string, actual: unknown): ConfigError {
  const actualType = actual === null ? 'null' : Array.isArray(actual) ? 'list' : typeof actual;
  return new ConfigError(`Config at "${path}" is not a ${expected} (got ${actualType})`);
}

/** How the three numeric accessors name themselves in an error message. */
type NumericAccessorKind = 'number' | 'duration' | 'size';

/**
 * The two keys where `+Infinity` is the documented value, mapped to the
 * accessor each is actually read with.
 *
 * `reference.conf` says of both that `Infinity` switches the bound off and
 * that it is *code only*, because HOCON has no `Infinity` literal.  The first
 * shape of {@link requireFinite} read "code only" as "through the options
 * builder", which is wrong by a whole path: `WebsocketPolicy` reads
 * `accept-timeout` with `getDuration` and `ObjectStoragePluginOptions` reads
 * `max-decompressed-bytes` with `getBytes`, so an overrides object — the other
 * thing "code" means, and what `ActorSystemOptions.withConfig` builds — went
 * through this check and was refused.  That narrowed a documented contract
 * three other layers still state: `ConnectionWiring` arms the accept watchdog
 * behind `Number.isFinite`, and both validators admit `Infinity` by name.
 *
 * Keyed on the path *and* the accessor rather than on either alone, because
 * neither key has an unbounded spelling in any other reading: `accept-timeout`
 * read as a plain number, or a sibling leaf in the same block, is a value
 * nothing downstream is built to survive.  `NaN` and `-Infinity` spell nothing
 * anywhere and stay refused here as everywhere else.
 *
 * Lives beside the check rather than in a `Constants.ts`: it is not a tuned
 * bound but the lookup table this function *is*, and the paths come from
 * `ConfigKeys` so a renamed leaf moves it too.
 */
const UNBOUNDED_OPT_OUT_PATHS: ReadonlyMap<string, NumericAccessorKind> = new Map([
  [ConfigKeys.http.websocket.acceptTimeout, 'duration'],
  [ConfigKeys.persistence.snapshotStore.objectStorage.maxDecompressedBytes, 'size'],
]);

/**
 * Refuse a number no consumer downstream can compute with.
 *
 * `NaN` and `±Infinity` are `'number'` to `typeof`, so the three numeric
 * accessors used to short-circuit on them and hand them straight back.  #785
 * gave `parseDuration` and `parseSize` a finite postcondition, but a value that
 * arrives as a *number* never reaches either parser — the accessor returns
 * before the delegation — so that postcondition covered only half the path.
 *
 * Reported through {@link ConfigError} rather than by the parsers' own message
 * because this one can name the **path**, and that is the whole difference the
 * check makes.  A non-finite value gets in via a code-supplied overrides object
 * (`ActorSystemOptions.withConfig`, `Config.fromObject`) — the canonical origin
 * being `Number(process.env.SOME_MS)` with the variable unset, which is a
 * `NaN` produced nowhere near the key it lands on.  It then fails open rather
 * than loudly: `actor-ts.system.shutdown-drain-timeout` has no options
 * validator between the read and `setTimeout`, and a `NaN` there defeats the
 * documented `<= 0` opt-out *and* makes `deadline = Date.now() + NaN`, so the
 * drain budget is silently zero.  A cap read with `getBytes` goes the other
 * way: every comparison against `NaN` is false, so the cap stops capping.
 *
 * The two `Infinity` opt-outs `reference.conf` documents are the one exception,
 * and they are exceptions precisely because they *do* arrive here — see
 * {@link UNBOUNDED_OPT_OUT_PATHS}.
 */
function requireFinite(path: string, expected: NumericAccessorKind, value: number): number {
  if (value === Number.POSITIVE_INFINITY && UNBOUNDED_OPT_OUT_PATHS.get(path) === expected) {
    return value;
  }
  if (!Number.isFinite(value)) {
    throw new ConfigError(`Config at "${path}" is not a finite ${expected} (got ${value})`);
  }
  return value;
}

/**
 * Deep-copy a tree, dropping forbidden keys exactly as `deepMerge` and
 * `stripUndefined` do.  The filter is not decoration: this runs on
 * caller-supplied objects (`Config.fromObject`, and through it
 * `ActorSystemOptions.withConfig` and `Config.load({ overrides })`), where
 * `JSON.parse('{"__proto__":{…}}')` yields an *own* `__proto__` that
 * `Object.entries` reports and the plain `out[key] = …` below would hand to the
 * inherited setter — re-parenting the fresh tree.
 *
 * `path` is where `obj` sits, and given one, every block below the top is held
 * to the rule `Config.fromObject` holds the top to (#1473): a class instance
 * is refused, naming the path, rather than read as a tree.  `toJSON` passes
 * none — its tree came out of a parse or a clone and holds no instance.
 */
function cloneTree(obj: ConfigObject, path?: ReadonlyArray<string>): ConfigObject {
  const out: ConfigObject = {};
  for (const [key, value] of Object.entries(obj)) {
    if (isForbiddenConfigKey(key)) continue;
    const at = path === undefined ? undefined : [...path, key];
    if (Array.isArray(value)) {
      out[key] = value.map((x) => {
        if (at !== undefined) refuseNestedInstance(x, at);
        return isPlainObject(x) ? cloneTree(x as ConfigObject, at) : x;
      }) as ConfigValue[];
    } else {
      if (at !== undefined) refuseNestedInstance(value, at);
      out[key] = isPlainObject(value) ? cloneTree(value as ConfigObject, at) : value;
    }
  }
  return out;
}

/**
 * Throw when `value`, found at `path` below the top of a tree handed to
 * `Config.fromObject`, is a class instance rather than a block or a leaf.
 *
 * The top level has been refused since #1425, and the same defect lived one
 * level down: `{ 'actor-ts': config }` read the `Config`'s private fields as
 * `actor-ts.tree.…`, a `Map` came out an empty block, and a `Date` became a
 * leaf no reader can use — each accepted without a word.  A `Config` here,
 * this copy's or another's, gets the instance message too: a nested one is
 * never merged, so its layers and secret paths would be lost all the same.
 */
function refuseNestedInstance(value: unknown, path: ReadonlyArray<string>): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
  if (isUnresolved(value) || hasPlainPrototype(value)) return;
  throw new ConfigError(
    `Config.fromObject found an instance of ${constructorNameOf(value)} at ${path.join('.')}: `
      + 'the own fields of a class instance are not a configuration tree.  Give that key a plain object or a '
      + 'plain value, or build a Config from the block and merge it.',
  );
}

/**
 * Whether `value` is a spread of a `Config` — `{ ...config }`, of this copy's
 * `Config` or another's, with or without keys beside it (#1473).
 *
 * The brand {@link CONFIG_BRAND} sits on the prototype, so a spread, which
 * copies own keys only, loses it and passes every other plain-object test,
 * carrying the instance's private fields instead of its configuration: read
 * as a tree, the system started as if it had been given none — the #1425
 * defect by the route that change's migration note had advised.  Recognised
 * as carrying every own field a `Config` has, read off a live one so the
 * check follows the class; one of those names alone is an ordinary key.
 */
function isSpreadConfig(value: object): boolean {
  const configFields = Object.keys(Config.empty());
  return configFields.length > 0 && configFields.every((field) => Object.hasOwn(value, field));
}

/** A `Config` that `instanceof` does not recognise: one built by another copy of actor-ts. */
function isConfigOfAnotherCopy(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as { readonly [CONFIG_BRAND]?: unknown })[CONFIG_BRAND] === true;
}

/**
 * Whether `value` was made by an object literal, `JSON.parse` or
 * `Object.create(null)` rather than by a class.
 *
 * Asked of the prototype's prototype rather than compared against
 * `Object.prototype`, so a plain object from another realm — a `vm` context, a
 * worker that built its own — passes too: every realm's `Object.prototype`
 * ends the chain.  What fails is a class instance, whose own fields are not a
 * tree; that covers a `Config` from a copy of actor-ts too old to carry
 * {@link CONFIG_BRAND}.
 */
function hasPlainPrototype(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || Object.getPrototypeOf(prototype) === null;
}

/** The class a refused instance was built by, for the message. */
function constructorNameOf(value: object): string {
  const name: unknown = (value as { readonly constructor?: { readonly name?: unknown } }).constructor?.name;
  return typeof name === 'string' && name !== '' ? name : 'an anonymous class';
}

/**
 * The one read of a config file — `parseFile`'s, and each of the files
 * `load` reads.
 *
 * Synchronous by contract, and ledgered as such in `NoSyncWorkInHandlers`:
 * the configuration is read at startup, before the system that would run on
 * it exists.  One function rather than a read per caller, so a file added to
 * that startup chain adds no site to the ledger.
 *
 * A byte-order mark is dropped.  An editor on Windows may write one, and the
 * parser read it as part of the first key: `Expected a key` at line 1, col 1.
 */
function readConfigFile(path: string): string {
  const text = readFileSync(path, 'utf8');
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

/**
 * The text of a file `load` reads if it is there, or `null` when nothing is
 * at `path` — an empty layer, not an error.
 *
 * The read itself decides, rather than an existence check in front of it:
 * one call, and no window in which the file can go between the check and the
 * read.  `ENOENT` and `ENOTDIR` mean nothing is there.  A directory at the
 * path means nothing is there only where `directoryIsAbsent` says so — the
 * `.env` file, because a Python virtual environment is commonly a directory
 * called `.env`, and a project with one beside it would otherwise fail every
 * start.  For a config file a directory stays an error: it was named, or
 * found, as a file.
 */
function readOptionalConfigFile(path: string, directoryIsAbsent: boolean): string | null {
  try {
    return readConfigFile(path);
  } catch (error) {
    const code = (error as { readonly code?: unknown }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (directoryIsAbsent && code === 'EISDIR') return null;
    throw error;
  }
}

function pathInWorkingDirectory(fileName: string): string | undefined {
  try {
    return resolve(process.cwd(), fileName);
  } catch {
    return undefined;
  }
}

function processEnvironment(): Readonly<Record<string, string | undefined>> {
  return typeof process !== 'undefined' && process.env ? process.env : {};
}

/* -------------------------- Profiles and secrets ------------------------- */

/** The active profile, and what chose it — the refusal names the one to fix. */
type SelectedProfile = {
  readonly name: string;
  readonly selectedBy: string;
};

/**
 * The profile `load` lays over each file: the option, else the environment
 * variable, else none.  Empty means none at both levels — an exported but
 * empty variable is how a shell or a compose file spells "unset", and an
 * empty option is how code overrules the environment without naming another.
 */
function selectedProfile(option: string | undefined, variable: string | undefined): SelectedProfile | null {
  if (option !== undefined) {
    return option === '' ? null : { name: option, selectedBy: 'withProfile / LoadOptions.profile' };
  }
  if (variable === undefined || variable === '') return null;
  return { name: variable, selectedBy: PROFILE_ENVIRONMENT_VARIABLE };
}

/** A way to name one of `load`'s files, and what a message calls it. */
type FileSelector = {
  readonly name: string;
  /** A path; `false` from an option switches the file off; empty or absent falls through. */
  readonly value: string | false | undefined;
};

/** A file `load` reads for one layer, and what chose it. */
type SelectedFile = {
  /** `application file` or `secrets file`, as a refusal names it. */
  readonly description: string;
  readonly path: string | undefined;
  /** Why `load` reads this path, worded to follow "because". */
  readonly selectedBy: string;
};

/**
 * The file `load` reads for one layer — the option, else the environment
 * variable, else `fileName` in the working directory — and why, which a file
 * that cannot be loaded is refused with.
 *
 * The reason matters most for the last case.  A file of that name is read
 * from whatever directory the process starts in, where it may belong to
 * another tool, and a parse error that named neither the file nor that rule
 * left the reader to guess which of two files had failed (#1546).
 */
function selectedFile(description: string, option: FileSelector, variable: FileSelector, fileName: string): SelectedFile {
  // `false` from code reads no such file at all — the way a mesh worker, or a
  // test, keeps a stray file in the working directory out of its load.
  if (option.value === false) return { description, path: undefined, selectedBy: `${option.name} is false` };
  // An empty option falls through like an absent one, as an empty profile
  // already means none.  `!= null` also lets a null from an untyped caller
  // fall through.  The variable arrives through `firstNonEmpty`, which has
  // already read an empty one as unset (#1787).
  if (option.value != null && option.value !== '') {
    return { description, path: option.value, selectedBy: `${option.name} names it` };
  }
  if (typeof variable.value === 'string') {
    return { description, path: variable.value, selectedBy: `${variable.name} names it` };
  }
  return {
    description,
    path: pathInWorkingDirectory(fileName),
    selectedBy:
      `it is ${fileName} in the working directory, which is read whenever neither ${option.name} `
      + `nor ${variable.name} names another file — if that one is not this application's, move it, or name `
      + 'the right one',
  };
}

/**
 * The text of one of `load`'s files, `null` when nothing is at its path, or
 * a refusal naming the file and why it was read.
 *
 * Wrapped, because a read error and the parser's message both say what went
 * wrong but not in which file, and `load` reads several on every start.
 * Shared by the HOCON files and the `.env` file, so all of them are refused
 * the same way.
 */
function readSelectedFile(selected: SelectedFile, path: string, directoryIsAbsent = false): string | null {
  try {
    return readOptionalConfigFile(path, directoryIsAbsent);
  } catch (error) {
    throw refusalOf(selected, path, error);
  }
}

/**
 * The parsed text of one of `load`'s HOCON files, `null` when nothing is at
 * its path, or a refusal naming the file and why it was read.  Only the read
 * and the parse are wrapped: a refusal of the file's profiles names the file
 * already.
 */
function parseSelectedFile(selected: SelectedFile, path: string): ConfigObject | null {
  const text = readSelectedFile(selected, path);
  if (text === null) return null;
  try {
    return parseHocon(text);
  } catch (error) {
    throw refusalOf(selected, path, error);
  }
}

function refusalOf(selected: SelectedFile, path: string, error: unknown): ConfigError {
  return new ConfigError(
    `The ${selected.description} ${path} could not be loaded: `
      + `${error instanceof Error ? error.message : String(error)}.  `
      + `Config.load read it because ${selected.selectedBy}.`,
    { cause: error },
  );
}

/** One file `load` read, parsed and split, before any substitution is resolved. */
type ProfiledFile = {
  /** Everything but the `profiles` block, unresolved. */
  readonly root: ConfigObject;
  /**
   * Every profile the file defines, unresolved, by name — a verbatim copy
   * already followed to the block it copies.
   */
  readonly profiles: ReadonlyMap<string, ConfigObject>;
};

/**
 * Parse the file at `path` and split its `profiles` block off, or `null` when
 * there is no file — an empty layer, not an error, for every one of them.
 *
 * Every profile is checked to be a block here, the active one or not, so a
 * broken production profile fails the first run anywhere rather than the
 * first run in production.  None is resolved: substitutions belong to the
 * pass that knows which profile is active.
 */
function readProfiledFile(selected: SelectedFile): ProfiledFile | null {
  const path = selected.path;
  if (path === undefined) return null;
  const parsed = parseSelectedFile(selected, path);
  if (parsed === null) return null;
  const root: ConfigObject = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key !== PROFILES_ROOT_KEY) root[key] = value;
  }
  const profiles = new Map<string, ConfigObject>();
  if (!Object.hasOwn(parsed, PROFILES_ROOT_KEY)) return { root, profiles };
  const block = parsed[PROFILES_ROOT_KEY];
  if (!isPlainObject(block)) {
    throw new ConfigError(
      `"${PROFILES_ROOT_KEY}" in ${path} is reserved for profile blocks — `
        + `${PROFILES_ROOT_KEY}.<name> { … } — and has to be a block of them, not ${describeValue(block)}`,
    );
  }
  for (const name of Object.keys(block)) profiles.set(name, profileBlock(parsed, block, name, path));
  return { root, profiles };
}

/**
 * `profiles.<name>` of a parsed file as the block of settings it is,
 * following a verbatim copy — `profiles.staging = ${profiles.production}` —
 * to the block it copies.
 *
 * Followed in the unresolved tree rather than resolved, so the copy carries
 * the original's own substitutions and they resolve against the overlay the
 * copy is laid over, exactly as the original's would.
 */
function profileBlock(parsed: ConfigObject, block: ConfigObject, name: string, path: string): ConfigObject {
  const notAProfileCopy = (target: string): ConfigError =>
    new ConfigError(
      `${PROFILES_ROOT_KEY}.${name} in ${path} copies \${${target}}, which is not a `
        + 'block of settings in that file — a profile can copy another profile of its own file, and nothing else',
    );
  let value: ConfigValue | undefined = block[name];
  const followed: string[] = [];
  while (isSubstitution(value)) {
    if (followed.includes(value.path)) {
      throw new ConfigError(`${PROFILES_ROOT_KEY}.${name} in ${path} copies itself through \${${value.path}}`);
    }
    // Only a whole profile: `${profiles.<other>}`.  Any other block of the
    // file — the root's `my-app`, a sub-block of another profile — would lay
    // that block's own keys over the root as if they were root keys.
    const segments = value.path.split('.');
    if (segments.length !== 2 || segments[0] !== PROFILES_ROOT_KEY) throw notAProfileCopy(value.path);
    followed.push(value.path);
    const target: ConfigValue | undefined = unresolvedAt(parsed, value.path);
    value = target === undefined && value.optional ? value.previous : target;
  }
  if (isPlainObject(value)) return value;
  if (followed.length > 0) throw notAProfileCopy(followed[followed.length - 1]!);
  throw new ConfigError(`${PROFILES_ROOT_KEY}.${name} in ${path} has to be a block of settings, not ${describeValue(value)}`);
}

/** The unresolved value at a dotted path, reading own keys of plain objects only. */
function unresolvedAt(tree: ConfigObject, path: string): ConfigValue | undefined {
  let node: ConfigValue | undefined = tree;
  for (const segment of path.split('.')) {
    if (!isPlainObject(node) || !Object.hasOwn(node, segment)) return undefined;
    node = (node as ConfigObject)[segment];
  }
  return node;
}

/** One of the two files a profile may be defined in, for {@link requireDefinedProfile}. */
type ProfileSource = {
  readonly description: string;
  readonly path: string | undefined;
  readonly file: ProfiledFile | null;
};

/**
 * Refuse a profile neither file defines, naming the ones they do.
 *
 * Failing closed is the point: read as "no overlay", a misspelled
 * `ACTOR_TS_PROFILE=prodution` would start a production deployment on the
 * root's development values without a word.
 */
function requireDefinedProfile(profile: SelectedProfile, sources: ReadonlyArray<ProfileSource>): void {
  if (sources.some((source) => source.file?.profiles.has(profile.name) === true)) return;
  const defined = [...new Set(sources.flatMap((source) => [...(source.file?.profiles.keys() ?? [])]))].sort();
  const searched = sources
    .map((source) => `the ${source.description} (${source.path ?? 'none'}${source.file === null ? ', not found' : ''})`)
    .join(' or ');
  throw new ConfigError(
    `Config profile "${profile.name}" (selected by ${profile.selectedBy}) is not defined: there is no `
      + `${PROFILES_ROOT_KEY}.${profile.name} block in ${searched}.  Defined profiles: `
      + `${defined.length === 0 ? 'none' : defined.join(', ')}.`,
  );
}

/** One file's contribution to the merge, and its two layers. */
type ResolvedProfiledFile = {
  /** The root with the active profile laid over it, resolved — what the file contributes. */
  readonly effective: ConfigObject;
  /** The root's own keys, resolved in the same pass. */
  readonly root: ConfigObject;
  /** The active profile's own keys, resolved in the same pass. */
  readonly profile: ConfigObject;
  /** Leaf path (`pathKey`-encoded) → the variables that supplied it in the root (#1788). */
  readonly rootVariables: ReadonlyMap<string, ReadonlySet<string>>;
  /** The same for the active profile's keys. */
  readonly profileVariables: ReadonlyMap<string, ReadonlySet<string>>;
};

/**
 * Lay the active profile over the file's root, then resolve — the root and
 * the profile in that same pass.
 *
 * Overlay first, so an alias in the root follows the profile:
 * `primary-host = ${my-app.host}` reads the production host when production
 * sets one.  Still per file (#1071), so a substitution reaches its own file
 * and the environment, never another layer.
 *
 * The two parts are resolved inside the same tree because a substitution
 * path is absolute: resolved on its own, a root alias would read the root's
 * value of its target, not the one the file produced.  They sit under the
 * reserved `profiles` key, which the overlay no longer has and which no
 * substitution may read (refused below), so the scratch cannot collide with
 * a key of the file or be spliced into one of its values.
 */
function resolveProfiledFile(
  file: ProfiledFile | null,
  path: string | undefined,
  profile: string | null,
  scope: ResolutionScope,
): ResolvedProfiledFile {
  if (file === null) return { effective: {}, root: {}, profile: {}, rootVariables: new Map(), profileVariables: new Map() };
  const overlay = profile === null ? {} : (file.profiles.get(profile) ?? {});
  refuseProfilesReference(file.root, path);
  refuseProfilesReference(overlay, path);
  const scratch: ConfigObject = {
    ...deepMerge(file.root, overlay),
    [PROFILES_ROOT_KEY]: { root: file.root, profile: overlay },
  };
  const { tree: resolved, variablesByPath } = resolveLayer(scratch, scope);
  const parts = resolved[PROFILES_ROOT_KEY] as ConfigObject;
  const effective: ConfigObject = {};
  for (const [key, value] of Object.entries(resolved)) {
    if (key !== PROFILES_ROOT_KEY) effective[key] = value;
  }
  return {
    effective: stripUndefined(effective),
    root: stripUndefined(parts['root'] as ConfigObject),
    profile: stripUndefined(parts['profile'] as ConfigObject),
    rootVariables: variablesUnder(variablesByPath, [PROFILES_ROOT_KEY, 'root']),
    profileVariables: variablesUnder(variablesByPath, [PROFILES_ROOT_KEY, 'profile']),
  };
}

/**
 * The value `name` has in the first of `sources` that holds one that is not
 * empty — how `load` reads the names it uses itself, with the same rule a
 * substitution follows (#1787).
 */
function firstNonEmpty(sources: ReadonlyArray<Readonly<Record<string, string | undefined>>>, name: string): string | undefined {
  for (const source of sources) {
    const value = Object.hasOwn(source, name) ? source[name] : undefined;
    if (value !== undefined && value !== '') return value;
  }
  return undefined;
}

/**
 * The resolved layers beneath the file `load` resolves next: their merged
 * tree, which a substitution reads when the file has no such key, and which
 * variables supplied each of its leaves, which such a read carries along
 * (#1785, #1788).  Lowest layer first, so a higher layer's provenance for a
 * path replaces a lower one's, as its value does in the merge.
 */
class LayersBeneath {
  private tree: ConfigObject;
  private readonly variables = new Map<string, ReadonlySet<string>>();

  constructor(bundledReference: ConfigObject) {
    this.tree = bundledReference;
  }

  add(file: ResolvedProfiledFile): void {
    this.tree = deepMerge(this.tree, file.effective);
    // The profile wins over the root within a file, so it is laid on last.
    for (const layer of [file.rootVariables, file.profileVariables]) {
      for (const [key, names] of layer) this.variables.set(key, names);
    }
  }

  scope(environment: ReadonlyArray<Readonly<Record<string, string | undefined>>>): ResolutionScope {
    const tree = this.tree;
    const variables = new Map(this.variables);
    return {
      environment,
      fallback: tree,
      fallbackVariables: (path) => variables.get(JSON.stringify(path)) ?? [],
    };
  }
}

/** What a file's substitutions may read besides the file itself (#1785). */
type ResolutionScope = {
  /** The real environment first, then the `.env` file's variables. */
  readonly environment: ReadonlyArray<Readonly<Record<string, string | undefined>>>;
  /** The resolved layers beneath this file, merged — read only, never merged into the file's layers. */
  readonly fallback: ConfigObject;
  /** Which variables supplied a path of {@link fallback}, in the layers beneath. */
  readonly fallbackVariables: (path: readonly string[]) => Iterable<string>;
};

/**
 * The entries of `variables` under `prefix`, re-rooted at it — the provenance
 * of one part of `resolveProfiledFile`'s scratch tree, as its own layer's.
 */
function variablesUnder(
  variables: ReadonlyMap<string, ReadonlySet<string>>,
  prefix: readonly string[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, ReadonlySet<string>>();
  for (const [key, names] of variables) {
    const path = JSON.parse(key) as string[];
    if (path.length > prefix.length && prefix.every((segment, index) => path[index] === segment)) {
      out.set(JSON.stringify(path.slice(prefix.length)), names);
    }
  }
  return out;
}

/**
 * Every path any of `maps` records, with the names all of them record for it
 * (#1788).  A union and not an overlay: a leaf a higher layer replaced still
 * names the variable a lower one read, because whether the value that won
 * is the secret is not something the renderers can know — they withhold by
 * any layer, as they do for the secrets file.
 */
function unionOfVariables(
  maps: ReadonlyArray<ReadonlyMap<string, ReadonlySet<string>>>,
): ReadonlyMap<string, ReadonlySet<string>> {
  const filled = maps.filter((map) => map.size > 0);
  if (filled.length <= 1) return filled[0] ?? NO_VARIABLES;
  const out = new Map<string, Set<string>>();
  for (const map of filled) {
    for (const [path, names] of map) {
      const into = out.get(path) ?? new Set<string>();
      for (const name of names) into.add(name);
      out.set(path, into);
    }
  }
  return out;
}

/**
 * Refuse a substitution that reads the `profiles` block.
 *
 * The block is gone before the file resolves, so such a reference could only
 * ever fail as an unresolved one — or, as the bare `${profiles}`, read the
 * scratch `resolveProfiledFile` resolves in.  Said here by name instead.  A
 * whole-profile copy is not a reference of this kind: it is followed when the
 * file is read, before anything resolves.
 */
function refuseProfilesReference(tree: ConfigObject, path: string | undefined): void {
  const reference = profilesReferenceIn(tree);
  if (reference === null) return;
  throw new ConfigError(
    `\${${reference}} in ${path ?? 'a config file'} reads the ${PROFILES_ROOT_KEY} block, which Config.load `
      + 'strips before it resolves the file.  A substitution may read the root of its own file — with the '
      + `active profile laid over it — and the environment; a whole profile can be copied with `
      + `${PROFILES_ROOT_KEY}.<name> = \${${PROFILES_ROOT_KEY}.<other>}.`,
  );
}

/** The path of the first substitution in `value` that reads the `profiles` block, or `null`. */
function profilesReferenceIn(value: ConfigValue | undefined): string | null {
  if (isSubstitution(value)) {
    if (value.path === PROFILES_ROOT_KEY || value.path.startsWith(`${PROFILES_ROOT_KEY}.`)) return value.path;
    return profilesReferenceIn(value.previous);
  }
  if (isConcatenation(value)) {
    for (const piece of value.pieces) {
      const reference = typeof piece === 'string' ? null : profilesReferenceIn(piece);
      if (reference !== null) return reference;
    }
    return profilesReferenceIn(value.previous);
  }
  const children = Array.isArray(value) ? value : isPlainObject(value) ? Object.values(value) : [];
  for (const child of children) {
    const reference = profilesReferenceIn(child);
    if (reference !== null) return reference;
  }
  return null;
}

/** A value's kind, for a refusal that has to say what it found instead. */
function describeValue(value: ConfigValue | undefined): string {
  if (value === undefined) return 'nothing';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  if (isSubstitution(value)) return `\${${value.path}}`;
  if (isConcatenation(value)) return 'a string built from substitutions';
  return `a ${typeof value}`;
}

/** Re-exports for callers that want to build Configs without using the class. */
export { deepMerge, isPlainObject, parseHocon, resolveSubstitutions };
export type { ConfigObject, ConfigValue } from './HoconParser.js';
