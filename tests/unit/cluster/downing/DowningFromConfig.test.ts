/**
 * #838 — `actor-ts.cluster.split-brain-resolver` selects a `DowningProvider`.
 *
 * Every assertion here goes through `Config.parseString`, never
 * `Config.fromObject({'actor-ts.x.y': …})`: the latter keeps the dotted string
 * as one literal top-level key, so `hasPath` would descend the *nested*
 * reference tree instead and read the shipped `off` — a test that asserts
 * nothing and passes.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Config, ConfigError } from '../../../../src/config/Config.js';
import { _substituteLeaseBackendForTest } from '../../../../src/coordination/LeaseFromConfig.js';
import type { ConfiguredLeaseOptions } from '../../../../src/coordination/LeaseFromConfig.js';
import type { Lease } from '../../../../src/coordination/Lease.js';
import { InMemoryLease, inMemoryLeaseStore } from '../../../../src/coordination/leases/InMemoryLease.js';
import {
  DEFAULT_SPLIT_BRAIN_RESOLVER_STRATEGY,
  readDowningFromConfig,
} from '../../../../src/cluster/downing/DowningFromConfig.js';
import { KeepMajority } from '../../../../src/cluster/downing/KeepMajority.js';
import { KeepOldest } from '../../../../src/cluster/downing/KeepOldest.js';
import { KeepReferee } from '../../../../src/cluster/downing/KeepReferee.js';
import { StaticQuorum } from '../../../../src/cluster/downing/StaticQuorum.js';
import { addrKey } from '../../../../src/cluster/downing/DowningProvider.js';
import type { ClusterPartitionView, DowningProvider } from '../../../../src/cluster/downing/DowningProvider.js';
import { Member } from '../../../../src/cluster/Member.js';
import { NodeAddress } from '../../../../src/cluster/NodeAddress.js';
import { awaitCondition } from '../../../util/AwaitCondition.js';
import { expectExactOptions } from '../../../util/ExactOptions.js';

const address = (port: number): NodeAddress => new NodeAddress('sys', 'h', port);

/** An `up` member at `sys@h:<port>`, optionally role-tagged. */
const member = (port: number, roles: string[] = []): Member =>
  new Member(address(port), 'up', Date.now(), roles);

/** A view of `members` in which everything in `unreachablePorts` is silent. */
function view(members: Member[], unreachablePorts: number[], selfPort: number): ClusterPartitionView {
  return {
    allMembers: members,
    unreachable: new Set(
      members.filter((m) => unreachablePorts.includes(m.address.port)).map(addrKey),
    ),
    self: address(selfPort),
  };
}

describe('readDowningFromConfig', () => {
  test('an absent block selects nothing', () => {
    expect(readDowningFromConfig(Config.empty())).toBeUndefined();
  });

  test('the shipped default selects nothing', () => {
    // Load-bearing rather than cosmetic: `readClusterOptionsFromConfig` only
    // writes `downing` when this answers, so `off` returning `undefined` is
    // what keeps the reference config's merged options free of the key.
    expect(DEFAULT_SPLIT_BRAIN_RESOLVER_STRATEGY).toBe('off');
    expect(readDowningFromConfig(Config.loadReference())).toBeUndefined();
  });

  test('an explicit off behaves exactly like an absent key', () => {
    // A file that spells the default out must behave like one that omits it,
    // or every deployment that copied reference.conf wholesale would differ
    // from one that did not (#841).
    const configured = Config.parseString(
      'actor-ts.cluster.split-brain-resolver.active-strategy = off',
    );

    expect(readDowningFromConfig(configured)).toBeUndefined();
  });

  test('keep-majority is built, and it is the strategy it says', () => {
    const configured = Config.parseString(
      'actor-ts.cluster.split-brain-resolver.active-strategy = keep-majority',
    );

    const provider = readDowningFromConfig(configured);

    expect(provider).toBeInstanceOf(KeepMajority);
    // `instanceof` alone would pass for a KeepMajority built with the wrong
    // options, so the decision is exercised too: 2 reachable of 3 is a
    // majority, and the silent one is downed.
    expect(provider!.decide(view([member(1), member(2), member(3)], [3], 1)))
      .toEqual(new Set(['sys@h:3']));
  });

  test('the role narrows the candidate set the strategy arbitrates over', () => {
    const configured = Config.parseString(`
      actor-ts.cluster.split-brain-resolver {
        active-strategy    = keep-majority
        keep-majority.role = backend
      }
    `);

    const provider = readDowningFromConfig(configured)!;

    // Only the two `backend` members count, so this node is on a 1-of-2 side
    // — no majority either way, and `KeepMajority` downs its own side.  The
    // untagged member at :9 is invisible to the arithmetic, which is exactly
    // what the role does and what a reader dropping it would break.
    expect(provider.decide(view([member(1, ['backend']), member(2, ['backend']), member(9)], [2], 1)))
      .toEqual(new Set(['sys@h:1']));
  });

  test('an empty role is dropped rather than passed through', () => {
    // `""` is the shape the key ships with, not a value.  It reaches the same
    // decision as no role at all — the assertion is that the untagged member
    // is still counted, which a literal `role: ''` would also give, so the
    // pin that matters is the one below on the constructed options.
    const configured = Config.parseString(`
      actor-ts.cluster.split-brain-resolver {
        active-strategy    = keep-majority
        keep-majority.role = ""
      }
    `);

    const provider = readDowningFromConfig(configured)!;

    expect(provider.decide(view([member(1), member(2), member(3)], [3], 1)))
      .toEqual(new Set(['sys@h:3']));
    // The pin that tells the two apart: the strategy is built with no role at
    // all, where `role: ''` or an own `role: undefined` would differ.
    expectExactOptions(provider, new KeepMajority());
  });

  test('over the reference config, each strategy carries only what its block sets', () => {
    // The reference ships every strategy's role as `""`, so this is the shape
    // every node that selects a strategy and edits nothing else is built
    // from.  Own keys are compared as well as values: `toEqual` alone passes
    // a reader that hands the empty role on, or writes it as `undefined`.
    const over = (overlay: string): Config => Config.loadReference().merge(Config.parseString(overlay));
    const resolver = 'actor-ts.cluster.split-brain-resolver';

    expectExactOptions(readDowningFromConfig(Config.loadReference()), undefined);
    expectExactOptions(
      readDowningFromConfig(over(`${resolver}.active-strategy = keep-majority`)),
      new KeepMajority(),
    );
    expectExactOptions(
      readDowningFromConfig(over(`${resolver}.active-strategy = keep-oldest`)),
      new KeepOldest({ downIfAlone: true }),
    );
    expectExactOptions(
      readDowningFromConfig(over(`
        ${resolver}.active-strategy = static-quorum
        ${resolver}.static-quorum.quorum-size = 3
      `)),
      new StaticQuorum({ quorumSize: 3 }),
    );
    expectExactOptions(
      readDowningFromConfig(over(`
        ${resolver}.active-strategy = keep-referee
        ${resolver}.keep-referee.referee-address = "sys@h:2"
        ${resolver}.keep-referee.down-all-if-below-quorum = 3
      `)),
      new KeepReferee({ refereeAddress: 'sys@h:2', downAllIfBelowQuorum: 3 }),
    );
  });

  test('keep-oldest is built, and the lowest address wins', () => {
    const configured = Config.parseString(
      'actor-ts.cluster.split-brain-resolver.active-strategy = keep-oldest',
    );

    const provider = readDowningFromConfig(configured);

    expect(provider).toBeInstanceOf(KeepOldest);
    // :1 sorts first and is on this side, so the silent :2 loses.
    expect(provider!.decide(view([member(1), member(2)], [2], 1)))
      .toEqual(new Set(['sys@h:2']));
  });

  test('keep-oldest reads down-if-alone, and a crash of the oldest then leaves the rest running (#932)', () => {
    const resolver = 'actor-ts.cluster.split-brain-resolver';
    const over = (overlay: string): Config => Config.loadReference().merge(Config.parseString(overlay));
    const crashedOldest = view([member(1), member(2), member(3)], [1], 2);

    // Shipped on: the oldest, alone on its side, is the one that goes.
    const shipped = readDowningFromConfig(over(`${resolver}.active-strategy = keep-oldest`));
    expect(shipped!.decide(crashedOldest)).toEqual(new Set(['sys@h:1']));

    // Off: the side holding the oldest survives, and nothing else does.
    const strict = readDowningFromConfig(over(`
      ${resolver}.active-strategy = keep-oldest
      ${resolver}.keep-oldest.down-if-alone = off
    `));
    expectExactOptions(strict, new KeepOldest({ downIfAlone: false }));
    expect(strict!.decide(crashedOldest)).toEqual(new Set(['sys@h:2', 'sys@h:3']));
  });

  test('static-quorum is built from its quorum size', () => {
    const configured = Config.parseString(`
      actor-ts.cluster.split-brain-resolver {
        active-strategy           = static-quorum
        static-quorum.quorum-size = 2
      }
    `);

    const provider = readDowningFromConfig(configured);

    expect(provider).toBeInstanceOf(StaticQuorum);
    // 2 reachable meets the quorum, so the silent side goes.
    expect(provider!.decide(view([member(1), member(2), member(3)], [3], 1)))
      .toEqual(new Set(['sys@h:3']));
    // …and 1 reachable does not, so this side downs itself.  Two directions,
    // because a quorum read as `undefined` or `NaN` would pass the first.
    expect(provider!.decide(view([member(1), member(2), member(3)], [2, 3], 1)))
      .toEqual(new Set(['sys@h:1']));
  });

  test('static-quorum without a quorum size is refused, naming the key', () => {
    const configured = Config.parseString(
      'actor-ts.cluster.split-brain-resolver.active-strategy = static-quorum',
    );

    expect(() => readDowningFromConfig(configured)).toThrow(ConfigError);
    expect(() => readDowningFromConfig(configured))
      .toThrow(/actor-ts\.cluster\.split-brain-resolver\.static-quorum\.quorum-size/);
  });

  test('an out-of-range quorum size is refused with the config path in it', () => {
    // `StaticQuorumOptionsValidator` owns the bound and its message names a
    // *field*; the reader widens that to the line an operator has to edit.
    const configured = Config.parseString(`
      actor-ts.cluster.split-brain-resolver {
        active-strategy           = static-quorum
        static-quorum.quorum-size = 0
      }
    `);

    expect(() => readDowningFromConfig(configured)).toThrow(ConfigError);
    expect(() => readDowningFromConfig(configured))
      .toThrow(/actor-ts\.cluster\.split-brain-resolver\.static-quorum\.quorum-size/);
  });

  test('keep-referee is built from the referee address', () => {
    const configured = Config.parseString(`
      actor-ts.cluster.split-brain-resolver {
        active-strategy              = keep-referee
        keep-referee.referee-address = "sys@h:2"
      }
    `);

    const provider = readDowningFromConfig(configured);

    expect(provider).toBeInstanceOf(KeepReferee);
    // The referee is reachable, so the other side loses.
    expect(provider!.decide(view([member(1), member(2), member(3)], [3], 1)))
      .toEqual(new Set(['sys@h:3']));
    // The referee is on the far side, so this one downs itself.
    expect(provider!.decide(view([member(1), member(2), member(3)], [2], 1)))
      .toEqual(new Set(['sys@h:1', 'sys@h:3']));
  });

  test('keep-referee refuses a referee address no member can have, naming the key (#1758)', () => {
    for (const refereeAddress of ['actor-ts://sys@h:2', 'h:2']) {
      const configured = Config.parseString(`
        actor-ts.cluster.split-brain-resolver {
          active-strategy              = keep-referee
          keep-referee.referee-address = "${refereeAddress}"
        }
      `);

      expect(() => readDowningFromConfig(configured))
        .toThrow(/keep-referee.referee-address.*system@host:port/);
    }
  });

  test('keep-referee reads the optional extra quorum too', () => {
    const configured = Config.parseString(`
      actor-ts.cluster.split-brain-resolver {
        active-strategy                       = keep-referee
        keep-referee.referee-address          = "sys@h:2"
        keep-referee.down-all-if-below-quorum = 3
      }
    `);

    const provider = readDowningFromConfig(configured)!;

    // Referee reachable but only 2 on its side, below the 3 asked for: down
    // everyone rather than run on a shaky majority.  Without the key being
    // read this would be `{sys@h:3}` instead.
    expect(provider.decide(view([member(1), member(2), member(3)], [3], 1)))
      .toEqual(new Set(['sys@h:1', 'sys@h:2', 'sys@h:3']));
  });

  test('keep-referee without an address is refused, naming the key', () => {
    const configured = Config.parseString(
      'actor-ts.cluster.split-brain-resolver.active-strategy = keep-referee',
    );

    expect(() => readDowningFromConfig(configured)).toThrow(ConfigError);
    expect(() => readDowningFromConfig(configured))
      .toThrow(/actor-ts\.cluster\.split-brain-resolver\.keep-referee\.referee-address/);
  });

  test('lease-majority with no lease backend is refused, naming the strategy and the backend key', () => {
    // The shipped `coordination.lease.backend = none` builds nothing, and a
    // strategy with no lease to arbitrate through would advertise split-brain
    // protection that is not there — so the join refuses rather than starting.
    const configured = Config.loadReference().merge(Config.parseString(
      'actor-ts.cluster.split-brain-resolver.active-strategy = lease-majority',
    ));

    expect(() => readDowningFromConfig(configured)).toThrow(ConfigError);
    expect(() => readDowningFromConfig(configured)).toThrow(
      /active-strategy = lease-majority asks for a lease built from configuration, but actor-ts\.coordination\.lease\.backend = none/,
    );
  });

  test('lease-majority builds its lease at its first decision, from the address that decision carries', () => {
    // The provider exists before the node's address does, so nothing is built
    // at the join; the first view brings `self`, and the lease is named after
    // the system and owned by that address.
    const built: Array<{ readonly name: string; readonly owner: string }> = [];
    const restore = _substituteLeaseBackendForTest((options) => {
      built.push({ name: options.name, owner: options.owner });
      return { acquire: async () => false, release: async () => {}, checkAlive: () => false, onLost: () => () => {} };
    });
    try {
      const configured = Config.parseString(`
        actor-ts.coordination.lease { backend = kubernetes, ttl = 15s }
        actor-ts.cluster.split-brain-resolver.active-strategy = lease-majority
      `);
      const provider = readDowningFromConfig(configured)!;
      expect(built).toEqual([]);

      // 2 of 3 reachable: decided on membership alone, but the lease exists now.
      expect(provider.decide(view([member(1), member(2), member(3)], [3], 1))).toEqual(new Set(['sys@h:3']));
      expect(built).toEqual([{ name: 'sys-split-brain-resolver', owner: 'sys@h:1' }]);

      provider.decide(view([member(1), member(2), member(3)], [3], 1));
      expect(built).toHaveLength(1);
    } finally {
      restore();
    }
  });

  test('a lease-majority block is refused whole, whatever it holds', () => {
    // Its lease comes from the coordination block and its role is code; a
    // `lease-name` or a `role` here would read as a setting in force.
    for (const leaf of ['lease-name = "arbiter"', 'role = backend']) {
      const configured = Config.parseString(`actor-ts.cluster.split-brain-resolver.lease-majority.${leaf}`);
      expect(() => readDowningFromConfig(configured)).toThrow(
        /^actor-ts\.cluster\.split-brain-resolver\.lease-majority is read by nothing/,
      );
    }
  });

  test('the coordination block is checked at every join, whatever the strategy', () => {
    // Otherwise a misspelt backend would wait for the first consumer that asks.
    const configured = Config.parseString(`
      actor-ts.coordination.lease.backend = kubernets
      actor-ts.cluster.split-brain-resolver.active-strategy = keep-majority
    `);

    expect(() => readDowningFromConfig(configured)).toThrow(/actor-ts\.coordination\.lease\.backend must be one of/);
  });

  test('an unknown strategy is refused, listing the legal values', () => {
    const configured = Config.parseString(
      'actor-ts.cluster.split-brain-resolver.active-strategy = keep-majorty',
    );

    expect(() => readDowningFromConfig(configured)).toThrow(ConfigError);
    expect(() => readDowningFromConfig(configured))
      .toThrow(/off \| keep-majority \| keep-oldest \| keep-referee \| static-quorum \| lease-majority/);
    expect(() => readDowningFromConfig(configured))
      .toThrow(/actor-ts\.cluster\.split-brain-resolver\.active-strategy/);
  });

  test('off is read as a string, not coerced to a boolean', () => {
    // `HoconParser` maps only true/false/null/numbers, so `off` arrives as
    // `'off'` — but `Config.getBoolean` *would* coerce it.  Reading the key
    // that way would turn every strategy name into a type error rather than a
    // selection, so the accessor is pinned here.
    const reference = Config.loadReference();

    expect(reference.getString('actor-ts.cluster.split-brain-resolver.active-strategy'))
      .toBe('off');
    expect(reference.getBoolean('actor-ts.cluster.split-brain-resolver.active-strategy'))
      .toBe(false);
  });
});

describe('a lease-majority provider built from configuration gives its lease back (#1454)', () => {
  /**
   * The backend seam builds an `InMemoryLease` from exactly what the
   * Kubernetes backend would be handed — the name, the owner and the scheduler
   * the renewal is armed on — so the record lives in the shared store, where a
   * foreign owner can be asked whether it is free.
   */
  const RECORD = 'sys-split-brain-resolver';
  const handed: ConfiguredLeaseOptions[] = [];
  let restore: () => void = () => {};
  beforeEach(() => {
    inMemoryLeaseStore._clear();
    handed.length = 0;
    restore = _substituteLeaseBackendForTest((options, config) => {
      handed.push(options);
      return new InMemoryLease(options, config);
    });
  });
  afterEach(() => { restore(); });

  function configuredProvider(): DowningProvider {
    const configured = Config.parseString(`
      actor-ts.coordination.lease { backend = kubernetes, ttl = 15s }
      actor-ts.cluster.split-brain-resolver.active-strategy = lease-majority
    `);
    return readDowningFromConfig(configured)!;
  }

  /** Two members, `sys@h:2` silent, seen from `sys@h:1`: the even split only the lease decides. */
  const evenSplit = (): ClusterPartitionView => view([member(1), member(2)], [2], 1);

  /** Whether another owner could take the record right now; a record it takes is given straight back. */
  function foreignOwnerCanTake(): boolean {
    const now = Date.now();
    const version = inMemoryLeaseStore.tryAcquire(RECORD, 'foreign-owner', now + 1_000, now);
    if (version > 0) inMemoryLeaseStore.release(RECORD, 'foreign-owner');
    return version > 0;
  }

  async function wonArbitration(provider: DowningProvider): Promise<void> {
    expect(provider.decide(evenSplit())).toEqual(new Set());
    await awaitCondition(() => provider.decide(evenSplit()).size > 0, { label: 'the arbitration was won' });
    expect(provider.decide(evenSplit())).toEqual(new Set(['sys@h:2']));
  }

  test('shutdown releases a won lease and shuts down the scheduler its renewal runs on', async () => {
    const provider = configuredProvider();
    await wonArbitration(provider);
    expect(foreignOwnerCanTake()).toBe(false);
    expect(handed).toHaveLength(1);
    // Spied after the build, which is when the provider hands it over; the
    // spy calls through, so the scheduler really is shut down.
    const schedulerShutdown = spyOn(handed[0]!.scheduler, 'shutdown');
    try {
      await provider.shutdown?.();
      expect(schedulerShutdown).toHaveBeenCalledTimes(1);
    } finally {
      schedulerShutdown.mockRestore();
    }

    // Released, not waiting out its TTL: the next owner gets it at once.
    expect(foreignOwnerCanTake()).toBe(true);
    expect(provider.decide(evenSplit())).toEqual(new Set());
  });

  test('a provider shut down before its first decision builds no lease and decides nothing', async () => {
    const provider = configuredProvider();

    await provider.shutdown?.();

    expect(provider.decide(evenSplit())).toEqual(new Set());
    expect(handed).toEqual([]);
  });

  test('a self-down binding handed over after the first decision still reaches the strategy', async () => {
    // `Cluster` binds before it ever asks, but the binding is part of the
    // provider contract, and this provider only builds its strategy at that
    // first decision — so a later binding has to be passed on, not just kept.
    restore();
    const lostHandlers: Array<(reason: string) => void> = [];
    restore = _substituteLeaseBackendForTest((options, config) => {
      const lease: Lease = new InMemoryLease(options, config);
      return {
        acquire: () => lease.acquire(),
        release: () => lease.release(),
        checkAlive: () => lease.checkAlive(),
        onLost: (handler) => {
          lostHandlers.push(handler);
          return () => { /* the fixture reports a loss by hand */ };
        },
      };
    });
    const provider = configuredProvider();
    await wonArbitration(provider);
    const downs: string[] = [];
    provider.bindSelfDown?.((reason) => { downs.push(reason); });

    for (const handler of lostHandlers) handler('the record was taken over');

    expect(downs).toHaveLength(1);
    expect(downs[0]).toContain('the record was taken over');
    await provider.shutdown?.();
  });

  test('a release that fails still leaves nothing armed', async () => {
    restore();
    const captured: { scheduler: ConfiguredLeaseOptions['scheduler'] | null } = { scheduler: null };
    restore = _substituteLeaseBackendForTest((options, config) => {
      captured.scheduler = options.scheduler;
      const lease: Lease = new InMemoryLease(options, config);
      return {
        acquire: () => lease.acquire(),
        release: () => Promise.reject(new Error('the lease API is unreachable')),
        checkAlive: () => lease.checkAlive(),
        onLost: (handler) => lease.onLost(handler),
      };
    });
    const provider = configuredProvider();
    await wonArbitration(provider);
    const schedulerShutdown = spyOn(captured.scheduler!, 'shutdown');
    try {
      let failure: unknown = null;
      await provider.shutdown?.().catch((error: unknown) => { failure = error; });
      expect((failure as Error).message).toBe('the lease API is unreachable');
      expect(schedulerShutdown).toHaveBeenCalledTimes(1);
    } finally {
      schedulerShutdown.mockRestore();
    }
  });
});
