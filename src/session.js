/**
 * session.js — game session controller.
 *
 * Owns one match lifecycle: setup → active ↔ paused → resolving → results.
 * - The only writer of rules state is applyCommand through this controller.
 * - Renders consume immutable snapshots + an interpolation event queue.
 * - Records a replay envelope: schema version, build/content version, seed,
 *   initial hash, ordered commands, periodic state hashes, terminal result.
 * - Undo (where rules permit: practice/learn) restores previous snapshots.
 * - AI turns are scheduled here, driven by the same legal-action API.
 */

import {
  createGame, cloneState, legalActions, applyCommand, stateHash,
  rankPlayers, scoreBreakdown, REASON_TEXT,
} from './rules.js';
import { chooseMove, aiName } from './ai.js';
import { CONTENT_VERSION, BUILD_VERSION } from './content.js';
import { storeSnapshot, clearSnapshot } from './save.js';
import { T } from './i18n.js';

const HASH_EVERY = 10; // periodic state hashes in the replay envelope

export class Session {
  /**
   * @param opts {
   *   mode: 'learn'|'journey'|'daily'|'practice'|'quick'|'challenge'|'local',
   *   ruleset, seed, players: [{name, kind, level?}],
   *   content?: content definition, lesson?: lesson def,
   *   ranked: bool, undoAllowed: bool,
   *   onEvent: (events, state) => void   — render/audio/hud hook
   * }
   */
  constructor(opts) {
    this.mode = opts.mode;
    this.content = opts.content || null;
    this.lesson = opts.lesson || null;
    this.ranked = !!opts.ranked;
    this.undoAllowed = !!opts.undoAllowed;
    this.onEvent = opts.onEvent || (() => {});
    // Clock (ms): the device clock by default; the engine client passes its fixed-step clock.
    this.now = opts.now || (() => Date.now());
    this.startedAt = this.now();
    this.endedAt = null;
    this.history = []; // snapshot stack for undo
    this.pendingTimer = null;
    this.pendingResolve = null;
    this.cancelled = false;
    this.paused = false; // UI pause: AI drive halts at the next decision point

    const players = opts.players.map((p, i) => ({
      name: p.name || (p.kind === 'ai' ? aiName(p.level || 1, i) : `Player ${i + 1}`),
      kind: p.kind,
      level: p.level,
    }));
    const ruleset = { ...opts.ruleset, seed: opts.seed };
    if (this.lesson?.initial) {
      // lesson preset: build state then patch floats
      this.state = createGame(ruleset, players);
      for (const [seat, arr] of Object.entries(this.lesson.initial.floats || {})) {
        const pl = this.state.players[Number(seat)];
        pl.floats = pl.floats.map((_, i) => (arr[i] !== undefined ? arr[i] : -1));
      }
    } else {
      this.state = createGame(ruleset, players);
    }
    this.envelope = {
      schema: 1,
      build: BUILD_VERSION,
      contentVersion: CONTENT_VERSION,
      mode: this.mode,
      seed: opts.seed,
      ruleset: this.state.ruleset,
      initialHash: stateHash(this.state),
      timestampOffset: 0,
      commands: [],
      hashes: [{ tick: 0, hash: stateHash(this.state) }],
      result: null,
    };
    this.lessonStep = 0;
  }

  get snapshot() { return this.state; }
  get actions() { return legalActions(this.state); }
  get currentPlayer() { return this.state.players[this.state.turnIndex]; }
  get isOver() { return this.state.phase === 'over'; }

  humanSeats() {
    return this.state.players.filter((p) => p.kind !== 'ai').map((p) => p.seat);
  }

  /** Validate + apply a player command. Returns {ok, error?, events}. */
  command(type, extra = {}, seat = this.state.turnIndex) {
    if (this.isOver) return { ok: false, error: 'game-over' };
    const cmd = {
      id: `${this.envelope.seed}:${this.state.tick}:${seat}:${type}:${extra.floatId ?? ''}`,
      tick: this.state.tick,
      seat, type, ...extra,
    };
    const r = applyCommand(this.state, cmd);
    if (!r.ok) {
      this.state = r.state; // invalid counter advanced (rules-owned)
      return { ok: false, error: r.error, errorText: REASON_TEXT[r.error] || r.error };
    }
    if (r.duplicate) return { ok: true, duplicate: true, events: [] };
    this.history.push(this.state);
    this.state = r.state;
    this.envelope.commands.push(cmd);
    if (this.state.tick % HASH_EVERY === 0) {
      this.envelope.hashes.push({ tick: this.state.tick, hash: stateHash(this.state) });
    }
    if (this.isOver && !this.endedAt) {
      this.endedAt = this.now();
      this.envelope.result = this.results();
      clearSnapshot();
    } else {
      this.persistSnapshot();
    }
    this.onEvent(r.events, this.state);
    return { ok: true, events: r.events };
  }

  /** Undo one full human decision point (practice/learn only). */
  undo() {
    if (!this.undoAllowed || this.history.length === 0) return false;
    // Roll back to the most recent point where a human is to act.
    let snap = this.history.pop();
    while (this.history.length && snap.players[snap.turnIndex].kind === 'ai') {
      snap = this.history.pop();
    }
    this.state = snap;
    this.endedAt = null;
    this.envelope.commands.push({ id: `undo:${snap.tick}`, tick: snap.tick, seat: snap.turnIndex, type: 'undo-marker' });
    this.persistSnapshot();
    this.onEvent([{ t: 'undo' }], this.state);
    return true;
  }

  /** One AI decision for the seat on move (roll, pass or its chosen float). False when a human is on move. */
  aiStep() {
    if (this.isOver || this.currentPlayer.kind !== 'ai') return false;
    const acts = this.actions;
    const seat = this.state.turnIndex;
    if (acts.type === 'roll') this.command('roll');
    else if (acts.type === 'pass') this.command('pass');
    else if (acts.type === 'moves') {
      const level = this.currentPlayer.level || 1;
      const m = chooseMove(this.state, acts.moves, seat, level);
      this.command('move', { floatId: m.floatId });
    }
    return true;
  }

  /** Drive AI turns until a human (or game over) is on move. Async-paced. */
  async driveAI(paceMs = 650) {
    this.cancelled = false;
    while (!this.isOver && !this.paused && this.currentPlayer.kind === 'ai') {
      await new Promise((res) => {
        this.pendingResolve = res;
        this.pendingTimer = setTimeout(res, paceMs);
      });
      this.pendingTimer = null;
      this.pendingResolve = null;
      // Pausing (or leaving) between the pace tick and the decision must stop
      // the AI here, not one move later.
      if (this.isOver || this.paused || this.cancelled) break;
      this.aiStep();
    }
  }

  /** Drop a scheduled AI turn. The waiter is resolved so driveAI unwinds. */
  cancelPending() {
    this.cancelled = true;
    if (this.pendingTimer) { clearTimeout(this.pendingTimer); this.pendingTimer = null; }
    if (this.pendingResolve) { const r = this.pendingResolve; this.pendingResolve = null; r(); }
  }

  /** Hint via the same legal-action API + master-level scorer. */
  hint() {
    const acts = this.actions;
    if (acts.type !== 'moves') return null;
    return chooseMove(this.state, acts.moves, this.state.turnIndex, 3);
  }

  elapsedMs() {
    return (this.endedAt || this.now()) - this.startedAt;
  }

  /** Authoritative-style results with component breakdown + tie-breaks. */
  results() {
    const ranked = rankPlayers(this.state);
    const elapsed = this.elapsedMs();
    const rows = ranked.map((pl, i) => ({
      place: i + 1,
      seat: pl.seat,
      name: pl.name,
      kind: pl.kind,
      breakdown: scoreBreakdown(this.state, pl.seat),
      crowned: pl.crowned,
      captures: pl.captures,
      invalid: pl.invalid,
      resigned: pl.resigned,
    }));
    return {
      mode: this.mode,
      contentId: this.content?.id || this.lesson?.id || null,
      winner: this.state.winner,
      winners: this.state.winners ?? (this.state.winner === null ? [] : [this.state.winner]),
      reason: this.state.reason,
      turns: this.state.turnsPlayed,
      elapsedMs: elapsed,
      rows,
      ranked: this.ranked,
      seed: this.envelope.seed,
    };
  }

  /** Goal evaluation for challenge/journey constraints. */
  goalStatus() {
    const goal = this.content?.goal;
    if (!goal || goal.type === 'win' || !this.isOver) {
      return { met: this.isOver && this.isWinSeat(this.primarySeat()), label: null };
    }
    const me = this.state.players[this.primarySeat()];
    const won = this.isWinSeat(me.seat);
    switch (goal.type) {
      case 'crown-first':
        return { met: me.crowned >= (goal.count || 1), label: T('Crown {n} float(s)', { n: goal.count || 1 }) };
      case 'captures':
        return { met: me.captures >= goal.count, label: T('{n} captures', { n: goal.count }) };
      case 'captures-then-win':
        return { met: won && me.captures >= goal.count, label: T('Win with {n}+ captures', { n: goal.count }) };
      case 'win-no-captures':
        return { met: won && me.captures === 0, label: T('Win without capturing') };
      default:
        return { met: won, label: null };
    }
  }

  isWinSeat(seat) { return this.state.winner === seat || (this.state.winners?.includes(seat) ?? false); }

  primarySeat() { return 0; } // human seats start at 0 in solo modes

  persistSnapshot() {
    storeSnapshot({
      mode: this.mode,
      contentId: this.content?.id || this.lesson?.id || null,
      state: this.state,
      envelope: this.envelope,
      startedAt: this.startedAt,
      undoAllowed: this.undoAllowed,
      ranked: this.ranked,
    });
  }

  /** Restore a persisted solo snapshot. */
  static restore(doc, onEvent, { content = null, lesson = null, now = null } = {}) {
    const s = new Session({
      now: now || undefined,
      mode: doc.mode, ruleset: doc.state.ruleset, seed: doc.envelope.seed,
      players: doc.state.players.map((p) => ({ name: p.name, kind: p.kind })),
      ranked: doc.ranked, undoAllowed: doc.undoAllowed, onEvent,
      // content/lesson carry the goal + record id; without them a resumed
      // stage scores as an anonymous match.
      content, lesson,
    });
    s.state = doc.state;
    s.envelope = doc.envelope;
    s.startedAt = doc.startedAt;
    return s;
  }

  /** Verify a replay envelope reproduces the terminal state hash. */
  static verifyReplay(env) {
    let st = createGame(env.ruleset, env.ruleset.players
      ? Array.from({ length: env.ruleset.players }, (_, i) => ({ name: `p${i}` }))
      : []);
    // rebuild player kinds from nothing — replay only needs legality
    for (const c of env.commands) {
      if (c.type === 'undo-marker') continue;
      const r = applyCommand(st, { ...c, tick: undefined });
      if (!r.ok && !r.duplicate) return { ok: false, at: c, error: r.error };
      st = r.state;
    }
    const last = env.hashes[env.hashes.length - 1];
    return { ok: true, finalHash: stateHash(st), matches: last ? stateHash(st) === last.hash : null, state: st };
  }
}
