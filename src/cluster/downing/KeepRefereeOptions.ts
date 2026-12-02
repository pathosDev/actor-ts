import { OptionsBuilder } from '../../util/OptionsBuilder.js';
import { OptionsValidator } from '../../util/OptionsValidator.js';
import { NodeAddress } from '../NodeAddress.js';

/** Plain options-object shape accepted by {@link KeepReferee}. */
export type KeepRefereeOptionsType = {
  /**
   * Fixed "referee" address; whichever partition contains it survives.
   * `system@host:port`, exactly as `NodeAddress.toString()` renders it — the
   * validator refuses any other form (#1758).
   */
  readonly refereeAddress: string;
  /** Additional quorum a.k.a. down-all-if-referee-reachable-but-too-few. */
  readonly downAllIfBelowQuorum?: number;
};

/**
 * Fluent builder for {@link KeepRefereeOptionsType}:
 *
 *     new KeepReferee(
 *       KeepRefereeOptions.create().withRefereeAddress('sys@10.0.0.1:2551'),
 *     );
 */
export class KeepRefereeOptionsBuilder extends OptionsBuilder<KeepRefereeOptionsType> {
  /** Start a fresh builder. */
  static create(): KeepRefereeOptionsBuilder {
    return new KeepRefereeOptionsBuilder();
  }

  /** Fixed referee address; the partition containing it survives. */
  withRefereeAddress(refereeAddress: string): this {
    return this.set('refereeAddress', refereeAddress);
  }

  /** Down everyone if the referee side has fewer than this many members. */
  withDownAllIfBelowQuorum(count: number): this {
    return this.set('downAllIfBelowQuorum', count);
  }
}

/** Validates resolved {@link KeepRefereeOptionsType} settings. */
export class KeepRefereeOptionsValidator extends OptionsValidator<KeepRefereeOptionsType> {
  constructor() {
    super('KeepRefereeOptions');
  }
  protected rules(s: Partial<KeepRefereeOptionsType>): void {
    if (s.refereeAddress === undefined) this.fail('refereeAddress', 'is required');
    this.nonEmptyString('refereeAddress');
    this.refereeAddressAMemberCanHave(s.refereeAddress);
    this.positiveInt('downAllIfBelowQuorum');
  }

  /**
   * The referee is found by comparing this string with each member's
   * `address.toString()`, so a value in any other form matches nobody, and the
   * strategy answers "unknown referee — wait" for as long as the node runs:
   * an unreachable member stays parked until an operator downs it (#1758).
   * Two such forms are easy to write — the actor-path `actor-ts://…` form an
   * older docs sample showed, and the bare `host:port` that `seeds` accepts —
   * and both used to pass, because only emptiness was checked.
   *
   * So the value has to parse as a node address *and* render back to itself:
   * the bare form has no system to parse, and a form `NodeAddress.parse`
   * accepts but renders differently (a port with a leading zero) would still
   * never match.  The bare form is refused rather than completed with this
   * system's name: unlike a seed, the referee may be configured on a node
   * whose own system differs, and a guess there is the silent mismatch this
   * check exists to remove.
   */
  private refereeAddressAMemberCanHave(value: string | undefined): void {
    if (typeof value !== 'string' || value.length === 0) return;
    let rendered: string;
    try {
      rendered = NodeAddress.parse(value).toString();
    } catch (error) {
      this.fail(
        'refereeAddress',
        `must be a node address of the form system@host:port, as a member's address prints `
          + `(${error instanceof Error ? error.message : String(error)})`,
        value,
      );
    }
    if (rendered !== value) {
      this.fail(
        'refereeAddress',
        `must be written exactly as the member's address prints — ${rendered} — or it matches no member`,
        value,
      );
    }
  }
}

/**
 * Accepted input for the {@link KeepReferee} constructor: the fluent
 * {@link KeepRefereeOptionsBuilder} OR a plain {@link KeepRefereeOptionsType}
 * object.
 */
export type KeepRefereeOptions = KeepRefereeOptionsBuilder | Partial<KeepRefereeOptionsType>;
/** Value alias so `KeepRefereeOptions.create()` / `new KeepRefereeOptions()` resolve to the builder. */
export const KeepRefereeOptions = KeepRefereeOptionsBuilder;
