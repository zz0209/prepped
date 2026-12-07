// Resumed-meeting run detection, activity time spans, and record slicing (docs/MCP_ARCHITECTURE_AND_SECURITY.md).
// Shared between the server and the MCP client/CLI so an updated MCP bundle can slice records even when talking to an
// older local desktop service that does not return precomputed runs.

export type MeetingRunSummary = {
  run: number;
  startedAt: string | null;
  endedAt: string | null;
  turnCount: number;
  firstTurnIndex: number;
  lastTurnIndex: number;
  durationSeconds: number | null;
};

export type NormalizedTurn = {
  index: number;
  run: number;
  source: string;
  speaker: string | null;
  startMs: number | null;
  at: string | null;
  text: string;
};

const GAP_MS = 15 * 60_000;
const RESET_DROP_MS = 60_000;
const RESET_TARGET_MAX_MS = 120_000;

const parseTime = (value: string | null | undefined): number | null => {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * The full time range a meeting was active or scheduled for: earliest of startedAt/scheduledAt through latest of
 * startedAt/scheduledAt/resumedAt/endedAt. A resumed meeting (started days earlier, resumed today) overlaps today's
 * time span instead of disappearing from date-filtered lists and searches.
 */
export function meetingActivityRange(session: {
  scheduledAt?: string | null;
  startedAt?: string | null;
  resumedAt?: string | null;
  endedAt?: string | null;
  updatedAt?: string | null;
}): { earliest: number | null; latest: number | null; lastActivityAt: string | null } {
  const candidates = [session.startedAt, session.scheduledAt, session.resumedAt, session.endedAt]
    .map(value => ({ value: value ?? null, ms: parseTime(value) }))
    .filter((item): item is { value: string; ms: number } => item.ms !== null);
  if (!candidates.length) return { earliest: null, latest: null, lastActivityAt: session.updatedAt ?? null };
  candidates.sort((a, b) => a.ms - b.ms);
  return {
    earliest: candidates[0]!.ms,
    latest: candidates[candidates.length - 1]!.ms,
    lastActivityAt: candidates[candidates.length - 1]!.value,
  };
}

/** Whether a meeting overlaps [from, to) across its scheduled, started, resumed, or ended instants. */
export function meetingOverlapsSpan(
  session: Parameters<typeof meetingActivityRange>[0],
  from: number | undefined,
  to: number | undefined,
): boolean {
  if (from === undefined && to === undefined) return true;
  const { earliest, latest } = meetingActivityRange(session);
  if (earliest === null || latest === null) return false;
  if (from !== undefined && latest < from) return false;
  if (to !== undefined && earliest >= to) return false;
  return true;
}

/**
 * Extracts per-turn wall-clock timestamps and groups turns into recording runs (1-based).
 *
 * A new run starts when:
 * 1. Consecutive turns with wall-clock timestamps (`createdAt`/`at`) are separated by at least 15 minutes, OR
 * 2. `startMs` drops sharply back near zero (`prev - cur >= 60s` and `cur <= 120s`), which happens when live capture
 *    restarts on a resumed meeting — even on historical records whose turns lacked `createdAt`.
 */
export function analyzeMeetingRuns(detail: {
  session?: { startedAt?: string | null; endedAt?: string | null; resumedAt?: string | null };
  turns?: any[];
  transcripts?: any[];
  messages?: any[];
}): { runs: MeetingRunSummary[]; turns: NormalizedTurn[] } {
  const rawTurns = (detail.turns ?? []) as any[];
  const transcriptAtByTurn = new Map<string, string>();
  for (const piece of (detail.transcripts ?? []) as any[]) {
    if (piece.turnId && piece.createdAt && !transcriptAtByTurn.has(piece.turnId)) {
      transcriptAtByTurn.set(piece.turnId, piece.createdAt);
    }
  }

  const turns: NormalizedTurn[] = [];
  const runs: MeetingRunSummary[] = [];
  let currentRun = 0;
  let prevAtMs: number | null = null;
  let prevStartMs: number | null = null;

  for (let i = 0; i < rawTurns.length; i++) {
    const turn = rawTurns[i];
    const at: string | null = turn.createdAt ?? turn.at ?? (turn.id ? transcriptAtByTurn.get(turn.id) ?? null : null) ?? turn.completedAt ?? null;
    const atMs = parseTime(at);
    const startMs = typeof turn.startMs === 'number' ? turn.startMs : null;

    const wallGapMs = prevAtMs !== null && atMs !== null ? atMs - prevAtMs : null;
    const audioAdvanceMs = prevStartMs !== null && startMs !== null ? startMs - prevStartMs : null;
    // A new run starts if:
    // 1. Live capture clock reset back near zero, OR
    // 2. Wall-clock jumped >= 15 min AND either turns have no audio clock OR wall-clock jumped >= 10 min MORE than the
    //    audio clock advanced (so long silent pauses within one continuous capture stay in the same run).
    const clockReset = prevStartMs !== null && startMs !== null && prevStartMs - startMs >= RESET_DROP_MS && startMs <= RESET_TARGET_MAX_MS;
    const timeGap = wallGapMs !== null && wallGapMs >= GAP_MS && (audioAdvanceMs === null || wallGapMs - audioAdvanceMs >= 10 * 60_000);

    if (currentRun === 0 || timeGap || clockReset) {
      currentRun += 1;
      runs.push({
        run: currentRun,
        startedAt: at,
        endedAt: at,
        turnCount: 0,
        firstTurnIndex: i,
        lastTurnIndex: i,
        durationSeconds: null,
      });
    }

    const active = runs[runs.length - 1]!;
    active.turnCount += 1;
    active.lastTurnIndex = i;
    if (!active.startedAt && at) active.startedAt = at;
    if (at) active.endedAt = at;

    turns.push({
      index: i,
      run: currentRun,
      source: turn.source,
      speaker: turn.speakerName ?? turn.speaker?.label ?? (turn.source === 'microphone' ? 'me' : null),
      startMs,
      at,
      text: turn.text ?? '',
    });

    if (atMs !== null) prevAtMs = atMs;
    if (startMs !== null) prevStartMs = startMs;
  }

  // Fill fallback timestamps for runs that had no per-turn createdAt (legacy records) using session/message boundaries.
  if (runs.length > 0) {
    const session = detail.session;
    if (!runs[0]!.startedAt && session?.startedAt) runs[0]!.startedAt = session.startedAt;
    const last = runs[runs.length - 1]!;
    if (!last.endedAt && session?.endedAt) last.endedAt = session.endedAt;
    if (runs.length > 1 && !last.startedAt) {
      const lastEndedMs = parseTime(last.endedAt);
      const lastTurns = turns.filter(t => t.run === last.run);
      const maxStartMs = lastTurns.reduce((max, t) => (t.startMs !== null && t.startMs > max ? t.startMs : max), 0);
      if (session?.resumedAt) {
        last.startedAt = session.resumedAt;
      } else if (lastEndedMs !== null && maxStartMs > 0) {
        last.startedAt = new Date(lastEndedMs - maxStartMs).toISOString();
      }
    }
    for (const r of runs) {
      const s = parseTime(r.startedAt);
      const e = parseTime(r.endedAt);
      if (s !== null && e !== null && e >= s) {
        r.durationSeconds = Math.round((e - s) / 1000);
      } else {
        const rTurns = turns.filter(t => t.run === r.run && t.startMs !== null);
        if (rTurns.length) {
          const minMs = Math.min(...rTurns.map(t => t.startMs!));
          const maxMs = Math.max(...rTurns.map(t => t.startMs!));
          r.durationSeconds = Math.max(0, Math.round((maxMs - minMs) / 1000));
        }
      }
    }
  }

  return { runs, turns };
}

export type RecordSliceOptions = {
  run?: 'latest' | 'all' | number;
  fromMs?: number;
  toMs?: number;
  limit?: number;
  offset?: number;
};

/** Selects a run or time window from analyzed turns and matching messages/hints, keeping output bounded for agents. */
export function sliceMeetingTurns(
  analyzed: { runs: MeetingRunSummary[]; turns: NormalizedTurn[] },
  options: RecordSliceOptions = {},
): {
  selectedRun: number | null;
  windowStartMs: number | null;
  windowEndMs: number | null;
  turns: NormalizedTurn[];
  totalMatchedTurns: number;
  truncated: boolean;
} {
  let selectedRun: number | null = null;
  let list = analyzed.turns;

  if (options.run !== undefined && options.run !== 'all' && analyzed.runs.length > 0) {
    if (options.run === 'latest') {
      selectedRun = analyzed.runs[analyzed.runs.length - 1]!.run;
    } else if (typeof options.run === 'number') {
      selectedRun = options.run;
    }
    if (selectedRun !== null) {
      list = list.filter(t => t.run === selectedRun);
    }
  }

  if (options.fromMs !== undefined || options.toMs !== undefined) {
    list = list.filter(t => {
      const ms = parseTime(t.at);
      if (ms === null) return false;
      if (options.fromMs !== undefined && ms < options.fromMs) return false;
      if (options.toMs !== undefined && ms >= options.toMs) return false;
      return true;
    });
    if (selectedRun === null && list.length > 0) {
      const uniqueRuns = new Set(list.map(t => t.run));
      if (uniqueRuns.size === 1) selectedRun = [...uniqueRuns][0]!;
    }
  }

  const totalMatchedTurns = list.length;
  const offset = Math.max(0, options.offset ?? 0);
  const sliced = options.limit !== undefined ? list.slice(offset, offset + options.limit) : offset > 0 ? list.slice(offset) : list;
  const truncated = offset + sliced.length < totalMatchedTurns;

  let windowStartMs: number | null = options.fromMs ?? null;
  let windowEndMs: number | null = options.toMs ?? null;
  if (selectedRun !== null) {
    const runObj = analyzed.runs.find(r => r.run === selectedRun);
    if (runObj) {
      const rs = parseTime(runObj.startedAt);
      const re = parseTime(runObj.endedAt);
      if (rs !== null) windowStartMs = windowStartMs === null ? rs - 60_000 : Math.max(windowStartMs, rs - 60_000);
      if (re !== null) windowEndMs = windowEndMs === null ? re + 5 * 60_000 : Math.min(windowEndMs, re + 5 * 60_000);
    }
  }

  return { selectedRun, windowStartMs, windowEndMs, turns: sliced, totalMatchedTurns, truncated };
}
