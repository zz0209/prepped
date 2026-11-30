import {z} from 'zod';
import type {SessionMode} from './session-inputs.js';
import {ANSWER_MODES, ANSWER_WAITS} from './meeting-options.js';
export {ANSWER_MODES, ANSWER_WAITS} from './meeting-options.js';

// How a live meeting answers the other side: every turn they finish (each one a paid request), the turns the question
// rules (server/questions.ts) recognize as a question or request, or only when the person asks.
export type AnswerMode=typeof ANSWER_MODES[number];
export const answerModeSchema=z.enum(ANSWER_MODES);
// A new meeting's answer mode by meeting type: the one place to change the default. Saved meetings keep theirs. A
// lecture's person only listens, so it answers when they ask, and no question heard counts as asked of them
// (server/transcripts.ts questionModeOf).
// A pocket meeting shows hint cards for what the other side brings up (server/pocket-hints.ts) and answers only when
// the person asks, as a lecture does.
export const DEFAULT_ANSWER_MODE:Record<SessionMode,AnswerMode>={interview:'judged',general:'judged',meeting:'judged',media:'judged',presentation:'judged',research:'judged',lecture:'manual',pocket:'manual'};

// How long a speaker's pause has to last before their turn counts as finished and is judged and answered
// (desktop/asr/turns.cjs, src/audio.ts); one setting of the account. In recorded meetings (AMI and AliMeeting,
// scripts/turn-pause-stats.py) a speaker paused inside an unfinished question for longer than 0.8 s in about 4 of 100
// questions, longer than 1.5 s in about 2, and longer than 2.5 s in fewer than 1.
export type AnswerWait=typeof ANSWER_WAITS[number];
export const answerWaitSchema=z.enum(ANSWER_WAITS);
export const ANSWER_WAIT_MS:Record<AnswerWait,number>={quick:800,balanced:1500,patient:2500};
export const DEFAULT_ANSWER_WAIT:AnswerWait='balanced';

type HeardPiece = { id:string; source:string; turnId:string|null; text:string };
const BACKCHANNELS = new Set(['hmm', 'hm', 'mm', 'mhm', 'mm-hmm', 'mmhmm', 'uh-huh', 'uh', 'um', 'yeah', 'yes', 'yep', 'ok', 'okay', 'right', 'sure',
  'cool', 'nice', 'great', 'alright', 'i see', 'got it', 'all right', 'thanks', 'thank you', 'understood', 'go ahead', 'bye', 'goodbye', '嗯', '嗯嗯', '好', '好的', '对', '对对', '对的', '是', '是的', '行', '哦', '噢', '啊', '你说', '您说', '你先说', '您先说', '请讲', '请说', '拜拜', '再见']);

/** An acknowledgement, handoff or farewell can stand alone or follow a substantive question. */
export function isBackchannel(text: string): boolean {
  if (text.includes('?') || text.includes('？')) return false;
  const words = text.toLowerCase().split(/[,.!;，。！；、\s]+/).filter(Boolean);
  let index = 0;
  while (index < words.length) {
    if (index + 1 < words.length && BACKCHANNELS.has(`${words[index]} ${words[index + 1]}`)) index += 2;
    else if (BACKCHANNELS.has(words[index]!)) index += 1;
    else return false;
  }
  return words.length > 0;
}

/** The speaker's current turn for a manual answer. Earlier conversation remains in the model's context. */
export function currentHeardTurn<T extends HeardPiece>(saved: readonly T[], partials: readonly HeardPiece[]) {
  const heard = saved.filter(piece => piece.source !== 'microphone' && piece.text.trim());
  const partial = partials.find(piece => piece.source !== 'microphone' && piece.text.trim());
  const last = partial ?? heard.at(-1);
  if (!last) return [];
  const pieces: HeardPiece[] = last.turnId
    ? heard.filter(piece => piece.turnId === last.turnId && piece.source === last.source)
    : partial ? [] : [last];
  if (partial) pieces.push(partial);
  return pieces;
}

// What became of the other side's latest turn that did not get a complete automatic answer: it may be for the person
// (the turn judge's 'ask', server/question-judge.ts), it is for another participant (an 'ask' with an addressee), a
// newer question arrived before it was answered, or its answer failed or was stopped.
export const HEARD_OUTCOMES=['maybe','other','superseded','unfinished'] as const;
export type HeardOutcome=typeof HEARD_OUTCOMES[number];
