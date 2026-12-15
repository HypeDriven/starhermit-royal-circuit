import assert from 'node:assert/strict';
import { Session } from '../src/session.js';
import { QUICK_RACE } from '../src/content.js';
import { loadSnapshot } from '../src/save.js';
const session = new Session({mode:'practice',ruleset:{players:2},seed:42,players:[{name:'AI',kind:'ai',level:2},{name:'Human',kind:'human'}]});
const tick = session.state.tick;
const driving = session.driveAI(1000);
session.paused = true;
session.cancelPending();
await driving;
assert.equal(session.state.tick,tick,'cancelled paced turn must not mutate state');
session.paused = false;
await session.driveAI(0);
assert.ok(session.state.tick > tick,'resume must drive AI after cancellation');
const content = {id:'test-stage'};
const restored = Session.restore({mode:session.mode,state:session.state,envelope:session.envelope,startedAt:session.startedAt,undoAllowed:true,ranked:false},()=>{},{content});
assert.equal(restored.content,content);
assert.deepEqual(restored.state,session.state);
console.log('Session cancellation, resume and restored content checks passed');

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key),
  setItem: (key, value) => storage.set(key, value),
  removeItem: (key) => storage.delete(key),
};
const quick = new Session({
  mode: 'quick', ...QUICK_RACE, players: [{ kind: 'human' }, { kind: 'ai', level: 1 }],
});
assert.deepEqual(quick.state.players.map((p) => p.floats), [[34, 16], [34, 16]]);
assert.ok(quick.command('roll').ok);
const resumed = Session.restore(loadSnapshot());
assert.equal(resumed.mode, 'quick');
assert.equal(resumed.state.die, 2);
assert.equal(resumed.actions.moves[0].captures.length, 1);
for (const nextRoll of [4, 4]) {
  assert.ok(resumed.command('move', { floatId: 0 }).ok);
  assert.ok(resumed.aiStep());
  assert.ok(resumed.aiStep());
  assert.ok(resumed.command('roll').ok);
  assert.equal(resumed.state.die, nextRoll);
}
assert.ok(resumed.command('move', { floatId: 0 }).ok);
assert.equal(resumed.state.winner, 0);
assert.equal(resumed.state.reason, 'crown-first');
assert.equal(resumed.results().ranked, false);
assert.equal(loadSnapshot(), null);
const replay = Session.verifyReplay(resumed.envelope);
assert.ok(replay.ok);
assert.deepEqual(replay.state.players.map((p) => p.floats), resumed.state.players.map((p) => p.floats));
console.log('Quick Race opening, save/resume, finish and replay checks passed');
