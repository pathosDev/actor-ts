import { describe, expect, test } from 'bun:test';
import { DnsSeedProvider } from '../../../src/discovery/DnsSeedProvider.js';
import { DnsSeedProviderOptions } from '../../../src/discovery/DnsSeedProviderOptions.js';
import { OptionsError } from '../../../src/util/OptionsValidator.js';

/**
 * #1108: two pin lists the documentation presented as valid passed
 * validation and then discarded every seed, and an empty seed list reads as
 * "nobody here yet" — the node forms a single-node cluster of its own, with
 * `log` a no-op by default.  The validator exists to refuse exactly that; it
 * checked the entry *shape* per mode and missed the address family and the
 * wildcard.
 */

function dnsOptions() {
  return DnsSeedProviderOptions.create()
    .withHostname('actor-ts.example.com')
    .withSystemName('my-app')
    .withPort(2552);
}

describe('A-record mode under the default resolver: the family has to match (#1108)', () => {
  test('an IPv6-only pin list is refused — the default resolver asks for A records, which are IPv4', () => {
    const options = dnsOptions().withPinnedAddresses(['2001:db8::/32']);
    expect(() => new DnsSeedProvider(options)).toThrow(OptionsError);
    expect(() => new DnsSeedProvider(options)).toThrow(/at least one IPv4 CIDR/);
  });

  test('a list with an IPv4 CIDR among IPv6 ones stays valid', () => {
    const options = dnsOptions().withPinnedAddresses(['2001:db8::/32', '10.0.0.0/8']);
    expect(() => new DnsSeedProvider(options)).not.toThrow();
  });

  test('a caller-supplied resolver may return IPv6, so the rule does not apply to it', async () => {
    const options = dnsOptions()
      .withPinnedAddresses(['2001:db8::/32'])
      .withResolve(async () => ['2001:db8::7']);
    const provider = new DnsSeedProvider(options);
    expect((await provider.lookup()).map((address) => address.host)).toEqual(['2001:db8::7']);
  });

  test('SRV mode resolves hostnames, so the family rule is not consulted there', () => {
    const options = dnsOptions()
      .withUseSrv()
      .withPinnedAddresses(['2001:db8::/32', 'svc.cluster.local']);
    expect(() => new DnsSeedProvider(options)).not.toThrow();
  });
});

describe('a wildcard or a character no hostname holds is refused in a host suffix (#1108)', () => {
  test('"*.svc.cluster.local" is refused, pointing at the suffix semantics', () => {
    const options = dnsOptions().withUseSrv().withPinnedAddresses(['*.svc.cluster.local']);
    expect(() => new DnsSeedProvider(options)).toThrow(OptionsError);
    expect(() => new DnsSeedProvider(options)).toThrow(/"svc\.cluster\.local" already matches every name under it/);
  });

  for (const entry of ['svc cluster.local', 'svc.cluster.local?', 'svc\\cluster.local']) {
    test(`${JSON.stringify(entry)} is refused`, () => {
      const options = dnsOptions().withUseSrv().withPinnedAddresses([entry]);
      expect(() => new DnsSeedProvider(options)).toThrow(/may hold only letters, digits/);
    });
  }

  test('an SRV-style name with underscores is still a valid suffix', () => {
    const options = dnsOptions().withUseSrv().withPinnedAddresses(['_cluster._tcp.svc.cluster.local']);
    expect(() => new DnsSeedProvider(options)).not.toThrow();
  });
});
