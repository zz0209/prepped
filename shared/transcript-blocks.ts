import { ANSWER_WAIT_MS } from './answer-mode.js';

// One speaker's continuous speech reads as one block in every view of a meeting's transcript: the workspace's stream
// and Transcript tab, the overlay, the meeting's Transcript tab and its exports. The speech process hands over a piece
// at each short pause (0.45 s) and places the pieces in turns, which question detection and answers use
// (desktop/asr/turns.cjs). A turn ends when its speaker pauses for the answer wait, and also when someone else takes the
// floor or after 45 s of speech; a block holds a turn's pieces, and the speaker's next turn when nobody else was heard
// in between and the speaker paused less than the balanced answer wait. Another speaker, a pause as long as that, or a
// new listening run starts a new block. Meeting 37f24dca (2026-10-28) saved 514 pieces in 304 turns; they read as 282
// blocks. Each piece keeps its own text, so it is still corrected, searched and restored on its own.

export const BLOCK_PAUSE_MS = ANSWER_WAIT_MS.balanced;

/** A saved piece of a transcript, in the order pieces were saved. */
export type BlockPiece = { source: string; speakerId: string | null; turnId: string | null; startMs: number | null; endMs: number | null; text: string };

// Chinese and Japanese characters and their punctuation join without a space; Korean, like European languages, keeps
// one (Hangul syllables, U+AC00 to U+D7A3, lie outside these ranges).
const CLOSE_JOINING = /[⺀-〿぀-鿿豈-﫿︰-﹏＀-￯]/;
/** What goes between two texts: a space, none where Chinese or Japanese text meets. */
export const separator = (before: string, after: string) => !before || !after || CLOSE_JOINING.test(before.slice(-1)) || CLOSE_JOINING.test(after[0]) ? '' : ' ';
/** Two texts as one. */
export const joinText = (before: string, after: string) => before + separator(before, after) + after;
/** A block's words: its pieces' texts joined. */
export const blockText = (pieces: readonly { text: string }[]) => pieces.reduce((text, piece) => joinText(text, piece.text.trim()), '');
/** The last `chars` characters of a text, from the start of a word where it has spaces, after an ellipsis. */
export function textTail(text: string, chars: number): string {
  if (text.length <= chars) return text;
  const tail = text.slice(-chars);
  const space = tail.indexOf(' ');
  return `…${space >= 0 && space < chars / 3 ? tail.slice(space + 1) : tail}`;
}

/**
 * Whether piece `next`, saved right after `previous`, goes on its speaker's speech: the same source and speaker, both
 * heard while listening (a turn and times), and `next` starting less than BLOCK_PAUSE_MS after `previous` ends on the
 * same timeline (a new listening run or a reconnected stream starts its times again).
 */
function continues(previous: BlockPiece, next: BlockPiece) {
  if (previous.source !== next.source || previous.speakerId !== next.speakerId || !previous.turnId || !next.turnId) return false;
  if (previous.startMs === null || previous.endMs === null || next.startMs === null) return false;
  return next.startMs >= previous.startMs && next.startMs - previous.endMs < BLOCK_PAUSE_MS;
}

/** The pieces in blocks, in the order of each block's first piece; pieces without text are left out. */
export function transcriptBlocks<T extends BlockPiece>(pieces: readonly T[]): T[][] {
  const blocks: T[][] = [];
  const blockOf = new Map<T, T[]>();
  const turns = new Map<string, T[]>();
  let previous: T | undefined;
  for (const piece of pieces) {
    if (!piece.text.trim()) continue;
    // A turn's pieces stay together when another speaker's short interjection was saved between them.
    const turn = piece.turnId ? `${piece.source} ${piece.turnId}` : null;
    let block = turn ? turns.get(turn) : undefined;
    if (!block && previous && continues(previous, piece)) block = blockOf.get(previous);
    if (!block) blocks.push(block = []);
    block.push(piece);
    blockOf.set(piece, block);
    if (turn) turns.set(turn, block);
    previous = piece;
  }
  return blocks;
}
