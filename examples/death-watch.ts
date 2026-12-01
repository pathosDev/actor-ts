/**
 * Death watch: a supervisor is notified via Terminated when a child dies.
 *
 *   tsx examples/death-watch.ts
 */
import { Actor, ActorSystem, Terminated } from '../src/index.js';

class Child extends Actor<'work' | 'die'> {
  override onReceive(message: 'work' | 'die'): void {
    if (message === 'die') {
      console.log('[child] committing sudoku');
      this.self.stop();
    } else {
      console.log('[child] working…');
    }
  }
}

class Watcher extends Actor<'start' | 'kill'> {
  private child?: import('../src/index.js').ActorRef<'work' | 'die'>;

  override onReceive(message: 'start' | 'kill'): void {
    if (message === 'start') {
      this.child = this.context.spawn(Child, 'kid');
      this.context.watch(this.child);
      this.child.tell('work');
      return;
    }
    if (message === 'kill') {
      this.child?.tell('die');
    }
  }

  // A watched actor's death arrives here, not in onReceive.  Without this
  // override the default would fail the watcher with a DeathPactError.
  override onTerminated(terminated: Terminated): void {
    console.log(`[watcher] received Terminated(${terminated.actor.path.toString()})`);
    this.self.stop();
  }
}

async function main(): Promise<void> {
  const system = ActorSystem.create('death-watch');
  const watcher = system.spawn(Watcher, 'watcher');
  // A mailbox preserves the order two tells arrive in, and terminate() drains
  // the whole chain that follows — spawn, watch, stop, Terminated — so neither
  // step needs a sleep to be observed.
  watcher.tell('start');
  watcher.tell('kill');
  await system.terminate();
}

void main();
