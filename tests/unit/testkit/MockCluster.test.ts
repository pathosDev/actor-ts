/**
 * MockCluster tests (#289) — verify the in-memory cluster surface
 * delivers events in the expected order and shape, without
 * touching a real ActorSystem / Transport.
 */
import { describe, expect, test } from 'bun:test';
import { Member } from '../../../src/cluster/Member.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import {
  CurrentClusterState,
  LeaderChanged,
  MemberDown,
  MemberJoined,
  MemberLeft,
  MemberReachable,
  MemberRemoved,
  MemberUnreachable,
  MemberUp,
  SelfRemoved,
  SelfUp,
  type ClusterEvent,
} from '../../../src/cluster/ClusterEvents.js';
import { MockCluster } from '../../../src/testkit/MockCluster.js';

const addr = (port: number): NodeAddress => new NodeAddress('sys', 'host', port);

describe('MockCluster — construction + accessors', () => {
  test('self is registered as an up member at construction time', () => {
    const cluster = new MockCluster({ selfAddress: addr(1) });
    expect(cluster.selfAddress.toString()).toBe('sys@host:1');
    const ups = cluster.upMembers();
    expect(ups.length).toBe(1);
    expect(ups[0]!.address.toString()).toBe('sys@host:1');
  });

  test('initial members are merged in', () => {
    const cluster = new MockCluster({
      selfAddress: addr(1),
      initialMembers: [new Member(addr(2), 'up', 1, [])],
    });
    expect(cluster.getMembers().length).toBe(2);
  });

  test('initial leader defaults to lowest-address up member', () => {
    const cluster = new MockCluster({
      selfAddress: addr(5),
      initialMembers: [new Member(addr(2), 'up', 1, []), new Member(addr(3), 'up', 1, [])],
    });
    const leader = cluster.getLeader();
    expect(leader.isSome()).toBe(true);
    // Lowest-port wins lexicographically (sys@host:2 < sys@host:3 < sys@host:5)
    expect(leader.toNullable()!.address.port).toBe(2);
  });
});

describe('MockCluster — subscribe replays current state', () => {
  test('new subscriber receives the same replay the real Cluster sends', () => {
    // The mock's replay used to be its own, shorter thing — `MemberUp` for the
    // up members and nothing else — so a test that passed here proved nothing
    // about what a real subscriber would have been told (#161).
    const cluster = new MockCluster({
      selfAddress: addr(1),
      initialMembers: [new Member(addr(2), 'up', 1, [])],
    });
    const events: string[] = [];
    cluster.subscribe((e) => events.push(e.constructor.name));
    expect(events).toEqual([
      'MemberJoined',
      'MemberUp',
      'SelfUp', // self sorts first
      'MemberJoined',
      'MemberUp',
      'LeaderChanged',
    ]);
  });

  test('a non-up member is replayed in the status it holds', () => {
    const cluster = new MockCluster({
      selfAddress: addr(1),
      initialMembers: [new Member(addr(2), 'unreachable', 1, [])],
    });
    const events: string[] = [];
    cluster.subscribe((e) => events.push(e.constructor.name));
    expect(events).toContain('MemberUnreachable');
  });

  test('snapshot mode replays one CurrentClusterState instead', () => {
    const cluster = new MockCluster({
      selfAddress: addr(1),
      initialMembers: [new Member(addr(2), 'unreachable', 1, [])],
    });
    const events: ClusterEvent[] = [];
    cluster.subscribe((e) => events.push(e), { replayMode: 'snapshot' });
    expect(events.length).toBe(1);
    const state = events[0] as CurrentClusterState;
    expect(state).toBeInstanceOf(CurrentClusterState);
    expect(state.members.length).toBe(2);
    expect(state.unreachable.map((m) => m.address.port)).toEqual([2]);
    expect(state.leader.toNullable()!.address.port).toBe(1);
  });

  test('returned unsubscribe handle removes the listener', () => {
    const cluster = new MockCluster({ selfAddress: addr(1) });
    const events: string[] = [];
    const unsubscribe = cluster.subscribe((e) => events.push(e.constructor.name));
    expect(cluster.listenerCount).toBe(1);
    unsubscribe();
    events.length = 0; // the replay is not what this test is about
    cluster.addMember(addr(2));
    expect(cluster.listenerCount).toBe(0);
    expect(events).toEqual([]);
  });

  test('a listener another listener unsubscribes mid-dispatch is not called with that event, as on Cluster (#1294)', () => {
    const cluster = new MockCluster({ selfAddress: addr(1) });
    const second: string[] = [];
    let unsubscribeSecond: () => void = () => {};
    cluster.subscribe((e) => {
      if (e instanceof MemberJoined) unsubscribeSecond();
    });
    unsubscribeSecond = cluster.subscribe((e) => second.push(e.constructor.name));
    second.length = 0; // the replay is not what this test is about
    cluster.addMember(addr(2));
    expect(second).toEqual([]);
    expect(cluster.listenerCount).toBe(1);
  });

  test('a listener subscribed mid-dispatch starts with the next event, as on Cluster (#1294)', () => {
    const cluster = new MockCluster({ selfAddress: addr(1) });
    const late: string[] = [];
    let armed = false; // set after the replay, so the nested subscribe happens during addMember's dispatch
    let subscribed = false;
    cluster.subscribe((e) => {
      if (armed && e instanceof MemberJoined && !subscribed) {
        subscribed = true;
        cluster.subscribe(
          (event) => {
            if (event instanceof MemberJoined) late.push(event.member.address.toString());
          },
          { replayMode: 'snapshot' },
        );
      }
    });
    armed = true;
    cluster.addMember(addr(2));
    expect(late).toEqual([]);
    cluster.addMember(addr(3));
    expect(late).toEqual([addr(3).toString()]);
  });
});

describe('MockCluster — driver methods emit events', () => {
  test('addMember → MemberJoined; upMember → MemberUp + possible LeaderChanged', () => {
    const cluster = new MockCluster({ selfAddress: addr(5) });
    const events: string[] = [];
    cluster.subscribe((e) => events.push(e.constructor.name));
    events.length = 0; // ignore replay

    cluster.addMember(addr(2));
    expect(events).toContain('MemberJoined');

    cluster.upMember(addr(2));
    expect(events).toContain('MemberUp');
    // New member has lower port → becomes leader.
    expect(events).toContain('LeaderChanged');
  });

  test('downMember → MemberDown', () => {
    const cluster = new MockCluster({
      selfAddress: addr(1),
      initialMembers: [new Member(addr(2), 'up', 1, [])],
    });
    let downed: Member | null = null;
    cluster.subscribe((e) => {
      if (e instanceof MemberDown) downed = e.member;
    });
    cluster.downMember(addr(2));
    expect(downed).not.toBeNull();
    expect(downed!.address.port).toBe(2);
    expect(downed!.status).toBe('down');
  });

  test('leaveMember fires MemberLeft → MemberRemoved (+ SelfRemoved on self)', () => {
    const cluster = new MockCluster({
      selfAddress: addr(1),
      initialMembers: [new Member(addr(2), 'up', 1, [])],
    });
    const events: Array<MemberLeft | MemberRemoved | SelfRemoved> = [];
    cluster.subscribe((e) => {
      if (e instanceof MemberLeft || e instanceof MemberRemoved || e instanceof SelfRemoved) {
        events.push(e);
      }
    });
    cluster.leaveMember(addr(2));
    expect(events.length).toBe(2);
    expect(events[0]).toBeInstanceOf(MemberLeft);
    expect(events[1]).toBeInstanceOf(MemberRemoved);

    // leaving self ALSO fires SelfRemoved.
    cluster.leaveMember(addr(1));
    const selfRemoved = events.find((e) => e instanceof SelfRemoved);
    expect(selfRemoved).toBeDefined();
  });

  test('markUnreachable + markReachable fire the matching events', () => {
    const cluster = new MockCluster({
      selfAddress: addr(1),
      initialMembers: [new Member(addr(2), 'up', 1, [])],
    });
    const seen: string[] = [];
    cluster.subscribe((e) => seen.push(e.constructor.name));
    seen.length = 0;
    cluster.markUnreachable(addr(2));
    expect(seen).toContain('MemberUnreachable');
    cluster.markReachable(addr(2));
    expect(seen).toContain('MemberReachable');
  });

  test('setLeader fires LeaderChanged with the new leader', () => {
    const cluster = new MockCluster({
      selfAddress: addr(1),
      initialMembers: [new Member(addr(2), 'up', 1, [])],
    });
    let last: LeaderChanged | null = null;
    cluster.subscribe((e) => {
      if (e instanceof LeaderChanged) last = e;
    });
    cluster.setLeader(addr(2));
    expect(last).not.toBeNull();
    expect(last!.leader.isSome()).toBe(true);
    expect(last!.leader.toNullable()!.address.port).toBe(2);
  });

  test('setLeader(null) → LeaderChanged with None', () => {
    const cluster = new MockCluster({ selfAddress: addr(1) });
    let last: LeaderChanged | null = null;
    cluster.subscribe((e) => {
      if (e instanceof LeaderChanged) last = e;
    });
    cluster.setLeader(null);
    expect(last).not.toBeNull();
    expect(last!.leader.isNone()).toBe(true);
  });

  test('requireMember on unknown address throws', () => {
    const cluster = new MockCluster({ selfAddress: addr(1) });
    expect(() => cluster.upMember(addr(999))).toThrow(/no member/);
  });
});

describe('MockCluster — error isolation', () => {
  test('a throwing listener does not break other listeners', () => {
    const cluster = new MockCluster({ selfAddress: addr(1) });
    const seen: string[] = [];
    cluster.subscribe(() => {
      throw new Error('boom');
    });
    cluster.subscribe((e) => seen.push(e.constructor.name));
    cluster.addMember(addr(2));
    expect(seen).toContain('MemberJoined');
  });
});
