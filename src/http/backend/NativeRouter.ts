/**
 * The route table of the native backend (#413): the DSL's pattern dialect —
 * literal segments, `:name` parameters and a trailing `/*` — matched without a
 * framework underneath.
 *
 * **Precedence is per segment, literal before parameter before wildcard**, the
 * order find-my-way gives the Fastify backend, so `/users/me` beside
 * `/users/:id` answers `/users/me` with the literal route whichever was
 * registered first.  The search backtracks: a literal branch that dead-ends
 * deeper down falls back to the parameter branch at its level, so a route is
 * never shadowed by a sibling that cannot finish the match.
 *
 * **A parameter matches one non-empty segment**, percent-decoded — a malformed
 * escape is kept as it came rather than refused, so a client cannot turn a
 * stray `%` into a 500.  **A wildcard matches the rest of the path after its
 * slash**, the empty rest included (`/assets/` for `/assets/*`) but not the
 * bare prefix (`/assets`), and its value stays encoded: the static-file layer
 * decodes it itself, every layer at once, before it validates (`StaticPath`).
 *
 * Matching is strict about trailing slashes, like Fastify and Hono: `/users/`
 * is not `/users`.
 */

/** One registered value and the parameter names its pattern binds, in order. */
type Leaf<T> = {
  readonly value: T;
  readonly parameterNames: readonly string[];
};

/** One level of the trie: what a segment at this depth can be. */
type RouterNode<T> = {
  readonly literals: Map<string, RouterNode<T>>;
  /** One child for every `:name` at this depth — the names may differ per route, the position may not. */
  parameter: RouterNode<T> | undefined;
  /** Methods registered with a trailing `/*` at this depth. */
  readonly wildcard: Map<string, Leaf<T>>;
  /** Methods whose pattern ends exactly here. */
  readonly terminal: Map<string, Leaf<T>>;
};

/** A successful lookup: the registered value and the parameters its pattern bound. */
export type RouteMatch<T> = {
  readonly value: T;
  readonly params: Readonly<Record<string, string>>;
};

function emptyNode<T>(): RouterNode<T> {
  return { literals: new Map(), parameter: undefined, wildcard: new Map(), terminal: new Map() };
}

/**
 * The segments of a path or pattern, split on every `/` after the leading one:
 * `/` is one empty segment, `/a/` is `a` and an empty one.  Uniform on both
 * sides, so `/` is a literal route like any other and `/*` answers `/` with an
 * empty rest.
 */
function segmentsOf(path: string): string[] {
  return (path.startsWith('/') ? path.slice(1) : path).split('/');
}

/** `decodeURIComponent`, or the input itself when it holds a malformed escape. */
function decodedSegment(segment: string): string {
  if (!segment.includes('%')) return segment;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** A trie of `method + pattern` registrations; see the module comment for its matching rules. */
export class NativeRouter<T> {
  private readonly root: RouterNode<T> = emptyNode();

  /**
   * Register `value` under `method` and `pattern`.  Returns `false`, leaving the
   * table as it was, when the pair is already taken — the caller words the
   * refusal, since each backend names itself in it (#759).  A pattern whose
   * parameter names collide with each other is refused outright: one of the two
   * values would be lost.
   */
  add(method: string, pattern: string, value: T): boolean {
    const segments = segmentsOf(pattern);
    const wildcard = segments.at(-1) === '*';
    if (wildcard) segments.pop();
    const parameterNames: string[] = [];
    let node = this.root;
    for (const segment of segments) {
      if (segment.startsWith(':') && segment.length > 1) {
        parameterNames.push(segment.slice(1));
        node.parameter ??= emptyNode();
        node = node.parameter;
        continue;
      }
      let next = node.literals.get(segment);
      if (next === undefined) {
        next = emptyNode();
        node.literals.set(segment, next);
      }
      node = next;
    }
    if (new Set(parameterNames).size !== parameterNames.length || parameterNames.includes('*')) {
      throw new Error(`Route pattern "${pattern}" binds the same parameter name twice.`);
    }
    const slot = wildcard ? node.wildcard : node.terminal;
    if (slot.has(method)) return false;
    slot.set(method, { value, parameterNames });
    return true;
  }

  /** The value registered for `method` that matches `path`, by the precedence the module comment states. */
  match(method: string, path: string): RouteMatch<T> | undefined {
    const segments = segmentsOf(path);
    const captured: string[] = [];
    return this.search(this.root, segments, 0, method, captured);
  }

  /** Depth-first, literal before parameter before wildcard, backtracking out of a branch that cannot finish. */
  private search(
    node: RouterNode<T>,
    segments: readonly string[],
    index: number,
    method: string,
    captured: string[],
  ): RouteMatch<T> | undefined {
    if (index === segments.length) {
      const leaf = node.terminal.get(method);
      if (leaf !== undefined) return matchOf(leaf, captured);
      // `/assets/*` does not answer `/assets`: the wildcard needs its slash.
      return undefined;
    }
    const segment = segments[index]!;
    const literal = node.literals.get(segment);
    if (literal !== undefined) {
      const found = this.search(literal, segments, index + 1, method, captured);
      if (found !== undefined) return found;
    }
    if (node.parameter !== undefined && segment !== '') {
      captured.push(decodedSegment(segment));
      const found = this.search(node.parameter, segments, index + 1, method, captured);
      if (found !== undefined) return found;
      captured.pop();
    }
    const wildcard = node.wildcard.get(method);
    if (wildcard !== undefined) {
      const rest = segments.slice(index).join('/');
      return matchOf(wildcard, captured, rest);
    }
    return undefined;
  }
}

/** A leaf's value with its parameter names zipped to the captured segments — and `*` when a wildcard matched. */
function matchOf<T>(leaf: Leaf<T>, captured: readonly string[], rest?: string): RouteMatch<T> {
  const params: Record<string, string> = {};
  // Defined rather than assigned, like the query parameters: a parameter
  // named `__proto__` is an own parameter, not a prototype write.
  leaf.parameterNames.forEach((name, position) => {
    Object.defineProperty(params, name, {
      value: captured[position] ?? '',
      enumerable: true,
      writable: true,
      configurable: true,
    });
  });
  if (rest !== undefined) params['*'] = rest;
  return { value: leaf.value, params };
}
