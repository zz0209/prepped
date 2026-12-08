import { readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { TZDate } from '@date-fns/tz';
import { z } from 'zod';
import { Client, PreppedError } from './client.js';
import { SESSION_MODES, SETUP_FIELD_LIMITS, sessionSetupSchema, type SessionMode } from '../../shared/session-inputs.js';
import { LANGUAGE_CODES } from '../../shared/languages.js';
import { ANSWER_FRAMES, FRAME_IDS, defaultFrame } from '../../shared/answer-frames.js';
import { DIFFICULTIES, QUESTION_CATEGORIES } from '../../shared/question-categories.js';
import { ANSWER_EFFORTS, ANSWER_MODES, ANSWER_WAITS, POCKET_FREQUENCIES, POCKET_SKIP_CHARS, TRANSLATION_LANGUAGES } from '../../shared/meeting-options.js';
import { MATERIAL_LIMITS, TEXT_LIMITS } from '../../shared/text-limits.js';
import { dataExtensions } from '../../shared/data-formats.js';
import { JOB_STAGES } from '../../shared/job-target.js';
import { hasMeetingLimit, NO_MEETING_LIMIT_MICRO } from '../../shared/meeting-limit.js';
import { costForCredits, creditsForCost } from '../../shared/credit-units.js';
import { appearanceChange, quickActionsChange } from '../../shared/overlay-inputs.js';
import { CUSTOM_WORD_CHARS, CUSTOM_WORDS_MAX } from '../../shared/custom-words.js';
import { EXPORT_TYPES, exportFileName, fullDate, prepareExport, transcriptDocx, transcriptText } from '../../shared/transcript-export.js';
import { blockText, transcriptBlocks, type BlockPiece } from '../../shared/transcript-blocks.js';
import { AGENT_ACCESS_LEVELS } from '../../shared/agent-access.js';
import { analyzeMeetingRuns, meetingActivityRange, meetingOverlapsSpan, sliceMeetingTurns } from '../../shared/meeting-runs.js';

// Every operation an agent can ask of Prepped, once: its name, what it does, its input and the HTTP requests it makes
// (docs/API.md). The command line (src/cli.ts) makes each a subcommand and the MCP server (src/mcp.ts) a tool, so the two
// always offer the same operations.

/** read: changes nothing; write: creates or changes; delete: removes; paid: spends the account's credits. */
export type Effect = 'read' | 'write' | 'delete' | 'paid';
/**
 * The files an operation reads and writes. The command line and the MCP server on the person's computer use files on
 * it (localFiles); Prepped's online MCP server (server/mcp-remote.ts) reads files from the https addresses the agent
 * gives and returns an exported file in the result.
 */
export type FileAccess = {
  /** The file `ref` names, refused with `tooLarge` (given its size when known) when it is larger than `maxBytes`. */
  read(ref: string, maxBytes: number, tooLarge: (shown: string, bytes: number | null) => string): Promise<{ name: string; data: Buffer<ArrayBuffer>; shown: string }>;
  /** A downloaded file, saved under `name` or where `output` says. */
  save(name: string, data: Buffer, type: string, output?: string): Promise<Record<string, unknown>>;
};
export const localFiles = (cwd: string): FileAccess => ({
  async read(ref, maxBytes, tooLarge) {
    const full = path.resolve(cwd, ref);
    const { size } = await stat(full);
    if (size > maxBytes) throw new PreppedError(tooLarge(full, size));
    return { name: path.basename(full), data: await readFile(full), shown: full };
  },
  async save(name, data, _type, output) {
    const given = output ? path.resolve(cwd, output) : cwd;
    const target = path.extname(given) ? given : path.join(given, name);
    await writeFile(target, data);
    return { path: target, bytes: data.length };
  },
});
// `timeZone`: the person's, null where it is not known (online), so a local time needs its zone given.
export type Context = { client: () => Promise<Client>; cwd: string; timeZone: string | null; now: () => Date; files?: FileAccess };
const filesOf = (context: Context) => context.files ?? localFiles(context.cwd);
export type Operation = {
  name: string; title: string; description: string; effect: Effect;
  /** The input field the command line takes as its first plain argument (`prepped meetings get <id>`). */
  positional?: string;
  input: z.ZodObject<z.ZodRawShape>;
  run: (context: Context, input: any) => Promise<unknown>;
};

/**
 * Pictures a result carries for the person to see, kept under this key: the MCP server gives them as images after the
 * result's text (src/mcp.ts), and the result's JSON, which the command line prints, leaves them out.
 */
export const IMAGES = Symbol('images');
export type ResultImage = { mimeType: string; data: string };

function operation<S extends z.ZodRawShape>(spec: Omit<Operation, 'input' | 'run'> & { input: S; run: (context: Context, input: z.infer<z.ZodObject<S>>) => Promise<unknown> }): Operation {
  return { ...spec, input: z.object(spec.input).strict() as unknown as z.ZodObject<z.ZodRawShape>, run: spec.run as Operation['run'] };
}

// Inputs used by many operations.
const uuid = (what: string) => z.string().uuid().describe(`The ${what}'s id`);
const type = z.enum(SESSION_MODES).describe('Meeting type, chosen from what the meeting is for the person. interview: a job interview of theirs, a recruiter call or a mock interview. meeting: a team, lab or project meeting, a 1:1, a client or sales call. presentation: a talk, defense, demo or pitch they give. media: the press or a podcast interviews them, or they host one. research: they interview users or customers for research. lecture: they only listen, as at a lecture, a class, an open course or a seminar they sit in on; Prepped transcribes and translates, and explains or suggests questions for the speaker only when they ask, never answering for them. pocket: pocket hints, a conversation in person or on a call where they cannot look things up (a dinner, a trade fair, a call with someone from another field); the phone or computer hears the room, and when the other person brings up a field, a company, a term or a trend, a card shows its key point and one sentence to say, with its sources; setup.about is what the person does, which the hints skip and link to. Any other type shows the same cards beside its answers with setup.pocketHints true. general: anything else.');
const setup = z.record(z.string(), z.unknown()).describe('The fields of the meeting type (agenda, goals, myRole for a meeting; company, role, round, jobDescription for an interview; …). The `types` operation gives every field with how to choose it, its default and its limit. Give the fields the person\'s words or files support and leave the others to their defaults. Given fields replace those fields only.');
const start = z.string().describe('When the meeting starts: local time as 2026-11-06T14:00 in timeZone, or an ISO time with its offset (2026-11-06T19:00:00Z)');
const timeZone = z.string().describe('IANA time zone such as America/New_York or Asia/Shanghai; this computer\'s time zone when left out. Give it only when the person names another zone for the meeting.');
const participants = z.array(z.string().min(1).max(120)).max(50).describe('The other people in the meeting, as names with their roles if known, such as "Dana (manager)"');
const purpose = z.string().max(4000).describe('What the meeting is for, in a sentence or a few');
const instructions = z.string().max(4000).describe('Standing instructions for the answers Prepped writes in this meeting: facts and requirements no field covers, such as the graduation date, how to state work authorization, the experiences to stress, the questions to ask at the start. No words about length or style (concise, brief, short): they override setup.responseStyle, which holds the length, tone and form; the answer language goes in language.');
const files = z.array(z.string().min(1)).describe(`Local documents (PDF, DOCX, PPTX, TXT, Markdown) or datasets (${dataExtensions.join(', ')}) up to 8 MiB each. Relative paths start at the current folder. Use talk_slides for the presentation deck.`);
const urls = z.array(z.string().url()).describe('Web pages, PDFs on the web or Google Docs/Slides/Sheets shared by link, read now and attached as material');
const model = z.string().min(1).max(100).describe('A model id from `whoami` (its models with available: true). Leave it out: Prepped chooses the model for the meeting type. Give one only when the person names it.');
const language = z.enum(LANGUAGE_CODES).describe('Language code, or auto');
const answerLanguage = language.describe('The language Prepped answers in. auto (default): the language of each question. A code when the person wants every answer in one language whatever is spoken, such as "answer in Chinese" → zh.');
// A meeting's own switches (server/app-core.ts PATCH /api/sessions/:id).
const agentAccessField = z.enum(AGENT_ACCESS_LEVELS).optional().describe('Privacy boundary for connected AI tools: full (default), summary_only (metadata and notes only; raw transcript and documents withheld), or hidden (completely invisible to agents). Agents can tighten this setting when asked, but can never relax it.');
const prepControls = {
  preparationBy: z.enum(['prepped','agent']).optional().describe('Who prepares this meeting. prepped uses the Prepped model. agent means you prepare the requested material yourself and attach the result.'),
  preparationTiming: z.enum(['scheduled','manual','now']).optional().describe('When Prepped prepares: scheduled follows account settings; manual waits for an explicit start; now uses credits as soon as material is indexed. For now, call prep_wait until ready or blocked.'),
};
async function checkPrepControls(client:Client,input:{preparationBy?:string;preparationTiming?:string}){
  if (!input.preparationBy && !input.preparationTiming) return;
  const {service,token}=await client.request('GET','/api/agent/me');
  if (!service.meetingPreparationControls) throw new PreppedError('Update the Prepped service for this connection to use per-meeting preparation settings. Keep the existing authorization.',409,'PREPARATION_SETTINGS_UNAVAILABLE');
  if (input.preparationTiming==='now' && input.preparationBy!=='agent' && token && !token.scopes.includes('paid')) throw new PreppedError('Immediate Prepped preparation requires the paid permission for this connection.',403,'MISSING_PAID_SCOPE');
}
const meetingSwitches = {
  answers: z.enum(ANSWER_MODES).optional().describe('When Prepped answers during the meeting. judged (default): the turns that need an answer, right for most meetings. manual: only when the person asks for one ("only when I press the button"). every: each turn of the other side, when nearly every turn is a question for the person (a rapid-fire mock interview).'),
  keepRecord: z.boolean().optional().describe('Keep the meeting\'s transcript and answers after the app closes (default true). false when the person says the meeting is confidential or not to keep a record.'),
  limitCredits: z.number().min(0).max(9999).nullable().optional().describe('The most credits the meeting\'s live answers and writing may use. By default the meeting uses the account\'s credits without a limit of its own; null removes the meeting\'s own limit. Give a number only when the person names a meeting budget.'),
  speed: z.enum(['standard', 'ultrafast']).optional().describe('How fast the provider serves the meeting\'s answers: standard (default), or ultrafast on supported OpenAI models. Ultrafast uses more credits for each answer and raises an existing meeting limit to at least 150 credits unless limitCredits is given. Choose it only when the person asks for faster answers and accepts the credits it uses. Another model returns to standard.'),
  reasoning: z.enum(['default', ...ANSWER_EFFORTS]).optional().describe('How long the meeting\'s model thinks before each answer. default: the model\'s own, the quickest it answers well at; leave it unless the person asks. none, low, medium or high: more thinking weighs more before answering, and its first words come seconds later and use more credits. Choose medium or high only when the person asks for the model to think before it answers; a model without that level uses the nearest higher one it has.'),
};
const switchesOf = (input: { answers?: string; keepRecord?: boolean; limitCredits?: number | null; speed?: string; reasoning?: string; agentAccess?: string; preparationBy?:string; preparationTiming?:string }) => ({
  ...(input.preparationBy ? {preparationBy:input.preparationBy} : {}), ...(input.preparationTiming ? {preparationTiming:input.preparationTiming} : {}),
  ...(input.answers ? { answerMode: input.answers } : {}), ...(input.keepRecord !== undefined ? { saveHistory: input.keepRecord } : {}),
  ...(input.limitCredits !== undefined ? { sessionLimitMicro: input.limitCredits === null ? NO_MEETING_LIMIT_MICRO : costForCredits(input.limitCredits) } : {}), ...(input.speed ? { serviceTier: input.speed } : {}),
  ...(input.reasoning ? { reasoningEffort: input.reasoning === 'default' ? null : input.reasoning } : {}),
  ...(input.agentAccess ? { agentAccess: input.agentAccess } : {}),
});
/** A meeting's change; an earlier Prepped, which has no thinking setting, says so. */
async function changeMeeting(client: Client, sessionId: string, change: Record<string, unknown>) {
  try { return (await client.request('PATCH', `/api/sessions/${sessionId}`, { json: change })).session; }
  catch (error) {
    if ('reasoningEffort' in change && error instanceof PreppedError && error.status === 400 && /reasoningEffort/.test(error.message)) throw new PreppedError('This Prepped has no setting for how long the model thinks before answering. Update Prepped to set reasoning, or leave it out.', error.status, error.code);
    throw error;
  }
}

/** A request an older Prepped does not take: its agent tokens do not reach the route, or it has no such route. */
const olderService = (error: unknown) => error instanceof PreppedError && ((error.status === 403 && error.code === 'AGENT_NOT_ALLOWED') || (error.status === 404 && error.message === 'API route not found.'));
// This computer's choice to read a meeting's shared screen from its start (server/screen-reading.ts readsAtStart).
const readScreen = z.boolean().describe('Whether the desktop app on this computer starts reading the shared screen when the meeting starts, as the meeting page\'s "Read the shared screen when this meeting starts": for a coding interview or a meeting where the person works on a project in a web editor with an AI agent, or a demo of code. A presentation with slides follows them on screen anyway (talk_follow). Each frame is read with the provider\'s low-cost vision model within the meeting\'s limit. The choice belongs to this computer: a meeting run on another computer follows that computer\'s choice. Give it only when the person asks for the screen to be read or the meeting plainly needs it.');
async function setReadScreen(client: Client, sessionId: string, on: boolean): Promise<boolean | null> {
  try {
    return (await client.request('PUT', `/api/sessions/${sessionId}/screen-reading`, { json: { atStart: on } })).atStart;
  } catch (error) {
    if (olderService(error)) throw new PreppedError('This Prepped sets screen reading only on the meeting\'s page in the app. Update Prepped, or tell the person to turn on "Read the shared screen when this meeting starts" there.', (error as PreppedError).status, (error as PreppedError).code);
    throw error;
  }
}
/** This computer's choice, or null where Prepped keeps none (the web, or an earlier desktop app). */
async function readsScreenAtStart(client: Client, sessionId: string): Promise<boolean | null> {
  try { return (await client.request('GET', `/api/sessions/${sessionId}/screen-reading`)).atStart; }
  catch (error) { if (olderService(error)) return null; throw error; }
}

const MATERIAL_TYPES = ['.pdf', '.docx', '.pptx', '.txt', '.md', ...dataExtensions.map(extension => '.' + extension)];
// A presentation's deck (server/talk-deck.ts), and its draft script as a file.
const DECK_TYPES = ['.pptx', '.pdf'];
const DECK_BYTES = 80 * 1024 * 1024;
const SCRIPT_TYPES = ['.txt', '.md', '.docx', '.pdf'];
const SCRIPT_BYTES = DECK_BYTES;
// A calendar invitation (server/calendar.ts) and a resume file (server/resumes.ts) as the service takes them.
const INVITATION_BYTES = 2 * 1024 * 1024;
const RESUME_BYTES = 8 * 1024 * 1024;
// A meeting held elsewhere (server/meeting-import.ts): its transcript as captions or as text.
const IMPORT_TYPES = ['.vtt', '.srt', '.txt', '.md'];
const IMPORT_BYTES = 8 * 1024 * 1024;
const IMPORT_BATCH = 25;
// A recording the desktop app transcribes (desktop/recording-import.cjs, which lists the same types).
const RECORDING_TYPES = ['.mp3', '.m4a', '.aac', '.wav', '.ogg', '.oga', '.opus', '.flac', '.webm', '.mp4', '.mov', '.weba'];
// A time span's end for meetings_list and meetings_search: a date (its start in the zone), a local time, an ISO time, or now.
const spanBound = z.string().describe('A date (2026-11-02), a local time (2026-11-02T09:00) in timeZone, an ISO time, or "now"');
function timeBound(context: Context, text: string | undefined, zone: string | undefined): number | undefined {
  if (text === undefined) return undefined;
  if (text.trim().toLowerCase() === 'now') return context.now().getTime();
  return Date.parse(instant(/^\d{4}-\d{2}-\d{2}$/.test(text.trim()) ? `${text.trim()}T00:00` : text, zoneOf(context, zone)));
}
/** A meeting's notes: the newest complete ones, or null. */
const notesOf = (detail: { messages: any[] }) => [...detail.messages].reverse().find(message => message.role === 'assistant' && message.kind === 'notes' && message.status === 'complete')?.content ?? null;
/**
 * A meeting's record as a document, built as the meeting page's Export builds it (shared/transcript-export.ts): each
 * speaker's continuous speech one turn (shared/transcript-blocks.ts), with its clock time in `zone` (UTC online when
 * the person's is not given). markdown adds the notes, the questions and answers Prepped wrote and the pocket hints it showed.
 */
async function meetingDocument(context: Context, detail: any, format: 'markdown' | 'text' | 'docx', given: string | undefined, output: string | undefined) {
  const session = detail.session;
  const zone = given || context.timeZone ? zoneOf(context, given) : 'UTC';
  const speakerOf = (piece: any) => piece.source === 'microphone' ? 'You' : piece.source === 'manual' ? 'Added text'
    : piece.speakerName ?? (piece.speaker?.label ? piece.speaker.label : 'Other side');
  const lines = transcriptBlocks(detail.transcripts as (BlockPiece & { createdAt: string })[]).map(block => ({ at: block[0]!.createdAt, speaker: speakerOf(block[0]), mine: block[0]!.source === 'microphone', text: blockText(block) }));
  const notes = notesOf(detail);
  if (!lines.length && format !== 'markdown') throw new PreppedError('This meeting has no transcript to export.', 409, 'EMPTY');
  const words = { locale: 'en-US', timeZone: zone, transcript: 'Transcript', participants: 'Participants' };
  const prepared = lines.length ? prepareExport({ title: session.title, startedAt: session.startedAt, endedAt: session.endedAt, participants: session.participants, lines }, words) : null;
  if (format === 'text') return { text: transcriptText(prepared!), timeZone: zone };
  if (format === 'docx') return { saved: await filesOf(context).save(exportFileName(prepared!, 'docx'), Buffer.from(await transcriptDocx(prepared!)), EXPORT_TYPES.docx, output), timeZone: zone };
  // Questions and answers in the order asked; the request behind the notes is Prepped's own, left out with them.
  const messages = detail.messages as any[];
  const asked = messages.filter((message, index) => message.status === 'complete' && message.kind !== 'notes' && !(message.role === 'user' && messages[index + 1]?.kind === 'notes'));
  const out = [`# ${session.title}`, ''];
  if (prepared) out.push(prepared.when, ...(prepared.participants ? ['', prepared.participants] : []), '');
  if (notes) out.push(notes.trim(), '');
  if (prepared) {
    out.push('## Transcript', '');
    let day = prepared.turns[0]!.day;
    for (const turn of prepared.turns) {
      if (turn.day !== day) { out.push(`### ${fullDate(turn.at, words)}`, ''); day = turn.day; }
      out.push(`**${turn.speaker}** · ${turn.time}  `, turn.text, '');
    }
  }
  if (asked.length) {
    out.push('## Questions and answers', '');
    for (const message of asked) out.push(message.role === 'user' ? `**Question:** ${message.content.trim()}` : message.content.trim(), '');
  }
  // The cards the meeting showed, in the order they came (a service before 0.38.9 sends none).
  const hints = (detail.pocketHints ?? []) as { topic: string; headline: string; facts: string[]; line: string; sources: { url: string; title: string }[]; createdAt: string }[];
  if (hints.length) {
    // The same clock as the transcript's turns.
    const clockOf = new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
    out.push('## Pocket hints', '');
    for (const hint of hints) {
      out.push(`**${hint.topic}** · ${clockOf.format(new Date(hint.createdAt))}  `, hint.headline, '');
      for (const fact of hint.facts) out.push(`- ${fact}`);
      if (hint.facts.length) out.push('');
      if (hint.line) out.push(`Say: ${hint.line}`, '');
      if (hint.sources.length) out.push(`Sources: ${hint.sources.map(source => `[${source.title || source.url}](${source.url})`).join(', ')}`, '');
    }
  }
  return { markdown: `${out.join('\n').trimEnd()}\n`, timeZone: zone };
}
const newSectionId = () => crypto.randomUUID().replaceAll('-', '').slice(0, 12);
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

// Times: a local time in a zone becomes the instant the service keeps.
const ZONES = new Set([...Intl.supportedValuesOf('timeZone'), 'UTC']);
function zoneOf(context: Context, given?: string): string {
  const zone = given ?? context.timeZone;
  if (!zone) throw new PreppedError('Give timeZone, the person\'s IANA time zone such as America/New_York or Asia/Shanghai: Prepped online does not know where the person is. Ask the person when nothing they said or wrote shows it.');
  if (!ZONES.has(zone)) throw new PreppedError(`Unknown time zone "${zone}". Use an IANA name such as America/New_York or Asia/Shanghai.`);
  return zone;
}
const LOCAL_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})$/;
export function instant(text: string, zone: string): string {
  const local = LOCAL_TIME.exec(text.trim());
  if (local) {
    const [year, month, day, hour, minute] = local.slice(1).map(Number) as [number, number, number, number, number];
    return new Date(new TZDate(year, month - 1, day, hour, minute, zone).getTime()).toISOString();
  }
  if (!z.iso.datetime({ offset: true }).safeParse(text.trim()).success) throw new PreppedError(`Write the time as 2026-11-06T14:00 (local time in the time zone) or an ISO time with its offset; "${text}" is neither.`);
  return new Date(text.trim()).toISOString();
}
/** The calendar date in `zone` at `at`, as YYYY-MM-DD. */
const dateIn = (at: Date, zone: string) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
const weekdayOf = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
// Weekday names an agent may write, to 0 (Sunday) … 6 (Saturday) as server/series.ts counts them.
const WEEKDAY_NAMES: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};
function weekday(name: string): number {
  const index = WEEKDAY_NAMES[name.trim().toLowerCase()];
  if (index === undefined) throw new PreppedError(`Unknown weekday "${name}". Use mon, tue, wed, thu, fri, sat or sun.`);
  return index;
}

// A repeat rule (server/series.ts recurrenceSchema) from what an agent says: weekly on some days, or monthly on the
// first date's weekday of the month, at a local time. Without a first date, the first chosen day from today on whose
// time has not passed.
const repeatInput = {
  repeat: z.enum(['weekly', 'monthly']).optional().describe('Make the group a repeating series: weekly (on `days`) or monthly (on the same weekday of the month as `firstDate`, such as the 2nd Tuesday). Each meeting is made by itself when the previous one is over.'),
  days: z.array(z.string()).max(7).optional().describe('Weekdays of a weekly series: mon, tue, wed, thu, fri, sat, sun'),
  time: z.string().regex(/^\d{2}:\d{2}$/).optional().describe('Local start time, 24-hour HH:MM, such as 14:00'),
  minutes: z.number().int().min(5).max(600).optional().describe('How long each meeting lasts, in minutes (default 60)'),
  every: z.number().int().min(1).max(12).optional().describe('Every how many weeks or months (default 1)'),
  firstDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Date of the first meeting, YYYY-MM-DD; for weekly it defaults to the next chosen day'),
  timeZone: timeZone.optional(),
};
type RepeatInput = { repeat?: 'weekly' | 'monthly'; days?: string[]; time?: string; minutes?: number; every?: number; firstDate?: string; timeZone?: string };
// A series' shared memory (server/series-memory.ts).
const groupMemory = z.boolean().describe('Whether the group\'s meetings keep a shared memory: the decisions, action items, progress, facts and terms of each meeting, which the next ones read (on by default). Leave it on unless the person asks for each meeting to start fresh or for nothing to be kept.');
// The first (groups_create) or next (groups_update) meeting of a series takes these, and each meeting after it carries
// them on (server/series.ts).
const seriesMeeting = { purpose: purpose.optional(), participants: participants.optional(), instructions: instructions.optional(), language: answerLanguage.optional(), ...meetingSwitches };
type SeriesMeetingInput = { purpose?: string; participants?: string[]; instructions?: string; language?: string; answers?: string; keepRecord?: boolean; limitCredits?: number | null; speed?: string; reasoning?: string };
const seriesMeetingChange = (input: SeriesMeetingInput) => ({ ...(input.purpose ? { purpose: input.purpose } : {}), ...(input.participants ? { participants: input.participants } : {}),
  ...(input.instructions !== undefined ? { instructions: input.instructions } : {}), ...(input.language ? { language: input.language } : {}), ...switchesOf(input) });
export function repeatRule(input: RepeatInput, context: Context) {
  const zone = zoneOf(context, input.timeZone);
  if (!input.time) throw new PreppedError('A repeating series needs its start time, such as time: "14:00".');
  const days = [...new Set((input.days ?? []).map(weekday))];
  let first = input.firstDate;
  if (input.repeat === 'monthly' && !first) throw new PreppedError('A monthly series needs firstDate: its meetings fall on that date\'s weekday of the month (the 1st to 4th, or the last).');
  if (!first) {
    if (!days.length) throw new PreppedError('A weekly series needs days, such as ["fri"], or a firstDate.');
    const today = dateIn(context.now(), zone);
    for (let offset = 0; offset < 8 && !first; offset++) {
      const date = new Date(Date.parse(`${today}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
      if (days.includes(weekdayOf(date)) && Date.parse(instant(`${date}T${input.time}`, zone)) > context.now().getTime()) first = date;
    }
  }
  if (input.repeat === 'weekly' && days.length && !days.includes(weekdayOf(first!))) throw new PreppedError(`firstDate ${first} is a ${WEEKDAYS[weekdayOf(first!)]}, which is not one of the chosen days.`);
  return { frequency: input.repeat!, interval: input.every ?? 1, weekdays: input.repeat === 'weekly' && days.length ? days.sort((a, b) => a - b) : [weekdayOf(first!)],
    start: `${first}T${input.time}`, minutes: input.minutes ?? 60, timeZone: zone };
}

// Material: files on this computer, web pages and text, for a meeting or a group. Every file is read before anything is
// created, so a wrong path or type stops the operation before it changes the account.
type Material = { parts: { blob: Blob; name: string }[]; urls: string[] };
async function readMaterial(context: Context, input: { files?: string[]; urls?: string[]; text?: string; textName?: string }): Promise<Material> {
  const parts: Material['parts'] = [];
  for (const file of input.files ?? []) {
    const { name, data, shown } = await filesOf(context).read(file, 8 * 1024 * 1024, where => `${where}: each material upload can be up to 8 MiB.`);
    if (!MATERIAL_TYPES.includes(path.extname(name).toLowerCase())) throw new PreppedError(`${shown}: supported material files are ${MATERIAL_TYPES.join(', ')}.`);
    parts.push({ blob: new Blob([data]), name });
  }
  if (input.text !== undefined) {
    const name = input.textName ?? 'notes.md';
    if (!['.md', '.txt'].includes(path.extname(name).toLowerCase())) throw new PreppedError('Name text material with .md or .txt, such as requirements.md.');
    parts.push({ blob: new Blob([input.text]), name });
  }
  return { parts, urls: input.urls ?? [] };
}
/** A meeting or a group holds up to 8 documents (server/reference-documents.ts): material that would pass them stops the
 * operation before it changes anything, with what to do instead. */
function roomFor(existing: number, material: Material) {
  const adding = material.parts.length + material.urls.length;
  if (existing + adding <= MATERIAL_LIMITS.documents) return;
  throw new PreppedError(`A meeting or a group holds up to ${MATERIAL_LIMITS.documents} documents (${MATERIAL_LIMITS.characters.toLocaleString('en-US')} characters in all); it has ${existing} and this adds ${adding}. Nothing was changed. Attach the documents that matter most; put the others in one folder and add it with projects_add (a project folder has no such limit and is searched during the meeting), or join short notes into one text.`, 409, 'MATERIAL_LIMIT');
}
async function attach(client: Client, owner: string, material: Material) {
  const documents: unknown[] = [];
  for (const part of material.parts) {
    const form = new FormData();
    form.append('file', part.blob, part.name);
    documents.push((await client.request('POST', `${owner}/documents`, { form })).document);
  }
  for (const url of material.urls) documents.push((await client.request('POST', `${owner}/documents/web`, { json: { url } })).document);
  return documents;
}
const materialInput = {
  files: files.optional(),
  urls: urls.optional(),
  text: z.string().min(1).max(200_000).optional().describe('Text to attach as one document, such as requirements or notes written for this meeting'),
  textName: z.string().min(1).max(120).optional().describe('File name for `text`, ending in .md or .txt (default notes.md)'),
};

/** A meeting or a group, by exactly one of `meeting` and `group`. */
function ownerOf(input: { meeting?: string; group?: string }): string {
  if (Boolean(input.meeting) === Boolean(input.group)) throw new PreppedError('Give either meeting or group, not both.');
  return input.meeting ? `/api/sessions/${input.meeting}` : `/api/groups/${input.group}`;
}

// What an agent sees of a meeting: what meetings_create and meetings_update set, under the names they take (type, start,
// group, answers, keepRecord, limitCredits, speed, reasoning), so it reads back what it set, and the credits it used. A
// meeting without a credit limit of its own (shared/meeting-limit.ts) has limitCredits null; one without its own
// thinking choice, also from an earlier Prepped that has none, has reasoning default.
const meetingOut = ({ mode, scheduledAt, groupId, answerMode, saveHistory, sessionLimitMicro, serviceTier, reasoningEffort, costMicro, costCredits: _credits, sessionLimitCredits: _limitCredits, ...session }: any) => ({
  ...session, type: mode, start: scheduledAt, group: groupId, answers: answerMode, keepRecord: saveHistory,
  limitCredits: hasMeetingLimit(sessionLimitMicro) ? creditsForCost(sessionLimitMicro) : null, speed: serviceTier, reasoning: reasoningEffort ?? 'default', creditsUsed: creditsForCost(costMicro) });
const meetingBrief = (session: any) => ({ id: session.id, title: session.title, type: session.mode, status: session.status, start: session.scheduledAt, startedAt: session.startedAt ?? null, resumedAt: session.resumedAt ?? null, endedAt: session.endedAt ?? null,
  lastActivityAt: meetingActivityRange(session).lastActivityAt, agentAccess: session.agentAccess ?? 'full',
  group: session.groupId, purpose: session.purpose, participants: session.participants, model: session.model, ...(session.calendar ? { calendar: session.calendar } : {}), updatedAt: session.updatedAt });
// A group's repeat rule (server/series.ts) as groups_create and groups_update take it.
function repeatOut(rule: { frequency: 'weekly' | 'monthly'; interval: number; weekdays: number[]; start: string; minutes: number; timeZone: string } | null) {
  if (!rule) return { repeat: 'none' as const };
  return { repeat: rule.frequency, ...(rule.frequency === 'weekly' ? { days: rule.weekdays.map(day => WEEKDAYS[day]) } : {}), time: rule.start.slice(11), minutes: rule.minutes,
    every: rule.interval, firstDate: rule.start.slice(0, 10), timeZone: rule.timeZone };
}
// What an agent sees of a group: its type, its repeat rule and whether its meetings keep a shared memory, under the names
// groups_create and groups_update take.
const groupOut = ({ mode, recurrence, memoryEnabled, costMicro, ...group }: any) => ({ ...group, type: mode, ...repeatOut(recurrence), memory: memoryEnabled, creditsUsed: creditsForCost(costMicro) });
// An interview group is a job target (server/job-target.ts): its stage and posting, its rounds in time order, the job's
// requirements with the evidence quoted from the person's material, the person's stories, and what the rounds showed.
const jobInput = {
  stage: z.enum(JOB_STAGES).optional().describe('An interview group\'s job target stage: preparing, interviewing, offer or closed'),
  postingUrl: z.url({ protocol: /^https?$/ }).max(2000).nullable().optional().describe('An interview group\'s job posting address'),
  location: z.string().max(200).optional().describe('An interview group\'s job location'),
};
const jobOut = (detail: any) => ({
  stage: detail.target.stage, postingUrl: detail.target.postingUrl, location: detail.location,
  rounds: (detail.rounds as any[]).map(round => ({ id: round.id, title: round.title, round: round.round, practice: round.practice, status: round.status, start: round.scheduledAt, prepared: round.prepared })),
  next: detail.next ? { id: detail.next.id, title: detail.next.title, round: detail.next.round, start: detail.next.scheduledAt } : null,
  requirements: (detail.target.requirements as any[]).map(item => ({ id: item.id, text: item.text, importance: item.importance, evidence: item.status, quotes: item.evidence.map((piece: any) => ({ source: piece.source, from: piece.label, quote: piece.quote })), toPrepare: item.question })),
  stories: (detail.target.stories as any[]).map(story => ({ id: story.id, title: story.title, situation: story.situation, task: story.task, action: story.action, result: story.result, answers: story.questionTypes, proves: story.proves })),
  insights: (detail.target.insights as any[]).filter(item => !item.done).map(item => ({ kind: item.kind, content: item.content })),
});
const jobChange = (input: { stage?: string; postingUrl?: string | null; location?: string }) => ({ ...(input.stage ? { stage: input.stage } : {}), ...(input.postingUrl !== undefined ? { postingUrl: input.postingUrl } : {}), ...(input.location !== undefined ? { location: input.location } : {}) });
// What an agent sees of a project (server/knowledge.ts): its state, size, repository and brief. A copy of a repository
// that another project of the same meeting or group is read in place of (sameAs) is neither downloaded nor read: its
// status is copy. The overview and the AI coding tools' memory files run to a hundred thousand characters for a large
// project, so they come as their sizes and paths unless `full` asks for their text (projects_get).
const projectOut = (project: any, full = false) => {
  const { status, overview, codingMemory, ...rest } = project;
  return { ...rest, status: project.sameAs ? 'copy' : status,
    ...(overview === undefined ? {} : full ? { overview } : { overviewCharacters: String(overview).length }),
    ...(codingMemory === undefined ? {} : { codingMemory: full ? codingMemory
      : (codingMemory as any[]).map(file => ({ path: file.path, tools: file.toolNames ?? file.tools, characters: file.chars, truncated: file.truncated })) }) };
};
const projectListOut = (list: any) => ({ ...list, projects: (list.projects as any[]).map(project => projectOut(project)), groupProjects: (list.groupProjects as any[] | undefined)?.map(project => projectOut(project)) });
const documentOut = (document: any) => ({ id: document.id, name: document.name, characters: document.characters, groupId: document.groupId ?? null, origin: document.origin ?? null, createdAt: document.createdAt });

// What the agent passes on to the person with a result, in `tellThePerson` (the MCP instructions and SKILL.md ask it
// to): that Prepped was started on this computer, and where a meeting's preparation runs and what it needs.
const APP_STARTED = process.platform === 'darwin'
  ? 'Prepped was not running on this Mac, so it was started in the background: only its icon shows, in the menu bar. Its window does not need to be open.'
  : 'Prepped was not running on this computer, so it was started in the background: only its icon shows, in the notification area of the taskbar. Its window does not need to be open.';
const PREPARED_HERE = 'Prepped prepares this meeting by itself on this computer. It reads the material and gathers facts and sources for likely topics. Prepped has to keep running until it finishes. Closing its window is fine. Quitting Prepped pauses the preparation, which continues the next time Prepped opens. prep_status shows its progress.';
const PREPARED_ONLINE = 'Prepped prepares this meeting by itself online. It reads the material and gathers facts and sources for likely topics. Nothing has to stay open on this computer. prep_status shows its progress.';
/** For a planned meeting that Prepped is about to prepare, or is preparing (server/auto-prep.ts): where the preparation
 * runs, in the desktop app on this computer (a local service) or online, and what it needs. */
async function preparation(client: Client, sessionId: string | null | undefined, monitor=false): Promise<{ tellThePerson?: string[]; nextTool?:{name:string;arguments:{meeting:string}}; preparationState?:string; monitoring?:unknown }> {
  if (!sessionId) return {};
  const { auto, preparationBy, preparationTiming } = await client.request('GET', `/api/sessions/${sessionId}/auto-prep`);
  if (preparationBy==='agent') return {tellThePerson:['The connected agent is responsible for preparing and attaching the requested work.']};
  if (preparationTiming==='now') {
    const monitoring=monitor ? await waitForPreparation(client,sessionId,5) : undefined;
    const nextTool={name:'prep_wait',arguments:{meeting:sessionId}};
    if (monitoring?.status==='blocked') return {preparationState:monitoring.reason,monitoring};
    if (monitoring?.status==='ready') return {preparationState:'ready',monitoring};
    return {preparationState:auto.state,monitoring,nextTool};
  }
  if (!['waiting', 'indexing', 'running'].includes(auto.state)) return {};
  const { service } = await client.request('GET', '/api/agent/me') as { service: { mode: 'local' | 'hosted' } };
  return { tellThePerson: [service.mode === 'local' ? PREPARED_HERE : PREPARED_ONLINE] };
}
type GroupMeeting = { id: string; status: string; scheduledAt: string | null };
/**
 * A group's next meeting: its earliest planned meeting whose time is not over (its series' length, an hour without
 * one), else one planned without a time. A planned meeting whose time is over was not held; the series moves it to its
 * next time (server/series.ts).
 */
export function nextOfGroup<T extends GroupMeeting>(sessions: T[], recurrence: { minutes: number } | null | undefined, now: Date): T | null {
  const length = (recurrence?.minutes ?? 60) * 60_000;
  const planned = sessions.filter(session => session.status === 'planned');
  return planned.filter(session => session.scheduledAt && Date.parse(session.scheduledAt) + length > now.getTime()).sort((a, b) => a.scheduledAt!.localeCompare(b.scheduledAt!))[0]
    ?? planned.find(session => !session.scheduledAt) ?? null;
}
/** A group's next meeting, which its material and projects are prepared for. */
async function nextPlanned(client: Client, groupId: string, now: Date): Promise<string | null> {
  const { group, sessions } = await client.request('GET', `/api/groups/${groupId}`) as { group: { recurrence: { minutes: number } | null }; sessions: GroupMeeting[] };
  return nextOfGroup(sessions, group.recurrence, now)?.id ?? null;
}
const preparationOf = async (client: Client, owner: { meeting?: string; group?: string }, now: Date) => preparation(client, owner.meeting ?? await nextPlanned(client, owner.group!, now));

/** Runs an operation; when it had to start the closed desktop app, the result tells the person so. */
export async function perform(operation: Operation, context: Context, input: unknown): Promise<unknown> {
  const clients: Client[] = [];
  const result = await operation.run({ ...context, client: async () => { const made = await context.client(); clients.push(made); return made; } }, input);
  if (!clients.some(client => client.startedApp)) return result;
  const told = (result as { tellThePerson?: string[] }).tellThePerson ?? [];
  return { ...result as object, tellThePerson: [APP_STARTED, ...told] };
}
const prepOut = (prep: any) => prep && ({ status: prep.status, stale: prep.stale, model: prep.model, startedAt: prep.startedAt, finishedAt: prep.finishedAt, error: prep.error,
  stopReason: prep.stopReason, creditsUsed: creditsForCost(prep.costMicro), progress: prep.progress, topics: prep.topicCount });
// What a preparation started now is expected to use (POST /api/sessions/:id/prep/estimate), in credits.
const estimateOut = (estimate: any) => estimate && { credits: creditsForCost(estimate.costMicro), projectGuidesToWrite: estimate.projects, files: estimate.files, model: estimate.readingModel };
async function waitForPreparation(client:Client,meeting:string,waitSeconds:number) {
  const deadline=Date.now()+waitSeconds*1000;
  while(true) {
    const {auto,preparationBy,preparationTiming}=await client.request('GET',`/api/sessions/${meeting}/auto-prep`);
    const {prep,inUse}=await client.request('GET',`/api/sessions/${meeting}/prep`);
    const run=prepOut(prep);
    if (run?.status==='ready' && inUse?.current && auto.state!=='indexing' && preparationBy!=='agent') return {status:'ready' as const,preparation:run};
    const active=run && ['reading','drafting','embedding'].includes(run.status);
    const pending=['waiting','running','indexing','ready','elsewhere','live-meeting'].includes(auto.state);
    if (!active && (preparationBy!=='prepped'||preparationTiming!=='now'||!pending)) {
      const resume=run?.status==='error' && run.error?.includes('Resume preparation to rewrite');
      return {status:'blocked' as const,reason:auto.state,automatic:auto,preparation:run,
        ...(auto.state==='no-material'?{instruction:'Attach the requested material, then call prep_wait.'}:{}),
        ...(resume?{recoveryTool:{name:'prep_resume',arguments:{meeting}}}:{})};
    }
    const remaining=deadline-Date.now();
    if (remaining<=0) return {status:'monitoring' as const,automatic:auto,preparation:run,nextTool:{name:'prep_wait',arguments:{meeting}}};
    await new Promise(resolve=>setTimeout(resolve,Math.min(remaining,2500)));
  }
}
// A presentation whose script is now the one to read word for word shows it as written (setup.scriptUse verbatim), as the
// preparation page does after a version is used again or written from a rehearsal (src/ScriptWorkbench.tsx).
async function showAsWritten(client: Client, meetingId: string) {
  const { session } = await client.request('GET', `/api/sessions/${meetingId}`);
  if (session.setup?.mode !== 'presentation' || session.setup.scriptUse === 'verbatim') return;
  await client.request('PATCH', `/api/sessions/${meetingId}`, { json: { setup: { ...session.setup, scriptUse: 'verbatim' } } });
}
// What an agent sees of a presentation's talk (server/talk.ts state): the outline with each section's slides, the deck's
// slide titles, the draft script (its start, or all of it for talk_get), whether the desktop app follows the slides, and
// what is written to say. With `said`, each section written also has what to say in it: its beats (the slide, the key
// words, the sentences, and whether it can be left out when the talk runs late), the line leading into the next
// section, and the questions it may raise with their answers.
const talkOut = (talk: any, fullScript = false, said = false) => ({
  outline: (talk.outline.sections as any[]).map(section => ({ id: section.id, title: section.title, points: section.points ? String(section.points).split('\n') : [], minutes: section.minutes,
    fromSlide: section.slides?.from ?? null, toSlide: section.slides?.to ?? null, presenter: section.presenter ?? null, written: Boolean(talk.content[section.id]), outdated: Boolean(talk.content[section.id]?.stale),
    ...(said && talk.content[section.id] ? { say: (talk.content[section.id].beats as any[]).map(beat => ({ slide: beat.slide, cue: beat.cue, say: beat.say, canLeaveOut: beat.optional })),
      transition: talk.content[section.id].transition, questions: talk.content[section.id].questions } : {}) })),
  deck: talk.deck && { name: talk.deck.name, kind: talk.deck.kind, slides: (talk.deck.slides as any[]).map(slide => `${slide.number}. ${slide.title}`) },
  script: fullScript ? { characters: talk.script.length, text: talk.script } : { characters: talk.script.length, start: talk.script.slice(0, 400) }, followSlides: talk.follow,
  writing: talk.writing, writeError: talk.error, live: talk.view && { slide: talk.view.slide, now: talk.view.now, section: talk.view.sections[talk.view.current]?.title ?? null },
});
// The switches as settings_update takes them (server/switches.ts), so an agent reads back what it turned; this computer's
// are null where the service is not a desktop app (on the web).
const settingsOut = ({ account, device }: any) => ({
  autoPrepare: account.autoPrepare.on, endAfterSilenceMinutes: account.endAfterSilenceMinutes, answerWait: account.answerWait,
  translation: device?.translation?.on ?? null, translateInto: device?.translation?.into ?? null, translateMe: device?.translation?.translateMe ?? null, recognition: device?.recognition ?? null,
  searchForOtherComputers: device?.searchForOtherComputers ?? null, overlay: device?.overlay ?? null,
  quickActions: account.quickActions ?? null, translateButton: account.translateButton ?? null, codingComments: account.codingComments ?? null, customWords: account.customWords ?? null,
  // A service before 0.40.0 sends none.
  pocketHints: account.pocketHints ?? null,
  hideFromScreenShare: device?.hideFromScreenShare ?? null, meetingDetection: device?.meetingDetection ?? null, otherSideInRoom: device?.otherSideInRoom ?? null,
});
const sectionInput = z.object({
  title: z.string().min(1).max(160).describe('A few words, as on a slide'),
  points: z.array(z.string().min(1).max(400)).max(12).default([]).describe('What the section says, one short phrase each'),
  minutes: z.number().min(0.5).max(240).nullable().optional().describe('Planned minutes, in halves (null shares what the talk\'s length leaves)'),
  fromSlide: z.number().int().min(1).max(300).nullable().optional().describe('The section\'s first slide in the deck'),
  toSlide: z.number().int().min(1).max(300).nullable().optional().describe('The section\'s last slide in the deck'),
  presenter: z.string().trim().max(80).nullable().optional().describe('With more than one presenter: the name of the other presenter who gives this section (Prepped writes nothing for the person to say in it and follows it by its slides); omitted or null: the person gives it'),
}).strict();
type SectionInput = z.infer<typeof sectionInput>;
const sectionOf = (section: SectionInput) => ({ id: newSectionId(), title: section.title, points: section.points.join('\n'), minutes: section.minutes === undefined || section.minutes === null ? null : Math.round(section.minutes * 2) / 2,
  slides: section.fromSlide && section.toSlide ? { from: section.fromSlide, to: section.toSlide } : null, presenter: section.presenter || null });

/** Setup fields given by the agent over the saved ones, of the meeting type the meeting or group will have; the answers'
 * style fields given go over the saved style. */
function mergedSetup(current: { mode: SessionMode; setup: Record<string, unknown> }, nextType: SessionMode, given?: Record<string, unknown>) {
  if (!given) return undefined;
  const style = given.responseStyle && current.setup.responseStyle ? { responseStyle: { ...current.setup.responseStyle as object, ...given.responseStyle as object } } : {};
  return nextType === current.mode ? { ...current.setup, ...given, ...style, mode: nextType } : { ...given, mode: nextType };
}
/** A new setup without a resume chosen takes the person's most recently changed resume, as a new meeting in the app does
 * (server/groups.ts newMeetingResumeId); a presentation's takes none. */
async function withNewestResume(client: Client, given: Record<string, unknown>) {
  if ('resumeId' in given || given.mode === 'presentation') return given;
  const { resumes } = await client.request('GET', '/api/resumes') as { resumes: { id: string; updatedAt: string }[] };
  const newest = [...resumes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return newest ? { ...given, resumeId: newest.id } : given;
}

const describeTypes = (only?: SessionMode) => {
  const schema = z.toJSONSchema(sessionSetupSchema, { io: 'input' }) as { oneOf: { properties: Record<string, any> }[] };
  return Object.fromEntries(schema.oneOf.map(variant => {
    const mode = variant.properties.mode.const as SessionMode;
    const fields = Object.fromEntries(Object.entries(variant.properties).filter(([field]) => field !== 'mode').map(([field, value]) => [field,
      field in SETUP_FIELD_LIMITS ? { ...value, maxLength: SETUP_FIELD_LIMITS[field] } : value]));
    return [mode, fields];
  }).filter(([mode]) => !only || mode === only));
};

export const OPERATIONS: Operation[] = [
  operation({
    name: 'whoami', title: 'Who is signed in', effect: 'read',
    description: 'The Prepped account and service this agent is signed in to, the token\'s permissions (read, write, paid), the models available, and this computer\'s time zone. Run this first.',
    input: {},
    async run(context) {
      const client = await context.client();
      return { ...await client.request('GET', '/api/agent/me'), connection: { url: client.target.url, desktop: client.target.desktop }, timeZone: context.timeZone };
    },
  }),
  operation({
    name: 'types', title: 'Meeting types and their fields', effect: 'read', positional: 'type',
    description: `The ${SESSION_MODES.length} meeting types (${SESSION_MODES.join(', ')}) and the setup fields each takes (with allowed values, defaults and length limits), as JSON Schema. Use it to fill \`setup\` in meetings_create, groups_create and their updates.`,
    input: { type: type.optional() },
    async run(_context, input) { return { types: describeTypes(input.type) }; },
  }),

  // The switches people turn most (server/switches.ts): the account's, and in the desktop app this computer's.
  operation({
    name: 'settings_get', title: 'Show the switches', effect: 'read',
    description: 'Read back the settings that settings_update accepts. Account settings include automatic preparation, silence timeout, answer wait, quickActions by meeting type, translateButton, codingComments (whether coding answers include inline section comments for talking through code live), customWords (the words speech recognition spells right in every meeting) and pocketHints (how often hints come, their language and the topics to skip). Desktop settings include translation, language, recognition, screen-sharing protection, meeting detection, room audio, searchForOtherComputers and overlay appearance (layout, glass, size, colors, opacity and matching preset, null for custom colors). Device values are null on the web. Read meeting-specific switches with meetings_get.',
    input: {},
    async run(context) { return settingsOut(await (await context.client()).request('GET', '/api/settings/switches')); },
  }),
  operation({
    name: 'settings_update', title: 'Turn switches', effect: 'write',
    description: 'Turns the switches given and leaves the others. The device ones change the desktop app on this computer at once, as its Settings do: translation needs online speech recognition and a language (into); local recognition needs its speech model on this computer. The translation uses about 50 to 120 credits an hour of speech. To have a meeting translated on whichever computer runs it, set translateInto in its setup (meetings_create, meetings_update) or its group\'s: "auto" for the app\'s interface language.',
    input: {
      autoPrepare: z.boolean().optional().describe('Prepare planned meetings with material by themselves; turning it on spends credits on those preparations and needs the paid permission'),
      searchForOtherComputers: z.boolean().optional().describe('Allow other computers of this account to search this computer’s project folders and preparation while it is online. Defaults to true.'),
      overlay: appearanceChange.optional().describe('Appearance on this desktop: style (prepped, or the look of a sticky-note app: mac-stickies, windows-sticky-notes, xiaohuangtiao, zhorn-stickies, notezilla; colors and glass apply to the prepped style), layout (answer or list), glass, size, colors, opacity (0.20–1 in steps of 0.05), and color preset. Text must have at least 4.5:1 contrast.'),
      quickActions: quickActionsChange.optional().describe('Account-wide ordered overlay actions by meeting type. Supply 1–8 action IDs, or null to restore that type’s defaults.'),
      translateButton: z.boolean().optional().describe('Show the Translate quick action in meeting types whose action list includes it.'),
      codingComments: z.boolean().optional().describe('Include short section-by-section inline comments in coding answers to help talk through the approach while writing live. Defaults to true.'),
      endAfterSilenceMinutes: z.number().int().min(1).max(60).nullable().optional().describe('End a meeting after this many minutes without speech or use; null: never'),
      customWords: z.array(z.string().min(2).max(CUSTOM_WORD_CHARS)).max(CUSTOM_WORDS_MAX).optional().describe(`The words speech recognition spells right in every meeting, replacing the list: names, products, acronyms and terms of the person's field that it would mishear, at most ${CUSTOM_WORDS_MAX}. Read the list with settings_get and give it whole with the words added or taken out. A meeting's own names and terms (its participants, setup and material) need not be here: Prepped gives them by itself.`),
      answerWait: z.enum(ANSWER_WAITS).optional().describe('How long the other side\'s pause lasts before their turn counts as finished and is answered: quick (0.8 s), balanced (1.5 s, the default) or patient (2.5 s, for people who pause mid-question)'),
      pocketHints: z.object({
        frequency: z.enum(POCKET_FREQUENCIES).optional().describe('fewer, balanced (the default) or more hints'),
        language: z.union([z.literal('meeting'), z.enum(LANGUAGE_CODES)]).optional().describe('The hints\' language: meeting (the default) follows the meeting\'s answer language; auto the language of the conversation; or a code such as zh or en'),
        skip: z.string().max(POCKET_SKIP_CHARS).optional().describe('Topics never to show a hint on, one per line or separated by commas, replacing the list: read it with settings_get and give it whole'),
      }).strict().optional().describe('Pocket hints in every meeting that shows them (pocket meetings, and others with setup.pocketHints): how often they come, their language and the topics to skip. Only the fields given change.'),
      translation: z.boolean().optional().describe('Show the live translation beside the overlay (desktop app)'),
      translateInto: z.enum(TRANSLATION_LANGUAGES).optional().describe('The language the translation is written in, such as zh, en or ja'),
      translateMe: z.boolean().optional().describe('Translate the person\'s own speech too, not only the other side\'s'),
      recognition: z.enum(['online', 'local']).optional().describe('Speech recognition online, or on this computer'),
      hideFromScreenShare: z.boolean().optional().describe('Leave the dashboard out of screen sharing and screenshots (the overlay always is)'),
      meetingDetection: z.boolean().optional().describe('Offer to start a meeting when the microphone is in use'),
      otherSideInRoom: z.boolean().optional().describe('The other side is heard through a speaker or a phone in the room: the microphone hears them'),
    },
    async run(context, input) {
      const translation = { ...(input.translation !== undefined ? { on: input.translation } : {}), ...(input.translateInto ? { into: input.translateInto } : {}), ...(input.translateMe !== undefined ? { translateMe: input.translateMe } : {}) };
      const device = { ...(Object.keys(translation).length ? { translation } : {}), ...(input.recognition ? { recognition: input.recognition } : {}),
        ...(input.searchForOtherComputers !== undefined ? { searchForOtherComputers: input.searchForOtherComputers } : {}), ...(input.overlay ? { overlay: input.overlay } : {}),
        ...(input.hideFromScreenShare !== undefined ? { hideFromScreenShare: input.hideFromScreenShare } : {}), ...(input.meetingDetection !== undefined ? { meetingDetection: input.meetingDetection } : {}),
        ...(input.otherSideInRoom !== undefined ? { otherSideInRoom: input.otherSideInRoom } : {}) };
      return settingsOut(await (await context.client()).request('PATCH', '/api/settings/switches', { json: {
        quickActions: input.quickActions, translateButton: input.translateButton, ...(input.codingComments !== undefined ? { codingComments: input.codingComments } : {}), ...(input.customWords ? { customWords: input.customWords } : {}),
        ...(input.autoPrepare !== undefined ? { autoPrepare: { on: input.autoPrepare } } : {}), ...(input.endAfterSilenceMinutes !== undefined ? { endAfterSilenceMinutes: input.endAfterSilenceMinutes } : {}),
        ...(input.answerWait ? { answerWait: input.answerWait } : {}), ...(input.pocketHints ? { pocketHints: input.pocketHints } : {}), ...(Object.keys(device).length ? { device } : {}),
      } }));
    },
  }),

  // Meetings
  operation({
    name: 'meetings_computers', title: 'Show or change the computers in a meeting', effect: 'write', positional: 'meeting',
    description: 'Get each signed-in computer’s online, open, listening and answering state. For a live meeting, update one role on one online desktop when the person asks. Open it before starting its listening or handing it the answering. Several computers can listen, and only one answers. Move the answering before closing that computer. Starting a computer\'s listening or answering spends credits and needs the paid permission. The returned list reflects the room’s confirmed state.',
    input: { meeting: uuid('meeting'), action: z.enum(['get', 'update']).default('get'), computer: z.string().min(1).max(80).optional().describe('Desktop ID from get'),
      open: z.boolean().optional(), listening: z.boolean().optional(), answering: z.boolean().optional().describe('True hands the answering to this open desktop') },
    async run(context, { meeting, action, computer, ...role }) {
      const route = `/api/sessions/${meeting}/computers`;
      if (action === 'get') {
        if (computer !== undefined || Object.keys(role).length) throw new PreppedError('Use action update to change a computer.', 400, 'INVALID_INPUT');
        return (await context.client()).request('GET', route);
      }
      if (!computer || Object.keys(role).length !== 1 || role.answering === false) throw new PreppedError('Choose a computer and one change: open, listening, or answering true.', 400, 'INVALID_INPUT');
      return (await context.client()).request('POST', route, { json: { computer, ...role } });
    },
  }),
  operation({
    name: 'meetings_list', title: 'List meetings', effect: 'read',
    description: 'The account\'s meetings with their type, status (planned, live, completed), time, resumed/lastActivityAt, group, purpose and participants: newest change first, or by time with sort start (soonest first from a given from, latest first otherwise). from and to match any meeting whose scheduled time, start, resume, or end overlaps the time span (so resumed multi-day meetings always appear for today\'s date); participant keeps those with a person. To read a meeting directly in one call, use meetings_read. To find meetings by what was said or written in them, use meetings_search.',
    input: { status: z.enum(['planned', 'live', 'completed']).optional(), group: uuid('group').optional(), search: z.string().max(200).optional().describe('Words in the title, purpose or participants'),
      participant: z.string().min(1).max(120).optional().describe('Only meetings with this person: a name, or part of one, as in their participants'),
      from: spanBound.optional().describe('Only meetings active or scheduled at or after this time: a date (2026-11-02), a local time (2026-11-02T09:00) in timeZone, an ISO time, or "now" for those still to come'),
      to: spanBound.optional().describe('Only meetings before this time, written as from is'),
      timeZone: timeZone.optional(),
      sort: z.enum(['updated', 'start']).optional().describe('updated (default): newest change first. start: by the meeting\'s time, soonest first when from is given, latest first otherwise; meetings without a time last'),
      limit: z.number().int().min(1).max(200).optional().describe('At most this many (default 50)') },
    async run(context, input) {
      const { sessions } = await (await context.client()).request('GET', '/api/sessions');
      const words = input.search?.toLowerCase();
      const person = input.participant?.toLowerCase();
      const from = timeBound(context, input.from, input.timeZone), to = timeBound(context, input.to, input.timeZone);
      // A meeting's sort time: latest activity when looking newest-first, or start/scheduled when looking ahead from `from`.
      const timeOf = (session: any) => {
        const range = meetingActivityRange(session);
        return from !== undefined ? (range.earliest ?? range.latest) : (range.latest ?? range.earliest);
      };
      const found = (sessions as any[]).filter(session => (!input.status || session.status === input.status) && (!input.group || session.groupId === input.group)
        && (!words || `${session.title} ${session.purpose} ${(session.participants as string[]).join(' ')}`.toLowerCase().includes(words))
        && (!person || (session.participants as string[]).some(name => name.toLowerCase().includes(person)))
        && meetingOverlapsSpan(session, from, to));
      if (input.sort === 'start') found.sort((a, b) => { const x = timeOf(a), y = timeOf(b); return x === null ? (y === null ? 0 : 1) : y === null ? -1 : from !== undefined ? x - y : y - x; });
      return { meetings: found.slice(0, input.limit ?? 50).map(meetingBrief), total: found.length };
    },
  }),
  operation({
    name: 'meetings_search', title: 'Search what was said and written in meetings', effect: 'read',
    description: 'Finds words across every meeting\'s record: its title, purpose and participants, what was said (each line with who said it and how far into the meeting), its notes, and the questions and answers Prepped wrote in it. Each meeting found has up to three excerpts with the words in **bold**. A whole question works as well as key words: meetings holding the rarer of its words, and more of them, come first; "quotes" keep a phrase together; words are matched inside longer ones, and a word spelled one letter off still finds it. Time words in the query, in any language ("pricing last week", "上周 定价", "budget Nov 17"), keep the meetings held then, read in timeZone (span in the result says how); a query of time words alone lists those meetings. from, to and participant narrow it the same way, to a time span or to meetings with a person. To answer a question across meetings ("what did we decide about pricing?"), search with its key words, read the meetings that matter with meetings_record, and answer with each fact\'s source: the meeting\'s title and date, and the minute it was said.',
    input: { query: z.string().min(1).max(200).describe('The words to find, such as pricing decision or "launch date"'), group: uuid('group').optional().describe('Only meetings of this session group'),
      type: type.optional().describe('Only meetings of this type'), limit: z.number().int().min(1).max(100).optional().describe('At most this many meetings (default 20)'),
      from: spanBound.optional().describe('Only meetings held at or after this time, such as last Monday\'s date for "last week": a date (2026-11-02), a local time in timeZone, an ISO time, or "now"'),
      to: spanBound.optional().describe('Only meetings held before this time, written as from is'), timeZone: timeZone.optional(),
      participant: z.string().min(1).max(120).optional().describe('Only meetings with this person: a participant, or a speaker named in the transcript (a name or part of one)') },
    async run(context, input) {
      const from = timeBound(context, input.from, input.timeZone), to = timeBound(context, input.to, input.timeZone);
      // Time words in the query are read in the person's zone; online, where it is not known, only when timeZone is given.
      const zone = input.timeZone ?? context.timeZone;
      const found = await (await context.client()).request('GET', '/api/sessions/search', { query: { q: input.query, ...(input.limit ? { limit: String(input.limit) } : {}), ...(input.group ? { group: input.group } : {}), ...(input.type ? { type: input.type } : {}),
        ...(from !== undefined ? { from: new Date(from).toISOString() } : {}), ...(to !== undefined ? { to: new Date(to).toISOString() } : {}), ...(input.participant ? { participant: input.participant } : {}),
        ...(zone ? { timeZone: zoneOf(context, zone) } : {}) } });
      const bold = (text: string, marks: [number, number][]) => marks.reduceRight((out, [start, end]) => `${out.slice(0, start)}**${out.slice(start, end)}**${out.slice(end)}`, text);
      const minute = (seconds: number | null | undefined) => seconds == null ? null : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      return { total: found.total, ...(found.span ? { span: { from: found.span.from, to: found.span.to, readFrom: found.span.words, searchedWords: found.words } } : {}), meetings: (found.results as any[]).map(hit => ({
        id: hit.meeting.id, title: hit.meeting.title, type: hit.meeting.mode, status: hit.meeting.status, start: hit.meeting.startedAt ?? hit.meeting.scheduledAt, group: hit.meeting.groupId, participants: hit.meeting.participants,
        matchedPieces: hit.pieces,
        excerpts: (hit.matches as any[]).map(match => ({ where: match.field, text: bold(match.text, match.marks),
          ...(match.field === 'transcript' ? { speaker: match.mine ? 'me' : match.speaker ?? 'other side', intoMeeting: minute(match.offsetSeconds), at: match.at } : {}),
          ...(match.messageId ? { at: match.at } : {}) })),
      })) };
    },
  }),
  operation({
    name: 'meetings_get', title: 'Show a meeting', effect: 'read', positional: 'meeting',
    description: 'A meeting in full, with everything meetings_create and meetings_update set under the names they take (type, start, group, setup, purpose, participants, instructions, model, language, answers, keepRecord, limitCredits, speed, reasoning, agentAccess, and readScreen: this computer\'s choice, null where Prepped keeps none) and the credits it used, its recording runs (segments when resumed across days), its documents (material_get reads one), its projects with their indexing state, its calendar event, its preparation and its rehearsals.',
    input: { meeting: uuid('meeting') },
    async run(context, input) {
      const client = await context.client();
      const detail = await client.request('GET', `/api/sessions/${input.meeting}`);
      const { prep } = await client.request('GET', `/api/sessions/${input.meeting}/prep`);
      const projects = projectListOut(await client.request('GET', `/api/sessions/${input.meeting}/projects`));
      // Its rehearsals (server/rehearsals.ts): each held in the app beforehand, apart from the meeting.
      const rehearsals = detail.session.rehearsalOf ? [] : (await client.request('GET', `/api/sessions/${input.meeting}/rehearsals`)).rehearsals as any[];
      const analyzed = analyzeMeetingRuns(detail);
      return { meeting: { ...meetingOut(detail.session), readScreen: await readsScreenAtStart(client, input.meeting) },
        runs: analyzed.runs, runsCount: analyzed.runs.length,
        notesState: detail.notes, hasNotes: notesOf(detail) !== null,
        ...(detail.agentAccessApplied ? { agentAccessApplied: detail.agentAccessApplied } : {}),
        documents: detail.documents.map(documentOut), projects: projects.projects, groupProjects: projects.groupProjects, projectsElsewhere: projects.elsewhere ?? null,
        calendarEvent: detail.calendarEvent, preparation: prepOut(prep), transcriptPieces: detail.transcripts.length, messages: detail.messages.length,
        rehearsals: rehearsals.map(item => ({ id: item.id, status: item.status, startedAt: item.startedAt, endedAt: item.endedAt, durationSeconds: item.durationSeconds, creditsUsed: creditsForCost(item.costMicro) })) };
    },
  }),
  operation({
    name: 'meetings_read', title: 'Find and read a meeting in one call', effect: 'read',
    description: 'All-in-one read-only lookup for meetings: finds the right meeting by ID, by latest activity (e.g. "today\'s meeting", including resumed multi-day meetings), by date range (from/to), by participant/group, or by keyword query, and returns its metadata, recording runs (segments), notes, and sliced transcript/messages in a SINGLE tool call. For resumed multi-run meetings, defaults to run "latest" so you immediately get today\'s segment without overflowing context; pass run "all" or a 1-based run number to read earlier runs.',
    input: {
      meeting: uuid('meeting').optional().describe('Specific meeting id, if already known'),
      query: z.string().min(1).max(200).optional().describe('Search words or natural question to locate the meeting (e.g. title, topic, or "today")'),
      from: spanBound.optional().describe('Find meetings active/scheduled at or after this time (e.g. "2026-12-02")'),
      to: spanBound.optional().describe('Find meetings active/scheduled before this time'),
      status: z.enum(['planned', 'live', 'completed']).optional().describe('Filter by status (e.g. completed or live)'),
      participant: z.string().min(1).max(120).optional().describe('Filter by participant or speaker name'),
      group: uuid('group').optional().describe('Filter by session group id'),
      latest: z.boolean().optional().describe('When no meeting id is given, pick the most recently active matching meeting (default true)'),
      run: z.union([z.literal('latest'), z.literal('all'), z.number().int().min(1)]).optional().describe('Which recording segment to return: "latest" (default for multi-run resumed meetings), "all", or 1-based run index'),
      include: z.array(z.enum(['transcript', 'messages', 'notes', 'pocketHints', 'documents'])).optional().describe('Sections to include (default: ["notes", "transcript", "messages"])'),
      limit: z.number().int().min(1).max(2000).optional().describe('Maximum transcript turns to return (default 400)'),
      offset: z.number().int().min(0).optional().describe('Transcript turn offset for pagination'),
      timeZone: timeZone.optional(),
    },
    async run(context, input) {
      const client = await context.client();
      const fromMs = timeBound(context, input.from, input.timeZone);
      const toMs = timeBound(context, input.to, input.timeZone);
      let meetingId = input.meeting ?? null;
      let otherMatches: any[] = [];

      if (!meetingId) {
        if (input.query) {
          const zone = input.timeZone ?? context.timeZone;
          const found = await client.request('GET', '/api/sessions/search', { query: {
            q: input.query, limit: '10',
            ...(input.group ? { group: input.group } : {}),
            ...(fromMs !== undefined ? { from: new Date(fromMs).toISOString() } : {}),
            ...(toMs !== undefined ? { to: new Date(toMs).toISOString() } : {}),
            ...(input.participant ? { participant: input.participant } : {}),
            ...(zone ? { timeZone: zoneOf(context, zone) } : {}),
          } });
          const hits = (found.results as any[]).filter(hit => !input.status || hit.meeting.status === input.status);
          if (hits.length) {
            meetingId = hits[0]!.meeting.id;
            otherMatches = hits.slice(1, 6).map(hit => ({ id: hit.meeting.id, title: hit.meeting.title, status: hit.meeting.status, startedAt: hit.meeting.startedAt, endedAt: hit.meeting.endedAt }));
          }
        }
        if (!meetingId) {
          const { sessions } = await client.request('GET', '/api/sessions');
          const person = input.participant?.toLowerCase();
          const words = input.query?.toLowerCase();
          const matched = (sessions as any[]).filter(session =>
            (!input.status || session.status === input.status)
            && (!input.group || session.groupId === input.group)
            && (!person || (session.participants as string[]).some(name => name.toLowerCase().includes(person)))
            && (!words || `${session.title} ${session.purpose} ${(session.participants as string[]).join(' ')}`.toLowerCase().includes(words))
            && meetingOverlapsSpan(session, fromMs, toMs));
          // Prefer completed/live meetings with recent activity when asking for today's / latest discussion.
          matched.sort((a, b) => {
            const aActive = a.status === 'live' || a.status === 'completed' ? 1 : 0;
            const bActive = b.status === 'live' || b.status === 'completed' ? 1 : 0;
            if (input.status === undefined && aActive !== bActive) return bActive - aActive;
            const aTime = Date.parse(meetingActivityRange(a).lastActivityAt ?? a.updatedAt ?? '') || 0;
            const bTime = Date.parse(meetingActivityRange(b).lastActivityAt ?? b.updatedAt ?? '') || 0;
            return bTime - aTime;
          });
          if (!matched.length) return { found: false, meetings: [], message: 'No matching accessible meeting found for those filters.' };
          meetingId = matched[0]!.id;
          otherMatches = matched.slice(1, 6).map(meetingBrief);
        }
      }

      const detail = await client.request('GET', `/api/sessions/${meetingId}`);
      const session = detail.session;
      const analyzed = analyzeMeetingRuns(detail);
      const effectiveRun = input.run ?? (analyzed.runs.length > 1 && fromMs === undefined && toMs === undefined ? 'latest' : 'all');
      const sliced = sliceMeetingTurns(analyzed, { run: effectiveRun, fromMs: input.run ? undefined : fromMs, toMs: input.run ? undefined : toMs, limit: input.limit ?? 400, offset: input.offset });
      const want = new Set(input.include ?? ['notes', 'transcript', 'messages']);
      const allMessages = (detail.messages as any[]).map(message => ({ role: message.role === 'user' ? 'question' : 'answer', kind: message.kind, text: message.content, status: message.status, model: message.model ?? null, at: message.createdAt }));
      const scopedMessages = sliced.windowStartMs !== null || sliced.windowEndMs !== null
        ? allMessages.filter(m => {
          const t = Date.parse(m.at ?? '');
          if (!Number.isFinite(t)) return true;
          if (sliced.windowStartMs !== null && t < sliced.windowStartMs) return false;
          if (sliced.windowEndMs !== null && t > sliced.windowEndMs) return false;
          return true;
        })
        : allMessages;
      const allHints = ((detail.pocketHints ?? []) as any[]).map(hint => ({ topic: hint.topic, headline: hint.headline, facts: hint.facts, say: hint.line, sources: hint.sources, heard: hint.quote, at: hint.createdAt }));

      return {
        found: true,
        meeting: { id: session.id, title: session.title, type: session.mode, status: session.status, start: session.scheduledAt, startedAt: session.startedAt, resumedAt: session.resumedAt ?? null, endedAt: session.endedAt, participants: session.participants, purpose: session.purpose, group: session.groupId, agentAccess: session.agentAccess ?? 'full' },
        ...(detail.agentAccessApplied ? { agentAccessApplied: detail.agentAccessApplied } : {}),
        runs: analyzed.runs,
        runsCount: analyzed.runs.length,
        selectedRun: sliced.selectedRun,
        totalMatchedTurns: sliced.totalMatchedTurns,
        truncated: sliced.truncated,
        notesState: detail.notes,
        ...(want.has('notes') ? { notes: notesOf(detail) } : {}),
        ...(want.has('transcript') ? { transcript: sliced.turns } : {}),
        ...(want.has('messages') ? { messages: scopedMessages } : {}),
        ...(want.has('pocketHints') ? { pocketHints: allHints } : {}),
        ...(want.has('documents') ? { documents: (detail.documents ?? []).map(documentOut) } : {}),
        ...(otherMatches.length ? { otherMatches } : {}),
      };
    },
  }),
  operation({
    name: 'meetings_record', title: 'Read a meeting\'s record', effect: 'read', positional: 'meeting',
    description: 'What was said and answered in a meeting: the transcript by speaker turn (each with wall-clock `at` and 1-based recording `run`), detected recording `runs` (for resumed multi-day meetings), every question, answer and note Prepped wrote, and the pocket hints it showed (each card\'s topic, key point, facts, sentence to say, sources and the words that brought it up). Supports slicing by `run` ("latest", "all", or 1-based number), `from`/`to`, `include`, and `limit`/`offset` so resumed meetings stay concise. As a document to read or send: format markdown (title, time, participants, the notes, the transcript with a time and a speaker on each turn, then the questions and answers and the pocket hints), text (the transcript as the meeting page\'s Export › Plain text gives it, for pasting into another AI tool or a chat) or docx (its Word document, saved to output). Times are shown in timeZone.',
    input: { meeting: uuid('meeting'), format: z.enum(['json', 'markdown', 'text', 'docx']).optional().describe('json (default), markdown, text or docx'),
      run: z.union([z.literal('latest'), z.literal('all'), z.number().int().min(1)]).optional().describe('Which recording segment to include: "latest", "all" (default), or 1-based run number'),
      from: spanBound.optional().describe('Only turns/messages at or after this time'),
      to: spanBound.optional().describe('Only turns/messages before this time'),
      include: z.array(z.enum(['transcript', 'messages', 'notes', 'pocketHints'])).optional().describe('JSON sections to include (default: all)'),
      limit: z.number().int().min(1).max(2000).optional().describe('Maximum transcript turns to return'),
      offset: z.number().int().min(0).optional().describe('Transcript turn offset for pagination'),
      timeZone: timeZone.optional(), output: z.string().optional().describe('docx: the file or folder to save it in (default: the current folder)') },
    async run(context, input) {
      const client = await context.client();
      const detail = await client.request('GET', `/api/sessions/${input.meeting}`);
      if (input.format && input.format !== 'json') return meetingDocument(context, detail, input.format, input.timeZone, input.output);
      const session = detail.session;
      const analyzed = analyzeMeetingRuns(detail);
      const fromMs = timeBound(context, input.from, input.timeZone);
      const toMs = timeBound(context, input.to, input.timeZone);
      const sliced = sliceMeetingTurns(analyzed, { run: input.run ?? 'all', fromMs, toMs, limit: input.limit, offset: input.offset });
      const want = new Set(input.include ?? ['transcript', 'messages', 'notes', 'pocketHints']);
      const allMessages = (detail.messages as any[]).map(message => ({ role: message.role === 'user' ? 'question' : 'answer', kind: message.kind, text: message.content, status: message.status, model: message.model ?? null, at: message.createdAt }));
      const messages = sliced.windowStartMs !== null || sliced.windowEndMs !== null
        ? allMessages.filter(m => {
          const t = Date.parse(m.at ?? '');
          if (!Number.isFinite(t)) return true;
          if (sliced.windowStartMs !== null && t < sliced.windowStartMs) return false;
          if (sliced.windowEndMs !== null && t > sliced.windowEndMs) return false;
          return true;
        })
        : allMessages;
      return {
        meeting: { id: session.id, title: session.title, type: session.mode, status: session.status, startedAt: session.startedAt, resumedAt: session.resumedAt ?? null, endedAt: session.endedAt, participants: session.participants, agentAccess: session.agentAccess ?? 'full' },
        ...(detail.agentAccessApplied ? { agentAccessApplied: detail.agentAccessApplied } : {}),
        runs: analyzed.runs,
        runsCount: analyzed.runs.length,
        selectedRun: sliced.selectedRun,
        totalMatchedTurns: sliced.totalMatchedTurns,
        truncated: sliced.truncated,
        ...(want.has('transcript') ? {
          transcript: sliced.turns,
          // Pieces saved outside a turn (typed by hand, or before turns existed).
          otherTranscript: (detail.transcripts as any[]).filter(piece => !piece.turnId).map(piece => ({ source: piece.source, at: piece.createdAt, text: piece.text })),
        } : {}),
        ...(want.has('messages') ? { messages } : {}),
        ...(want.has('notes') ? { notes: notesOf(detail), notesState: detail.notes } : {}),
        // A service before pocket hints (0.38.9) sends none.
        ...(want.has('pocketHints') ? { pocketHints: ((detail.pocketHints ?? []) as any[]).map(hint => ({ topic: hint.topic, headline: hint.headline, facts: hint.facts, say: hint.line, sources: hint.sources, heard: hint.quote, at: hint.createdAt })) } : {}),
      };
    },
  }),
  operation({
    name: 'meetings_notes', title: 'Read or write a meeting\'s notes', effect: 'write', positional: 'meeting',
    description: 'A meeting\'s notes: what was decided, the action items and the main points, in the sections of its type\'s notes template (as the meeting page\'s Notes tab shows them). write true has Prepped write them when the meeting has none yet, as the Notes tab\'s Create meeting notes does: free for an ended meeting, from its transcript; a live meeting\'s notes spend credits and need the paid permission. Writing takes a minute or so: the result says writing, and meetings_notes without write gives them once done. markdown gives notes you wrote yourself, and they become the meeting\'s notes in place of the ones it has: to have them rewritten as the person asks ("shorter", "for the client", "only the decisions"), read the meeting with meetings_record, write them, and give them here.',
    input: { meeting: uuid('meeting'), write: z.boolean().optional().describe('Write the notes when the meeting has none (default false: only read them)'),
      markdown: z.string().min(1).max(TEXT_LIMITS.question * 10).optional().describe('Notes you wrote, in Markdown, to keep as the meeting\'s notes') },
    async run(context, input) {
      const client = await context.client();
      const read = async () => {
        const detail = await client.request('GET', `/api/sessions/${input.meeting}`);
        return { meeting: { id: detail.session.id, title: detail.session.title, status: detail.session.status }, notesState: detail.notes as string, notes: notesOf(detail) };
      };
      if (input.write && input.markdown) throw new PreppedError('Give markdown or write, not both.');
      if (input.markdown) { await client.request('POST', `/api/sessions/${input.meeting}/notes`, { json: { markdown: input.markdown } }); return read(); }
      const now = await read();
      if (!input.write || now.notesState !== 'ready') return now;
      await client.request('POST', `/api/sessions/${input.meeting}/notes`, { json: {} });
      return { ...await read(), notesState: 'writing' };
    },
  }),
  operation({
    name: 'meetings_review', title: 'Read or write the debrief of a meeting I led', effect: 'write', positional: 'meeting',
    description: 'The debrief of a meeting the person led and asked the questions in (an interview with setup.myRole interviewer, user research they ran, a media interview or podcast where they asked, or a meeting they hosted with an agenda), as the meeting page\'s Interviewer debrief shows it: a summary, how deeply each topic of their question list or agenda was covered with a quote, the moments worth a follow-up they missed with a question to ask, leading questions with neutral rewrites, what they did well, and tips for the next one. write true writes it from the transcript (a few minutes of conversation at least), free within the meeting\'s free allowance; writing again replaces it. Without write it gives the one written, or review null. A meeting where the person answered (an interview they took) has no debrief: use meetings_notes.',
    input: { meeting: uuid('meeting'), write: z.boolean().optional().describe('Write the debrief now (default false: only read it)'),
      language: z.enum(['en', 'zh-CN', 'ja', 'ko', 'es', 'fr']).optional().describe('Language to write it in (default the person\'s interface language)') },
    async run(context, input) {
      const client = await context.client();
      const route = `/api/sessions/${input.meeting}/inquiry/review`;
      return input.write ? client.request('POST', route, { json: input.language ? { locale: input.language } : {} }) : client.request('GET', route);
    },
  }),
  operation({
    name: 'meetings_recordings', title: 'List or save a meeting\'s recordings', effect: 'read', positional: 'meeting',
    description: 'The recordings of a meeting held in the desktop app with Settings › Meeting records on: one WAV file (16 kHz mono) for each source (microphone: the person; system: the other side of the call) of each time it listened. save copies one to this computer (its name, or "all"), into output (a folder, the current one by default).',
    input: { meeting: uuid('meeting'), save: z.string().min(1).max(80).optional().describe('A recording\'s name from the list, or "all"'), output: z.string().optional().describe('The folder to save into (default: the current folder)') },
    async run(context, input) {
      const client = await context.client();
      const { recordings } = await client.request('GET', `/api/sessions/${input.meeting}/recordings`) as { recordings: { name: string; source: string; startedAt: string; seconds: number }[] };
      const listed = recordings.map(item => ({ name: item.name, source: item.source, who: item.source === 'microphone' ? 'the person (microphone)' : 'the other side (system audio)', startedAt: item.startedAt, seconds: item.seconds }));
      if (!input.save) return { recordings: listed, ...(listed.length ? {} : { note: 'This meeting has no recordings here: they are kept by the desktop app that held it, when its Settings › Meeting records is on.' }) };
      const chosen = input.save === 'all' ? recordings : recordings.filter(item => item.name === input.save);
      if (!chosen.length) throw new PreppedError(`No recording named ${input.save}. The recordings are: ${recordings.map(item => item.name).join(', ') || 'none'}.`, 404, 'NOT_FOUND');
      const saved = [];
      for (const item of chosen) {
        const file = await client.download(`/api/sessions/${input.meeting}/recordings/${item.name}`);
        saved.push(await filesOf(context).save(item.name, file.data, 'audio/wav', input.output));
      }
      return { recordings: listed, saved };
    },
  }),
  operation({
    name: 'meetings_import', title: 'Bring in meetings held elsewhere', effect: 'write',
    description: `Brings meetings held outside Prepped into it as ended meetings, each with its transcript and notes: from another notes app (Otter, Fireflies, Granola, Fathom), a Zoom or Teams transcript, or captions. Each meeting's transcript is a file (${IMPORT_TYPES.join(', ')}), its text as the app exports it ("[00:01:02] Dana: words", "Dana (00:01:02): words", "Dana: words", or a "Dana  0:05" line with the words under it), or lines. The person's own lines are those marked me or spoken by their name. The other app's notes go in notes; or writeNotes has Prepped write them from the transcript (free). Afterwards the meeting is searched (meetings_search), read (meetings_record) and, in a session group, part of the group's shared memory like a meeting held in Prepped. The same meeting (title and start) is brought in once. Up to ${IMPORT_BATCH} meetings a call.`,
    input: { meetings: z.array(z.object({
      title: z.string().min(1).max(120),
      start: start.describe('When it started: local time as 2026-11-06T14:00 in timeZone, or an ISO time with its offset'),
      end: z.string().optional().describe('When it ended, written as start is (from the transcript\'s last line when left out)'),
      timeZone: timeZone.optional(),
      type: type.optional().describe('Its meeting type (default meeting)'),
      participants: participants.optional(), purpose: purpose.optional(), group: uuid('group').optional().describe('Put it in this session group'),
      language: language.optional().describe('The language Prepped answers and writes in for it; auto by default'),
      file: z.string().min(1).optional().describe(`The transcript file: ${IMPORT_TYPES.join(', ')}`),
      transcript: z.string().min(1).max(3_000_000).optional().describe('The transcript as text, in one of the shapes above'),
      lines: z.array(z.object({ speaker: z.string().max(120).optional(), me: z.boolean().optional().describe('The person\'s own line'), startSeconds: z.number().min(0).max(86_400).optional().describe('Seconds from the start of the meeting'), text: z.string().min(1).max(6000) }).strict()).max(20_000).optional().describe('The transcript as lines'),
      notes: z.string().min(1).max(40_000).optional().describe('The other app\'s notes or summary (Markdown)'),
      writeNotes: z.boolean().optional().describe('Have Prepped write the notes from the transcript (free), instead of giving them'),
    }).strict()).min(1).max(IMPORT_BATCH) },
    async run(context, input) {
      const client = await context.client();
      const results = [];
      for (const [index, meeting] of input.meetings.entries()) {
        try {
          if ([meeting.file, meeting.transcript, meeting.lines].filter(item => item !== undefined).length > 1) throw new PreppedError('Give one of file, transcript and lines.');
          let transcript = meeting.transcript, format: string | undefined;
          if (meeting.file) {
            const read = await filesOf(context).read(meeting.file, IMPORT_BYTES, where => `${where}: a transcript file can be up to ${IMPORT_BYTES / 1024 / 1024} MiB.`);
            const extension = path.extname(read.name).toLowerCase();
            if (!IMPORT_TYPES.includes(extension)) throw new PreppedError(`${read.shown}: a transcript file is ${IMPORT_TYPES.join(', ')}.`);
            transcript = read.data.toString('utf8');
            format = extension === '.vtt' ? 'vtt' : extension === '.srt' ? 'srt' : 'text';
          }
          const zone = zoneOf(context, meeting.timeZone);
          const { session, alreadyImported, lines, notes, notesError } = await client.request('POST', '/api/sessions/import', { json: {
            title: meeting.title, startedAt: instant(meeting.start, zone), ...(meeting.end ? { endedAt: instant(meeting.end, zone) } : {}),
            ...(meeting.type ? { type: meeting.type } : {}), ...(meeting.participants ? { participants: meeting.participants } : {}), ...(meeting.purpose ? { purpose: meeting.purpose } : {}),
            ...(meeting.group ? { groupId: meeting.group } : {}), ...(meeting.language ? { language: meeting.language } : {}),
            ...(transcript !== undefined ? { transcript, ...(format ? { format } : {}) } : {}),
            ...(meeting.lines ? { lines: meeting.lines.map(({ startSeconds, ...line }) => ({ ...line, ...(startSeconds !== undefined ? { startMs: Math.round(startSeconds * 1000) } : {}) })) } : {}),
            ...(meeting.notes ? { notes: meeting.notes } : {}), ...(meeting.writeNotes ? { writeNotes: true } : {}),
          } });
          results.push({ index, id: session.id, title: session.title, start: session.startedAt, alreadyImported, lines, notes, ...(notesError ? { notesError } : {}) });
        } catch (error) {
          results.push({ index, title: meeting.title, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return { meetings: results, imported: results.filter(item => 'id' in item && !item.alreadyImported).length };
    },
  }),
  operation({
    name: 'meetings_transcribe', title: 'Bring in a recorded meeting', effect: 'write',
    description: `Brings a recording on this computer (a call recorded elsewhere, a voice memo, a video: ${RECORDING_TYPES.join(', ')}, up to four hours) into Prepped as an ended meeting: the Prepped desktop app here transcribes it on this computer for free and tells the people in it apart by voice; the person names them on the meeting's page. It takes about a tenth to a third of the recording's length. The result says where it is (state reading, transcribing with seconds of total, done with the meeting, failed with the error, cancelled); give job to read it again, and cancel true to stop it. Without start, the meeting started the recording's length before the file was last saved. A transcript file goes in with meetings_import instead.`,
    input: { file: z.string().min(1).optional().describe(`The recording: ${RECORDING_TYPES.join(', ')}`), job: uuid('recording import').optional().describe('A recording import already started, to read or cancel'),
      cancel: z.boolean().optional().describe('Stop the recording import given in job'), title: z.string().min(1).max(120).optional().describe('The meeting\'s title (the file\'s name by default)'),
      start: start.optional().describe('When it started: local time as 2026-11-06T14:00 in timeZone, or an ISO time with its offset'), timeZone: timeZone.optional(),
      type: type.optional().describe('Its meeting type (default meeting)'), participants: participants.optional(), purpose: purpose.optional(), group: uuid('group').optional().describe('Put it in this session group'),
      language: language.optional().describe('The language spoken in it, which chooses the recognizer (auto: this computer\'s choice)'),
      writeNotes: z.boolean().optional().describe('Have Prepped write its notes once transcribed (free)'),
      wait: z.number().int().min(0).max(600).optional().describe('Seconds to wait for it to finish before answering (default 45)') },
    async run(context, input) {
      const client = await context.client();
      if (Boolean(input.file) === Boolean(input.job)) throw new PreppedError('Give file to bring a recording in, or job to read or cancel one.');
      if (input.cancel && !input.job) throw new PreppedError('cancel needs the job to stop.');
      let job;
      if (input.job) job = (await client.request(input.cancel ? 'DELETE' : 'GET', `/api/recording-imports/${input.job}`)).job;
      else {
        const file = path.resolve(context.cwd, input.file!);
        if (!RECORDING_TYPES.includes(path.extname(file).toLowerCase())) throw new PreppedError(`${file}: a recording is ${RECORDING_TYPES.join(', ')}.`);
        job = (await client.request('POST', '/api/recording-imports', { json: { file, ...(input.title ? { title: input.title } : {}),
          ...(input.start ? { startedAt: instant(input.start, zoneOf(context, input.timeZone)) } : {}), ...(input.type ? { type: input.type } : {}),
          ...(input.participants ? { participants: input.participants } : {}), ...(input.purpose ? { purpose: input.purpose } : {}), ...(input.group ? { groupId: input.group } : {}),
          ...(input.language ? { language: input.language } : {}), ...(input.writeNotes ? { writeNotes: true } : {}) } })).job;
      }
      // It is read every two seconds until it ends or the wait is over.
      const until = Date.now() + (input.wait ?? 45) * 1000;
      while (['reading', 'transcribing'].includes(job.state) && !input.cancel && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        job = (await client.request('GET', `/api/recording-imports/${job.id}`)).job;
      }
      return { job: { id: job.id, state: job.state, file: job.file, seconds: job.seconds, total: job.total, voices: job.voices, error: job.error,
        meeting: job.meeting ? { id: job.meeting.id, title: job.meeting.title, start: job.meeting.startedAt } : null } };
    },
  }),
  operation({
    name: 'meetings_create', title: 'Create a meeting', effect: 'write',
    description: 'Creates a planned meeting with its type, time, purpose, participants, setup fields, instructions, switches (when to answer, keeping its record, its spending limit, the provider\'s speed, how long the model thinks before answering, whether this computer reads the shared screen from its start) and material (up to 8 documents; a folder of more goes in with projects_add). In a group, it starts from the group\'s setup. A repeating group makes its meetings itself: its next one is groups_get nextMeeting (a meeting of it that was not held moves on to the next time), so change that one with meetings_update; a second meeting of the group on the same day is refused. Choose each option from the person\'s words and files, leave the others to their defaults, and afterwards tell the person each choice and why; a meeting in their calendar is made with calendar_setup instead.',
    input: { title: z.string().min(1).max(120), type: type.optional(), start: start.optional(), timeZone: timeZone.optional(), purpose: purpose.optional(),
      participants: participants.optional(), instructions: instructions.optional(), setup: setup.optional(), group: uuid('group').optional().describe('Put the meeting in this session group. A repeating group makes its meetings itself: prepare its next meeting (groups_get nextMeeting) with meetings_update rather than creating another.'),
      model: model.optional(), language: answerLanguage.optional(), ...meetingSwitches, ...prepControls, agentAccess: agentAccessField, readScreen: readScreen.optional(), ...materialInput },
    async run(context, input) {
      const material = await readMaterial(context, input);
      roomFor(0, material);
      const client = await context.client();
      // In a group of the same type, the given fields go over the group's setup, as the app's form starts from it.
      await checkPrepControls(client,input);
      const found = input.group ? await client.request('GET', `/api/groups/${input.group}`) as { group: { mode: SessionMode; setup: Record<string, unknown>; recurrence: { timeZone: string } | null; followsCalendar?: boolean }; sessions: (GroupMeeting & { title: string })[] } : undefined;
      const group = found?.group;
      const scheduledAt = input.start ? instant(input.start, zoneOf(context, input.timeZone)) : null;
      // A repeating group's meeting on that day is the one to prepare: its series made it, or will move the one not held.
      if (found && scheduledAt && (group!.recurrence || group!.followsCalendar)) {
        const zone = group!.recurrence?.timeZone ?? zoneOf(context, input.timeZone);
        const same = found.sessions.find(session => session.status === 'planned' && session.scheduledAt && dateIn(new Date(session.scheduledAt), zone) === dateIn(new Date(scheduledAt), zone));
        if (same) throw new PreppedError(`The group repeats and already has its meeting on ${dateIn(new Date(scheduledAt), zone)}: "${same.title}" (${same.id}). Change that meeting with meetings_update instead of creating another.`, 409, 'SERIES_MEETING_EXISTS');
      }
      const mode = input.type ?? group?.mode ?? 'general';
      const meetingSetup = input.setup && (group?.mode === mode ? mergedSetup(group, mode, input.setup) : await withNewestResume(client, { ...input.setup, mode }));
      const afterMaterial=input.preparationTiming==='now' && input.preparationBy!=='agent' && (material.parts.length+material.urls.length)>0;
      const { session } = await client.request('POST', '/api/sessions', { json: {
        title: input.title, mode, preparationBy:input.preparationBy, preparationTiming:afterMaterial?'manual':input.preparationTiming, ...(scheduledAt ? { scheduledAt } : {}), ...(input.purpose ? { purpose: input.purpose } : {}),
        ...(input.participants ? { participants: input.participants } : {}), ...(input.group ? { groupId: input.group } : {}), ...(input.model ? { model: input.model } : {}),
        ...(input.language ? { language: input.language } : {}), ...(meetingSetup ? { setup: meetingSetup } : {}),
      } });
      const later = { ...(input.instructions ? { instructions: input.instructions } : {}), ...switchesOf({...input,preparationBy:undefined,preparationTiming:undefined}) };
      const screen = input.readScreen === undefined ? {} : { readScreen: await setReadScreen(client, session.id, input.readScreen) };
      const documents = (await attach(client, `/api/sessions/${session.id}`, material)).map(documentOut);
      const change=afterMaterial?{...later,preparationTiming:'now'}:later;
      const meeting = Object.keys(change).length ? await changeMeeting(client, session.id, change) : session;
      return { meeting: { ...meetingOut(meeting), ...screen }, documents, ...await preparation(client, session.id,true) };
    },
  }),
  operation({
    name: 'meetings_update', title: 'Change a meeting', effect: 'write', positional: 'meeting',
    description: 'Changes a meeting\'s title, type, time, purpose, participants, instructions, setup fields (only those given; responseStyle fields go over the saved ones), group, model, language, switches (when to answer, keeping its record, its spending limit, the provider\'s speed, how long the model thinks before answering, agentAccess privacy level, whether this computer reads the shared screen from its start), and optionally attaches material (files, urls, text) in the same call. start null removes its time; group puts it in a group (a meeting made apart joins its series this way), null takes it out. Change what the person asks for and what their new words or files show, by the same rules as meetings_create, and tell them what changed.',
    input: { meeting: uuid('meeting'), title: z.string().min(1).max(120).optional(), type: type.optional(), start: start.nullable().optional(), timeZone: timeZone.optional(),
      purpose: purpose.optional(), participants: participants.optional(), instructions: instructions.optional(), setup: setup.optional(),
      group: uuid('group').nullable().optional(), model: model.optional(), language: answerLanguage.optional(), ...meetingSwitches, ...prepControls, agentAccess: agentAccessField, readScreen: readScreen.optional(), ...materialInput },
    async run(context, input) {
      const material = await readMaterial(context, input);
      const client = await context.client();
      const detail = await client.request('GET', `/api/sessions/${input.meeting}`);
      const session = detail.session;
      if (material.parts.length + material.urls.length > 0) roomFor((detail.documents ?? []).length, material);
      if(input.preparationBy||input.preparationTiming) await checkPrepControls(client,{preparationBy:input.preparationBy??session.preparationBy,preparationTiming:input.preparationTiming});
      const screen = input.readScreen === undefined ? {} : { readScreen: await setReadScreen(client, input.meeting, input.readScreen) };
      const mode = input.type ?? session.mode;
      const change = {
        ...(input.title !== undefined ? { title: input.title } : {}), ...(input.type ? { mode } : {}),
        ...(input.start !== undefined ? { scheduledAt: input.start === null ? null : instant(input.start, zoneOf(context, input.timeZone)) } : {}),
        ...(input.purpose !== undefined ? { purpose: input.purpose } : {}), ...(input.participants ? { participants: input.participants } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}), ...(input.group !== undefined ? { groupId: input.group } : {}),
        ...(input.model ? { model: input.model } : {}), ...(input.language ? { language: input.language } : {}),
        ...(input.setup ? { setup: mergedSetup(session, mode, input.setup) } : {}), ...switchesOf(input),
      };
      const deferNow=input.preparationTiming==='now' && (material.parts.length+material.urls.length)>0 && session.preparationTiming!=='now';
      if (deferNow) change.preparationTiming='manual';
      let changed = Object.keys(change).length ? await changeMeeting(client, input.meeting, change) : session;
      const documents = material.parts.length + material.urls.length > 0
        ? (await attach(client, `/api/sessions/${input.meeting}`, material)).map(documentOut)
        : undefined;
      if (deferNow) changed=await changeMeeting(client,input.meeting,{preparationTiming:'now'});
      return { meeting: { ...meetingOut(changed), ...screen }, ...(documents ? { documents } : {}), ...await preparation(client, input.meeting,true) };
    },
  }),
  operation({
    name: 'meetings_copy', title: 'Copy a meeting', effect: 'write', positional: 'meeting',
    description: 'A new planned meeting with everything of this one: setup, documents, project folders with their index, the talk, every preparation, and its record. A meeting runs on one computer at a time; its copy can run at the same time on another.',
    input: { meeting: uuid('meeting'), title: z.string().trim().min(1).max(160).optional().describe('The copy\'s name (default: the meeting\'s)') },
    async run(context, input) {
      const client = await context.client();
      const { session } = await client.request('POST', `/api/sessions/${input.meeting}/copy`, { json: input.title ? { title: input.title } : {} });
      return { meeting: meetingBrief(session), ...await preparation(client, session.id) };
    },
  }),
  operation({
    name: 'meetings_delete', title: 'Delete a meeting', effect: 'delete', positional: 'meeting',
    description: 'Moves a meeting, with its transcript, answers, preparation and material, to the Trash, where trash_restore puts it back for 30 days; then it is deleted for good. Confirm with the person first.',
    input: { meeting: uuid('meeting') },
    async run(context, input) { return (await context.client()).request('DELETE', `/api/sessions/${input.meeting}`); },
  }),
  operation({
    name: 'trash_list', title: 'Show the Trash', effect: 'read',
    description: 'What the person deleted in the last 30 days and can still put back: meetings, documents of meetings and groups, resumes, groups and questions of their own, newest first, each with its id (for trash_restore), what it is, its title, where it was (a document\'s meeting or group), when it was deleted and when it goes for good.',
    input: {},
    async run(context) { return (await context.client()).request('GET', '/api/trash'); },
  }),
  operation({
    name: 'trash_restore', title: 'Put back from the Trash', effect: 'write', positional: 'item',
    description: 'Puts something back from the Trash (its id from trash_list) as it was when deleted: a meeting with all of it, a document into its meeting or group, a resume, a group with its meetings back in it.',
    input: { item: uuid('Trash item') },
    async run(context, input) { return (await context.client()).request('POST', `/api/trash/${input.item}/restore`); },
  }),

  // Session groups and repeating meetings
  operation({
    name: 'groups_list', title: 'List session groups', effect: 'read',
    description: 'The account\'s session groups: meetings that share a setup and material, such as an interview process or a weekly team meeting, with each group\'s repeat rule (repeat, days, time, minutes, every, firstDate, timeZone) and whether its meetings keep a shared memory. An interview group is a job target and has its stage.',
    input: {},
    async run(context) {
      const client = await context.client();
      const [{ groups }, { targets }] = await Promise.all([client.request('GET', '/api/groups'), client.request('GET', '/api/job-targets')]);
      const stages = new Map((targets as any[]).map(target => [target.groupId, target.stage]));
      return { groups: (groups as any[]).map(group => ({ id: group.id, name: group.name, type: group.mode, meetings: group.sessionCount, ...repeatOut(group.recurrence), memory: group.memoryEnabled,
        followsCalendar: group.followsCalendar, ...(stages.has(group.id) ? { stage: stages.get(group.id) } : {}), updatedAt: group.updatedAt })) };
    },
  }),
  operation({
    name: 'groups_get', title: 'Show a session group', effect: 'read', positional: 'group',
    description: 'A group in full, with everything groups_create and groups_update set under the names they take: its name, type and setup, its repeat rule and the start times of its next meetings, its shared memory (on or off, and what it holds: decisions, action items, progress, facts and terms from earlier meetings), its documents (material_get reads one) and projects, its meetings, and its next meeting in full (nextMeeting: the earliest planned meeting whose time is not over, where purpose, participants and instructions carry on; prepare that meeting for the coming date rather than creating another). An interview group also has its job target: the stage, the posting, its rounds and the next one, the job\'s requirements with the evidence quoted from the person\'s resume, projects and answers (strong, weak or none, and what to prepare for a gap), the person\'s stories, and what earlier rounds showed.',
    input: { group: uuid('group'), from:z.iso.datetime({offset:true}).optional().describe('The first instant to include in the three upcoming occurrences. Use a future date to look beyond the next three meetings.') },
    async run(context, input) {
      const client = await context.client();
      const detail = await client.request('GET', `/api/groups/${input.group}`);
      const schedule = await client.request('GET', `/api/groups/${input.group}/schedule${input.from?'?from='+encodeURIComponent(input.from):''}`);
      const memory = await client.request('GET', `/api/groups/${input.group}/memory`);
      const { projects } = await client.request('GET', `/api/groups/${input.group}/projects`);
      const planned = nextOfGroup(detail.sessions as any[], detail.group.recurrence, context.now());
      const job = detail.group.mode === 'interview' ? jobOut(await client.request('GET', `/api/job-targets/${input.group}`)) : undefined;
      return { group: groupOut(detail.group), schedule, memoryEntries: memory.entries, documents: (detail.documents as any[]).map(documentOut), projects: (projects as any[]).map(project => projectOut(project)),
        meetings: (detail.sessions as any[]).map(meetingBrief), nextMeeting: planned ? meetingOut(planned) : null, ...(job ? { jobTarget: job } : {}) };
    },
  }),
  operation({
    name: 'groups_create', title: 'Create a session group or a repeating meeting', effect: 'write',
    description: 'Creates a session group: meetings that share a setup and material. With repeat (weekly on days, or monthly) it is a series such as a weekly lab or team meeting: Prepped makes its next meeting by itself, each one starting from the group\'s setup and the previous meeting\'s purpose, participants, instructions, language and switches. Those given here go to the first meeting and carry on to the next ones; how the answers read for every meeting (myRole, responseStyle, speechLanguage) goes in setup. files, urls and text become the group\'s material, which every meeting of the group reads (up to 8 documents; a folder of more goes in with projects_add). memory turns the series\' shared memory on or off. An interview group is a job target for one job: give company, role and jobDescription in setup, and stage, postingUrl and location; its interviews (meetings_create with group) are its rounds. Choose each option from the person\'s words and files, leave the others to their defaults, and afterwards tell the person each choice and why.',
    input: { name: z.string().min(1).max(120), type, setup: setup.optional(), agentAccess: agentAccessField, ...repeatInput, ...seriesMeeting, memory: groupMemory.optional(), ...jobInput, ...materialInput },
    async run(context, input) {
      const meetingChange = seriesMeetingChange(input);
      if (!input.repeat && Object.keys(meetingChange).length) throw new PreppedError(`${Object.keys(input).filter(key => key in seriesMeeting).join(', ')} belong to the meetings of a repeating group. Give repeat, or create the meeting with meetings_create and group.`);
      if (Object.keys(jobChange(input)).length && input.type !== 'interview') throw new PreppedError('stage, postingUrl and location belong to an interview group (a job target).');
      const rule = input.repeat ? repeatRule(input, context) : null;
      const material = await readMaterial(context, input);
      roomFor(0, material);
      const client = await context.client();
      const groupSetup = await withNewestResume(client, { ...input.setup, mode: input.type });
      const { group } = await client.request('POST', '/api/groups', { json: { name: input.name, mode: input.type, setup: groupSetup, ...(input.agentAccess ? { agentAccess: input.agentAccess } : {}) } });
      // After the group exists, a failure says so, so the agent can carry on with it.
      try {
        if (input.memory !== undefined) await client.request('PUT', `/api/groups/${group.id}/memory/enabled`, { json: { enabled: input.memory } });
        const schedule = rule ? await client.request('PUT', `/api/groups/${group.id}/recurrence`, { json: { recurrence: rule } }) : null;
        let firstMeeting = null;
        if (schedule?.made) {
          firstMeeting = Object.keys(meetingChange).length ? await changeMeeting(client, schedule.made, meetingChange)
            : (await client.request('GET', `/api/sessions/${schedule.made}`)).session;
        }
        const documents = await attach(client, `/api/groups/${group.id}`, material);
        const job = input.type === 'interview' ? jobOut(Object.keys(jobChange(input)).length ? await client.request('PATCH', `/api/job-targets/${group.id}`, { json: jobChange(input) }) : await client.request('GET', `/api/job-targets/${group.id}`)) : undefined;
        return { group: groupOut((await client.request('GET', `/api/groups/${group.id}`)).group), schedule: schedule && { recurrence: schedule.recurrence, next: schedule.next },
          firstMeeting: firstMeeting && meetingOut(firstMeeting), documents: documents.map(documentOut), ...(job ? { jobTarget: job } : {}), ...await preparation(client, firstMeeting?.id) };
      } catch (error) {
        if (error instanceof PreppedError) throw new PreppedError(`Group "${input.name}" was created (id ${group.id}), then this failed: ${error.message}`, error.status, error.code);
        throw error;
      }
    },
  }),
  operation({
    name: 'groups_update', title: 'Change a session group or its repeat rule', effect: 'write', positional: 'group',
    description: 'Changes a group\'s name, type or setup fields (only those given; responseStyle fields go over the saved ones), sets its repeat rule (repeat weekly or monthly with days and time) or ends it (repeat none), pauses or resumes a repeating group, and turns its shared memory on or off. purpose, participants, instructions, language and the meeting switches change the group\'s next planned meeting, and the meetings after it carry them on. stage, postingUrl and location change an interview group\'s job target.',
    input: { group: uuid('group'), name: z.string().min(1).max(120).optional(), type: type.optional(), setup: setup.optional(), agentAccess: z.enum(AGENT_ACCESS_LEVELS).optional().describe('Privacy boundary for all meetings in this group: full, summary_only, or hidden. Agents may tighten but never relax it.'), ...repeatInput,
      repeat: z.enum(['weekly', 'monthly', 'none']).optional().describe('weekly or monthly sets a new repeat rule (see groups_create); none stops making meetings'),
      paused: z.boolean().optional().describe('true pauses a repeating group (a break, a holiday): no new meetings are made and none is prepared automatically, and the repeat rule is kept; false resumes it and makes the next meeting. groups_get shows seriesPaused'),
      ...seriesMeeting, memory: groupMemory.optional(), ...jobInput },
    async run(context, input) {
      const client = await context.client();
      const { group, sessions } = await client.request('GET', `/api/groups/${input.group}`);
      const mode = input.type ?? group.mode;
      if (Object.keys(jobChange(input)).length && mode !== 'interview') throw new PreppedError('stage, postingUrl and location belong to an interview group (a job target).');
      if (input.name || input.type || input.setup || input.agentAccess) {
        await client.request('PATCH', `/api/groups/${input.group}`, { json: { ...(input.name ? { name: input.name } : {}), ...(input.type ? { mode } : {}), ...(input.setup ? { setup: mergedSetup(group, mode, input.setup) } : {}), ...(input.agentAccess ? { agentAccess: input.agentAccess } : {}) } });
      }
      if (input.memory !== undefined) await client.request('PUT', `/api/groups/${input.group}/memory/enabled`, { json: { enabled: input.memory } });
      const job = mode === 'interview' ? jobOut(Object.keys(jobChange(input)).length ? await client.request('PATCH', `/api/job-targets/${input.group}`, { json: jobChange(input) }) : await client.request('GET', `/api/job-targets/${input.group}`)) : undefined;
      const schedule = input.repeat ? await client.request('PUT', `/api/groups/${input.group}/recurrence`, { json: { recurrence: input.repeat === 'none' ? null : repeatRule({ ...input, repeat: input.repeat }, context) } }) : null;
      if (input.paused !== undefined) await client.request('PUT', `/api/groups/${input.group}/series-pause`, { json: { paused: input.paused } });
      const meetingChange = seriesMeetingChange(input);
      let nextMeeting = null;
      if (Object.keys(meetingChange).length) {
        const current = await client.request('GET', `/api/groups/${input.group}`);
        const planned = nextOfGroup(current.sessions as any[], current.group.recurrence, context.now());
        if (!planned) throw new PreppedError(`The group has no meeting to come to change (it has ${sessions.length} meetings; a planned one whose time is over was not held and moves with the repeat rule). Set a repeat rule, or create one with meetings_create and group.`);
        nextMeeting = meetingOut(await changeMeeting(client, planned.id, meetingChange));
      }
      return { group: groupOut((await client.request('GET', `/api/groups/${input.group}`)).group), schedule: schedule && { recurrence: schedule.recurrence, next: schedule.next, made: schedule.made }, nextMeeting,
        ...(job ? { jobTarget: job } : {}), ...await preparationOf(client, { group: input.group }, context.now()) };
    },
  }),
  operation({
    name: 'occurrences_update', title: 'Set the type of one recurring meeting', effect: 'write', positional: 'group',
    description: 'Sets the type of one future recurring meeting, including one that has not been created yet. From groups_get schedule.occurrences, pass key for an imported calendar occurrence or start for a Prepped repeat rule. Set type to null to use the group default again.',
    input: { group: uuid('group'), start: z.iso.datetime({ offset: true }).optional().describe('Start from a Prepped repeat rule.'),
      key:z.string().regex(/^[a-f0-9]{40}$/).optional().describe('Stable key from an imported calendar occurrence.'), type: type.nullable() },
    async run(context, input) {
      if (Boolean(input.key)===Boolean(input.start)) throw new Error('Choose one occurrence by its calendar key or repeat schedule time.');
      return (await context.client()).request('PUT', `/api/groups/${input.group}/schedule/occurrence`, { json: { start: input.start, key:input.key, type: input.type } });
    },
  }),
  operation({
    name: 'groups_delete', title: 'Delete a session group', effect: 'delete', positional: 'group',
    description: 'Moves a group, with its shared material and repeat rule, to the Trash for 30 days (trash_restore puts it back, its meetings in it again). Its meetings stay, outside any group meanwhile. Confirm with the person first.',
    input: { group: uuid('group') },
    async run(context, input) { return (await context.client()).request('DELETE', `/api/groups/${input.group}`); },
  }),

  // Material
  operation({
    name: 'material_add', title: 'Attach material', effect: 'write',
    description: 'Attaches files from this computer, web pages, or text to a meeting or a group (a group\'s material is read by all its meetings). Preparation and live answers read the material. Read the files the person points to, and attach the ones that matter for the meeting: a meeting or a group holds up to 8 documents (200,000 characters in all); a folder of more goes in with projects_add.',
    input: { meeting: uuid('meeting').optional(), group: uuid('group').optional(), ...materialInput },
    async run(context, input) {
      if (!input.files?.length && !input.urls?.length && input.text === undefined) throw new PreppedError('Give files, urls or text to attach.');
      const owner = ownerOf(input);
      const material = await readMaterial(context, input);
      const client = await context.client();
      // A meeting's own documents count toward its 8; its group's are the group's.
      const { documents } = await client.request('GET', owner);
      roomFor((documents as { groupId: string | null }[]).filter(document => input.group || !document.groupId).length, material);
      const added = (await attach(client, owner, material)).map(documentOut);
      return { documents: added, ...await preparationOf(client, input, context.now()) };
    },
  }),
  operation({
    name: 'material_get', title: 'Read a document', effect: 'read',
    description: 'One document of a meeting\'s or a group\'s material with its whole text, as the answers read it (for a meeting, its own documents and its group\'s). meetings_get and groups_get list the documents.',
    input: { meeting: uuid('meeting').optional(), group: uuid('group').optional(), document: uuid('document') },
    async run(context, input) {
      const { document } = await (await context.client()).request('GET', `${ownerOf(input)}/documents/${input.document}`);
      return { document: { ...documentOut(document), text: document.text } };
    },
  }),
  operation({
    name: 'material_remove', title: 'Remove material', effect: 'delete',
    description: 'Removes one document from a meeting\'s or a group\'s material, into the Trash for 30 days (trash_restore puts it back).',
    input: { meeting: uuid('meeting').optional(), group: uuid('group').optional(), document: uuid('document') },
    async run(context, input) { return (await context.client()).request('DELETE', `${ownerOf(input)}/documents/${input.document}`); },
  }),
  operation({
    name: 'projects_list', title: 'List project folders and repositories', effect: 'read',
    description: 'The project folders and code repositories of a meeting or a group, with their indexing state (indexing, ready, error, or copy: another project of the meeting or group is the same repository and is read in its place, named by sameAs) and file counts. For a meeting prepared on another computer, elsewhere says what of its projects differs on this one: folders that stay on that computer (missing), repositories at another commit or with changes not committed (changed), and projects not indexed here (unready); live answers here search only this computer\'s copy. Null when nothing differs.',
    input: { meeting: uuid('meeting').optional(), group: uuid('group').optional() },
    async run(context, input) { return projectListOut(await (await context.client()).request('GET', `${ownerOf(input)}/projects`)); },
  }),
  operation({
    name: 'projects_get', title: 'Show a project', effect: 'read', positional: 'project',
    description: 'A project folder or repository: its indexing state and size (truncated: it holds more files than Prepped indexes; status copy: another project of its meeting or group is the same repository and is read in its place), its brief (the person\'s own explanation, which answers and preparation read first), the AI coding tools whose memory it is read with (codingTools: detected, and chosen or null when Prepped follows the detected ones), and its memory files and overview by size. full true adds the overview\'s text and each memory file\'s text, which can run to a hundred thousand characters.',
    input: { project: uuid('project'), full: z.boolean().optional().describe('Include the overview and the memory files\' text (default false)') },
    async run(context, input) { return { project: projectOut((await (await context.client()).request('GET', `/api/knowledge/projects/${input.project}`)).project, input.full) }; },
  }),
  operation({
    name: 'projects_update', title: 'Rename a project, write its brief or choose its coding tools', effect: 'write', positional: 'project',
    description: 'Changes a project\'s name; its brief: what the project is and what matters in it, in the person\'s words, which answers and preparation read before its files (an empty brief removes it); or codingTools: the AI coding tools (Claude Code, Codex, Cursor, …) whose instructions, memory and session records Prepped reads with the project. [] reads none of them, null returns to the tools its files and this computer show; give tool ids such as ["claude-code"] to read only those. Change codingTools only when the person asks to leave the tools\' memory or session records out (or in).',
    input: { project: uuid('project'), name: z.string().trim().min(1).max(80).optional(), brief: z.string().max(TEXT_LIMITS.brief).optional(),
      codingTools: z.array(z.string().min(1).max(40)).max(60).nullable().optional().describe('Tool ids (codingTools.detected of projects_get shows those found), [] for none, null for the detected ones') },
    async run(context, input) {
      if (input.name === undefined && input.brief === undefined && input.codingTools === undefined) throw new PreppedError('Give name, brief or codingTools.');
      const client = await context.client();
      let project = null;
      if (input.name !== undefined || input.brief !== undefined) project = (await client.request('PATCH', `/api/knowledge/projects/${input.project}`, { json: { ...(input.name !== undefined ? { name: input.name } : {}), ...(input.brief !== undefined ? { brief: input.brief } : {}) } })).project;
      if (input.codingTools !== undefined) {
        try { project = (await client.request('PUT', `/api/knowledge/projects/${input.project}/coding-tools`, { json: { tools: input.codingTools } })).project; }
        catch (error) { if (olderService(error)) throw new PreppedError('This Prepped chooses a project\'s coding tools only on its page in the app. Update Prepped to choose them here.', (error as PreppedError).status, (error as PreppedError).code); throw error; }
      }
      return { project: projectOut(project) };
    },
  }),
  operation({
    name: 'projects_add', title: 'Add a project folder or repository', effect: 'write',
    description: 'Adds a folder on this computer, a GitHub repository, or another Git repository to a meeting or a group, so its answers and preparation can quote the person\'s real work. Prepped indexes it on this computer and only reads it. Desktop app only.',
    input: { meeting: uuid('meeting').optional(), group: uuid('group').optional(),
      folder: z.string().min(1).optional().describe('A folder on this computer'), github: z.string().min(1).optional().describe('owner/name or a github.com address'),
      git: z.string().min(1).optional().describe('A clone address on another Git host (https://…, ssh://… or user@host:path), never with a password in it'),
      ref: z.string().min(1).max(200).optional().describe('Branch, tag or commit for github or git'), name: z.string().min(1).max(120).optional().describe('Name shown for a folder') },
    async run(context, input) {
      const sources = [input.folder, input.github, input.git].filter(Boolean);
      if (sources.length !== 1) throw new PreppedError('Give one of folder, github or git.');
      const client = await context.client();
      const owner = ownerOf(input);
      const added = input.folder ? await client.request('POST', `${owner}/projects`, { json: { path: path.resolve(context.cwd, input.folder), ...(input.name ? { name: input.name } : {}) } })
        : input.github ? await client.request('POST', `${owner}/projects/github`, { json: { repository: input.github, ...(input.ref ? { ref: input.ref } : {}) } })
        : await client.request('POST', `${owner}/projects/git`, { json: { address: input.git, ...(input.ref ? { ref: input.ref } : {}) } });
      return { project: projectOut(added.project), ...await preparationOf(client, input, context.now()) };
    },
  }),
  operation({
    name: 'projects_remove', title: 'Remove a project', effect: 'delete', positional: 'project',
    description: 'Removes a project from its meeting or group and deletes its index. A folder\'s files stay as they are.',
    input: { project: uuid('project') },
    async run(context, input) { return (await context.client()).request('DELETE', `/api/knowledge/projects/${input.project}`); },
  }),
  operation({
    name: 'projects_reindex', title: 'Index a project again', effect: 'write', positional: 'project',
    description: 'Reads a project folder again after its files changed, or downloads a repository\'s newest commit. It returns at once with status indexing and the previous indexedAt; projects_get shows when it is ready (a new indexedAt).',
    input: { project: uuid('project') },
    async run(context, input) { return { project: projectOut((await (await context.client()).request('POST', `/api/knowledge/projects/${input.project}/reindex`)).project) }; },
  }),

  // Preparation
  operation({
    name:'prep_wait', title:'Wait for meeting preparation', effect:'read', positional:'meeting',
    description:'Wait for immediate Prepped preparation, including project indexing. Returns ready only for current material. While monitoring, invoke the returned nextTool until ready or blocked. Safe to call again after reconnecting.',
    input:{meeting:uuid('meeting'),waitSeconds:z.number().int().min(0).max(25).default(20).describe('Maximum seconds in this call; 0 reads once.')},
    async run(context,input) {
      return waitForPreparation(await context.client(),input.meeting,input.waitSeconds);
    },
  }),
  operation({
    name: 'prep_status', title: 'Preparation state', effect: 'read', positional: 'meeting',
    description: 'Whether a meeting is prepared: the run\'s state and progress (project guides, topics with their facts, holding lines), the credits it used, whether it is older than the material (stale), the credits a run started now is expected to use (estimate.credits), and what automatic preparation will do (automatic; state elsewhere: another computer of the account prepares it, named by preparedOn: the one with the meeting\'s project folders, else the one it was made on, which steps in when nothing started 15 minutes after the preparation was due).',
    input: { meeting: uuid('meeting') },
    async run(context, input) {
      const client = await context.client();
      const { prep } = await client.request('GET', `/api/sessions/${input.meeting}/prep`);
      const { auto } = await client.request('GET', `/api/sessions/${input.meeting}/auto-prep`);
      const { session } = await client.request('GET', `/api/sessions/${input.meeting}`);
      const { estimate } = session.rehearsalOf ? { estimate: null } : await client.request('POST', `/api/sessions/${input.meeting}/prep/estimate`, { json: { model: session.model } });
      return { preparation: prepOut(prep), automatic: auto, estimate: estimateOut(estimate), ...await preparation(client, input.meeting) };
    },
  }),
  operation({
    name: 'prep_start', title: 'Prepare a meeting', effect: 'paid', positional: 'meeting',
    description: 'Starts preparing a meeting: Prepped writes a guide to each of its projects, the topics the meeting is likely to raise with the facts of each and where each comes from, and lines to say while an answer is found; the answers during the meeting use them. Tell the person how many credits it is expected to use (prep_status estimate.credits) and get their agreement first. Planned meetings with material are also prepared by themselves; check prep_status first. Returns at once; follow it with prep_status.',
    input: { meeting: uuid('meeting'), model: model.optional().describe('Model whose provider prepares (default: the meeting\'s)') },
    async run(context, input) {
      const client = await context.client();
      const chosen = input.model ?? (await client.request('GET', `/api/sessions/${input.meeting}`)).session.model;
      const { estimate } = await client.request('POST', `/api/sessions/${input.meeting}/prep/estimate`, { json: { model: chosen } });
      const { prep } = await client.request('POST', `/api/sessions/${input.meeting}/prep`, { json: { model: chosen } });
      return { preparation: prepOut(prep), estimate: estimateOut(estimate), ...await preparation(client, input.meeting) };
    },
  }),
  operation({
    name:'prep_resume',title:'Resume meeting preparation',effect:'paid',positional:'meeting',
    description:'Continue a stopped preparation from its saved work. After correcting the reported problem, use this instead of starting a new run. Follow up with prep_wait.',
    input:{meeting:uuid('meeting')},
    async run(context,input){
      const client=await context.client();
      const {prep}=await client.request('POST',`/api/sessions/${input.meeting}/prep/resume`);
      return {preparation:prepOut(prep),nextTool:{name:'prep_wait',arguments:{meeting:input.meeting}}};
    },
  }),
  operation({
    name: 'prep_pause', title: 'Pause a preparation', effect: 'write', positional: 'meeting',
    description: 'Pauses a meeting\'s running preparation; what is finished stays, and prep_start continues it.',
    input: { meeting: uuid('meeting') },
    async run(context, input) { return { preparation: prepOut((await (await context.client()).request('POST', `/api/sessions/${input.meeting}/prep/cancel`)).prep) }; },
  }),

  // A presentation's talk: its slides, draft script and outline. When the meeting is activated, Prepped writes what to
  // say on each slide; during the talk the desktop app follows the slides on screen and says what to say on each one.
  operation({
    name: 'talk_get', title: 'Show a presentation\'s talk', effect: 'read', positional: 'meeting',
    description: 'A presentation meeting\'s talk: its outline (sections with points, minutes and slides, and whether what to say in each is written and still current), the deck\'s slides, the whole draft script, whether the desktop app follows the slides on screen, and, while it is live, the slide on screen and what to say on it. said true adds what is written to say in each section (talk_write writes it before the meeting) for you or the person to check.',
    input: { meeting: uuid('meeting'), said: z.boolean().optional().describe('Include what is written to say in each section (default false)') },
    async run(context, input) { return talkOut((await (await context.client()).request('GET', `/api/sessions/${input.meeting}/talk`)).talk, true, input.said); },
  }),
  operation({
    name: 'talk_write', title: 'Write what to say before the talk', effect: 'paid', positional: 'meeting',
    description: 'Writes now, before the meeting, what to say in each of the person\'s sections of a presentation, as activating the meeting would: from the outline, the slides, the draft script and the material, with the meeting\'s model. The person can then read and check it (talk_get with said true, or the meeting\'s page in the app); the meeting writes again only the sections changed since. It uses credits: call it with estimate true first and tell the person the credits it is expected to use (credits; at most maximumCredits). Returns at once while the sections are written; talk_get shows the progress (writing) and the result.',
    input: { meeting: uuid('meeting'), estimate: z.boolean().optional().describe('Only say what writing would cost, writing nothing (default false)') },
    async run(context, input) {
      const client = await context.client();
      const route = `/api/sessions/${input.meeting}/talk/write`;
      const cost = (estimate: any) => ({ sections: estimate.sections, credits: creditsForCost(estimate.costMicro), maximumCredits: creditsForCost(estimate.maximumMicro) });
      try {
        if (input.estimate) return { estimate: cost((await client.request('GET', route)).estimate) };
        const { talk, estimate } = await client.request('POST', route, { json: {} });
        return { ...talkOut(talk), estimate: cost(estimate) };
      } catch (error) {
        if (olderService(error)) throw new PreppedError('This Prepped writes what to say only when the meeting is activated. Update Prepped to write it before the meeting.', (error as PreppedError).status, (error as PreppedError).code);
        throw error;
      }
    },
  }),
  operation({
    name: 'talk_slides', title: 'Add a presentation\'s slides', effect: 'write',
    description: 'Gives a presentation meeting its deck: a PowerPoint file (.pptx) or a PDF of the slides on this computer, up to 80 MB. Prepped keeps each slide\'s text and speaker notes, adds them to the meeting\'s material, and replaces an earlier deck. The outline\'s sections are tied to slide ranges, and during the talk the desktop app follows the slide on screen.',
    input: { meeting: uuid('meeting'), file: z.string().min(1).describe('Path of the .pptx or .pdf'),
      follow: z.enum(['on', 'off']).optional().describe('Whether the desktop app reads which slide is on screen during the talk (default on)') },
    async run(context, input) {
      const deck = await filesOf(context).read(input.file, DECK_BYTES, (where, bytes) => `${where} is ${bytes === null ? 'over 80 MB' : `${(bytes / 1048576).toFixed(1)} MB`}; the slides may be up to 80 MB. Export them without videos, or as a PDF.`);
      if (!DECK_TYPES.includes(path.extname(deck.name).toLowerCase())) throw new PreppedError(`${deck.shown}: the slides go in as a PowerPoint file (.pptx) or a PDF. Export the deck as one of them.`);
      const form = new FormData();
      form.append('file', new Blob([deck.data]), deck.name);
      if (input.follow !== undefined) form.append('follow', String(input.follow === 'on'));
      const client = await context.client();
      return { ...talkOut((await client.request('POST', `/api/sessions/${input.meeting}/talk/slides`, { form })).talk), ...await preparation(client, input.meeting) };
    },
  }),
  operation({
    name: 'talk_script', title: 'Set a presentation\'s draft script', effect: 'write',
    description: 'Gives a presentation meeting the person\'s draft script: what they plan to say. With setup.scriptUse draft (the default) the outline and what to say on each slide follow its content, order and examples, with the wording fitted to the slides and the time. With scriptUse verbatim it is shown as written: a script whose headings name the slides ("## 3. Title", "Slide 3:", "第3页", or one heading a slide) gives each slide its own words at once, with no model and no credits, and a talk without an outline gets one from those headings (their [0:40–1:40] time marks give the minutes). Give `text`, or `file` (TXT, Markdown, DOCX or PDF on this computer); an empty text removes it.',
    input: { meeting: uuid('meeting'), text: z.string().max(60_000).optional().describe('The draft script'), file: z.string().min(1).optional().describe('Path of a file holding the draft script') },
    async run(context, input) {
      if ((input.text === undefined) === (input.file === undefined)) throw new PreppedError('Give either text or file.');
      const client = await context.client();
      let body: { json: { text: string } } | { form: FormData };
      if (input.text !== undefined) body = { json: { text: input.text } };
      else {
        const script = await filesOf(context).read(input.file!, SCRIPT_BYTES, where => `${where}: the draft script file can be up to 80 MB.`);
        if (!SCRIPT_TYPES.includes(path.extname(script.name).toLowerCase())) throw new PreppedError(`${script.shown}: the draft script goes in as TXT, Markdown, DOCX or PDF, or as text.`);
        const form = new FormData();
        form.append('file', new Blob([script.data]), script.name);
        body = { form };
      }
      return { ...talkOut((await client.request('PUT', `/api/sessions/${input.meeting}/talk/script`, body)).talk), ...await preparation(client, input.meeting) };
    },
  }),
  operation({
    name: 'talk_outline', title: 'Set a presentation\'s outline', effect: 'write',
    description: 'Replaces a presentation\'s outline with these sections, in the order they are given. With a deck, give each section its slides (fromSlide, toSlide) so that the sections take the slides in order; the minutes add up to the talk\'s length (setup.durationMinutes), every presenter\'s part included. When others present parts of the talk, give each of their sections its presenter\'s name. What to say in each of the person\'s sections is written when the meeting is activated.',
    input: { meeting: uuid('meeting'), sections: z.array(sectionInput).min(1).max(24).describe('The talk\'s sections, first to last') },
    async run(context, input) {
      return talkOut((await (await context.client()).request('PUT', `/api/sessions/${input.meeting}/talk/outline`, { json: { sections: input.sections.map(sectionOf) } })).talk);
    },
  }),
  operation({
    name: 'talk_draft', title: 'Draft a presentation\'s outline', effect: 'paid', positional: 'meeting',
    description: 'Drafts a presentation\'s outline with the meeting\'s model from its slides, draft script, material and setup (title, audience, abstract, length), each section tied to its slides, and saves it in place of the current outline. One request; it spends a little of the account\'s credit, so tell the person first. Change it afterwards with talk_outline.',
    input: { meeting: uuid('meeting') },
    async run(context, input) {
      const client = await context.client();
      const { outline } = await client.request('POST', `/api/sessions/${input.meeting}/talk/outline/draft`, { json: {} });
      return talkOut((await client.request('PUT', `/api/sessions/${input.meeting}/talk/outline`, { json: outline })).talk);
    },
  }),
  operation({
    name: 'talk_follow', title: 'Follow a presentation\'s slides on screen', effect: 'write',
    description: 'Turns on or off whether the desktop app reads which slide is on the person\'s screen during the talk: each time the screen settles, a slide filling the screen is matched against the slides\' images on the computer (at once, for nothing), and anything else is read by the provider\'s low-cost model with screen support.',
    input: { meeting: uuid('meeting'), follow: z.enum(['on', 'off']).describe('on: follow the slides on screen; off: do not read the screen') },
    async run(context, input) { return talkOut((await (await context.client()).request('PUT', `/api/sessions/${input.meeting}/talk/follow`, { json: { follow: input.follow === 'on' } })).talk); },
  }),
  operation({
    name: 'talk_versions', title: 'A presentation\'s script versions', effect: 'read', positional: 'meeting',
    description: 'The versions of a presentation\'s script, newest first, as its preparation page lists them: each rehearsal keeps the version it showed (source shown), a version written from a rehearsal has source rehearsal and the rehearsal\'s id, and one used again has source restored with from. A version is the script as the talk shows it, with a heading for each slide ("## Slide 3. Title"). version gives that version\'s text, to compare two versions or read one to the person; export saves it as a Word (docx) or PDF file. talk_restore makes an earlier one the script again.',
    input: { meeting: uuid('meeting'), version: z.number().int().min(1).optional().describe('A version\'s number: give its text'),
      export: z.enum(['docx', 'pdf']).optional().describe('Save the version (version, default the newest) as this file type'),
      output: z.string().min(1).optional().describe('File or folder to save the export to (default: the current folder)') },
    async run(context, input) {
      const client = await context.client();
      const route = `/api/sessions/${input.meeting}/script/versions`;
      const { versions } = await client.request('GET', route) as { versions: { number: number }[] };
      if (input.export) {
        const number = input.version ?? versions[0]?.number;
        if (!number) throw new PreppedError('This presentation has no script version yet: give it a script (talk_script) or rehearse it.');
        const file = await client.download(`${route}/${number}/export`, { format: input.export });
        return filesOf(context).save(file.name ?? `script-v${number}.${input.export}`, file.data, file.type, input.output);
      }
      return { versions, ...(input.version ? { text: (await client.request('GET', `${route}/${input.version}`)).text } : {}) };
    },
  }),
  operation({
    name: 'talk_restore', title: 'Use an earlier script version', effect: 'write', positional: 'meeting',
    description: 'Makes an earlier version of a presentation\'s script (talk_versions) the script again, shown as written (setup.scriptUse verbatim), as Use this version on its preparation page does. It is kept as a new version; nothing is lost.',
    input: { meeting: uuid('meeting'), version: z.number().int().min(1).describe('The version\'s number') },
    async run(context, input) {
      const client = await context.client();
      const result = await client.request('POST', `/api/sessions/${input.meeting}/script/versions/${input.version}/restore`, { json: {} });
      await showAsWritten(client, input.meeting);
      return { version: result.version, ...talkOut(result.talk) };
    },
  }),
  operation({
    name: 'talk_rehearsal', title: 'Compare a rehearsal with its script', effect: 'write', positional: 'rehearsal',
    description: 'A held rehearsal of a presentation (meetings_get lists a meeting\'s rehearsals) read against the script version it showed, as the rehearsal\'s page shows it: for each slide the words said as written, left out, added and said differently, the speaking time (pauses of 2 s or more left out) against the planned time, the time the slide was on screen, the pauses, numbers on the slide never said, fillers, and whether the rehearsal reached the slide; and for the whole talk the speaking time, the share read as written and the rehearsal\'s length. notes and parts set the person\'s notes for the next version (talk_revise reads them): parts by the slide\'s index from 0, as the review lists them; a note given replaces that one, an empty one removes it.',
    input: { rehearsal: uuid('rehearsal'), notes: z.string().max(2000).optional().describe('The person\'s note on the whole script'),
      parts: z.record(z.string().regex(/^\d{1,3}$/), z.string().max(2000)).optional().describe('Notes on single parts, by index: {"0": "Keep the first sentence"}') },
    async run(context, input) {
      const client = await context.client();
      const route = `/api/sessions/${input.rehearsal}/script/review`;
      if (input.notes !== undefined || input.parts) {
        const { notes } = await client.request('GET', route);
        await client.request('PUT', `/api/sessions/${input.rehearsal}/script/notes`, { json: { general: input.notes ?? notes.general, parts: { ...notes.parts, ...input.parts } } });
      }
      return client.request('GET', route);
    },
  }),
  operation({
    name: 'talk_revise', title: 'Write the next script version from a rehearsal', effect: 'paid', positional: 'rehearsal',
    description: 'Writes the next version of a presentation\'s script from one rehearsal (talk_rehearsal), with the meeting\'s model, as Write the next version from this rehearsal does: it keeps what the person said in their own words, drops what they left out unless a note keeps it, makes hard sentences simpler, brings each slide near its planned time at their pace, corrects terms speech recognition misheard, follows their notes, and keeps the slides the rehearsal did not reach as written. The result becomes the script, shown as written, and a new version (talk_versions). The presentation needs its slides. It uses credits: call it with estimate true first and tell the person what it is expected to use (credits; at most maximumCredits).',
    input: { rehearsal: uuid('rehearsal'), estimate: z.boolean().optional().describe('Only say what writing would cost, writing nothing (default false)') },
    async run(context, input) {
      const client = await context.client();
      const route = `/api/sessions/${input.rehearsal}/script/revise`;
      const cost = (estimate: any) => ({ credits: creditsForCost(estimate.costMicro), maximumCredits: creditsForCost(estimate.maximumMicro) });
      if (input.estimate) return { estimate: cost((await client.request('GET', route)).estimate) };
      const { session } = await client.request('GET', `/api/sessions/${input.rehearsal}`);
      const result = await client.request('POST', route, { json: {} });
      await showAsWritten(client, session.rehearsalOf);
      return { version: result.version, ...talkOut(result.talk) };
    },
  }),
  operation({
    name: 'talk_previews', title: 'Show how a talk looks in the overlay', effect: 'read',
    description: 'Pictures of the overlay during a talk in each of its three styles (setup.teleprompter of a presentation), for the person to choose when they are unsure: paragraph, what to say on the slide as a paragraph in normal type; large, the large teleprompter as one line of large type gliding sideways as the person reads, the word they are at lit, the sentence and the ones after it below; lines, the same teleprompter as a few lines of large type gliding up. Both large styles have steps to the next or previous phrase and sentence. Show the pictures to the person with a line on each, then set their choice with meetings_update.',
    input: { language: z.enum(['en', 'zh']).optional().describe('The pictures\' language: zh for a person who writes Chinese, en otherwise (default en)') },
    async run(context, input) {
      const client = await context.client();
      const language = input.language ?? 'en';
      const styles = [
        { style: 'paragraph', shows: 'What to say on the slide on screen, as a paragraph in normal type, with what comes next under it. Suits a person who glances at it and talks freely.' },
        { style: 'large', shows: 'One line of large type gliding sideways as the person reads, the word they are at lit; the sentence and the ones after it below in reading type; steps by phrase and sentence (buttons and shortcuts). Suits reading a script word for word from a distance with the eyes on one line.' },
        { style: 'lines', shows: 'A few lines of large type gliding up as the person reads, the word they are at lit; the same steps. Suits reading a script word for word from a distance with more of it in view.' },
      ];
      const images: ResultImage[] = [];
      for (const { style } of styles) {
        const picture = await client.download(`/app/talk-previews/${style}-${language}.png`);
        if (picture.type !== 'image/png') throw new PreppedError('This Prepped has no pictures of the talk\'s styles. Update Prepped to show them.');
        images.push({ mimeType: 'image/png', data: picture.data.toString('base64') });
      }
      return { styles, pictures: styles.map((item, index) => `${item.style}: picture ${index + 1}`), [IMAGES]: images };
    },
  }),

  // Calendar
  operation({
    name: 'calendar_events', title: 'Calendar events', effect: 'read',
    description: 'Events of the person\'s connected calendars and imported invitations, with the meeting type each looks like, its call link, and the Prepped meeting already made from it (sessionId).',
    input: { days: z.number().int().min(1).max(60).optional().describe('From now, how many days ahead (default 14)') },
    async run(context, input) {
      const now = context.now();
      const { events } = await (await context.client()).request('GET', '/api/calendar/events', { query: { from: new Date(now.getTime() - 12 * 3_600_000).toISOString(), to: new Date(now.getTime() + (input.days ?? 14) * 86_400_000).toISOString() } });
      return { events: (events as any[]).filter(event => !event.hidden).map(event => ({ key: event.key, title: event.title, startsAt: event.startsAt, endsAt: event.endsAt, allDay: event.allDay,
        calendar: event.calendarName, joinUrl: event.joinUrl, organizer: event.organizer, attendees: event.attendeeCount, looksLike: event.guess?.mode ?? null,
        repeating: event.repeating, seriesGroup: event.seriesGroup, meeting: event.sessionId })) };
    },
  }),
  operation({
    name: 'calendar_setup', title: 'Set up a calendar event', effect: 'write', positional: 'event',
    description: 'Makes a planned Prepped meeting from a calendar event (its time, title, description, guests and call link), following the event when it moves. Optionally sets purpose, participants, instructions, setup, language, agentAccess and attaches material (files, urls, text) in the same single call. keepSeries puts every occurrence of a repeating event into one session group.',
    input: { event: z.string().min(1).max(600).describe('The event\'s key from calendar_events'), type: type.optional().describe('Meeting type (default: the type the event looks like)'),
      keepSeries: z.boolean().optional(), purpose: purpose.optional(), participants: participants.optional(), instructions: instructions.optional(),
      setup: setup.optional(), language: answerLanguage.optional(), ...meetingSwitches, ...prepControls, agentAccess: agentAccessField, ...materialInput },
    async run(context, input) {
      const material = await readMaterial(context, input);
      roomFor(0, material);
      const client = await context.client();
      await checkPrepControls(client,input);
      const { session } = await client.request('POST', `/api/calendar/events/${encodeURIComponent(input.event)}/meeting`, { json: { ...(input.type ? { mode: input.type } : {}), ...(input.keepSeries ? { keepSeries: true } : {}) } });
      const mode = input.type ?? session.mode;
      const change = {
        ...(input.purpose !== undefined ? { purpose: input.purpose } : {}),
        ...(input.participants ? { participants: input.participants } : {}),
        ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
        ...(input.language ? { language: input.language } : {}),
        ...(input.setup ? { setup: mergedSetup(session, mode, input.setup) } : {}),
        ...switchesOf(input),
      };
      const deferNow=input.preparationTiming==='now' && (material.parts.length+material.urls.length)>0 && session.preparationTiming!=='now';
      if (deferNow) change.preparationTiming='manual';
      let updated = Object.keys(change).length ? await changeMeeting(client, session.id, change) : session;
      const documents = material.parts.length + material.urls.length > 0
        ? (await attach(client, `/api/sessions/${session.id}`, material)).map(documentOut)
        : undefined;
      if (deferNow) updated=await changeMeeting(client,session.id,{preparationTiming:'now'});
      return { meeting: meetingOut(updated), ...(documents ? { documents } : {}), ...await preparation(client, session.id,true) };
    },
  }),
  operation({
    name: 'calendar_import', title: 'Import an invitation', effect: 'write', positional: 'file',
    description: 'Reads a calendar invitation file (.ics, up to 2 MB) from this computer; its events can then be set up with calendar_setup.',
    input: { file: z.string().min(1).describe('Path of the .ics file') },
    async run(context, input) {
      const invitation = await filesOf(context).read(input.file, INVITATION_BYTES, where => `${where}: an invitation file can be up to 2 MB.`);
      const form = new FormData();
      form.append('file', new Blob([invitation.data]), invitation.name);
      return (await context.client()).request('POST', '/api/calendar/files', { form });
    },
  }),

  // Resumes
  operation({
    name: 'resumes_list', title: 'List resumes', effect: 'read',
    description: 'The person\'s resumes in the resume studio. A new meeting uses the most recently changed one as the person\'s background unless its setup names another (resumeId) or none.',
    input: {},
    async run(context) { return (await context.client()).request('GET', '/api/resumes'); },
  }),
  operation({
    name: 'resumes_get', title: 'Show a resume', effect: 'read', positional: 'resume',
    description: 'A resume\'s structured content (profile), layout and revision.',
    input: { resume: uuid('resume') },
    async run(context, input) { return (await context.client()).request('GET', `/api/resumes/${input.resume}`); },
  }),
  operation({
    name: 'resumes_import', title: 'Import a resume file', effect: 'write', positional: 'file',
    description: 'Imports a resume file from this computer (PDF, DOCX, TXT, Markdown, PNG or JPEG; a JSON file of resumes_get\'s profile is taken as it is). Answers and preparation read a resume\'s structured content (profile): with read, Prepped reads the file into it with a model, which spends credits (paid permission; ask the person first); without read, it stays empty until you write it from the file with resumes_update.',
    input: { file: z.string().min(1).describe('Path of the resume file'), title: z.string().min(1).max(160).optional(), read: z.boolean().optional(), model: model.optional().describe('Model for reading (default: Prepped\'s extraction model)') },
    async run(context, input) {
      const client = await context.client();
      const file = await filesOf(context).read(input.file, RESUME_BYTES, where => `${where}: a resume file can be up to 8 MB.`);
      const form = new FormData();
      form.append('file', new Blob([file.data]), file.name);
      if (input.title) form.append('title', input.title);
      const { resume } = await client.request('POST', '/api/resumes', { form });
      if (!input.read) return { resume };
      try {
        return await client.request('POST', `/api/resumes/${resume.id}/extract`, { json: { revision: resume.revision, ...(input.model ? { model: input.model } : {}) } });
      } catch (error) {
        if (error instanceof PreppedError) throw new PreppedError(`The resume was imported (id ${resume.id}), then reading it failed: ${error.message}`, error.status, error.code);
        throw error;
      }
    },
  }),
  operation({
    name: 'resumes_create', title: 'Create a resume', effect: 'write',
    description: 'Creates a resume from structured content: profile as resumes_get returns it (basics, experience, education, skills, …), and optionally a layout.',
    input: { title: z.string().min(1).max(160), profile: z.record(z.string(), z.unknown()), layout: z.record(z.string(), z.unknown()).optional() },
    async run(context, input) { return (await context.client()).request('POST', '/api/resumes', { json: input }); },
  }),
  operation({
    name: 'resumes_update', title: 'Change a resume', effect: 'write', positional: 'resume',
    description: 'Changes a resume\'s title, content or layout; each top-level part of profile given (such as experience) replaces that part. Earlier revisions stay.',
    input: { resume: uuid('resume'), title: z.string().min(1).max(160).optional(), profile: z.record(z.string(), z.unknown()).optional(), layout: z.record(z.string(), z.unknown()).optional() },
    async run(context, input) {
      const client = await context.client();
      const { resume } = await client.request('GET', `/api/resumes/${input.resume}`);
      return client.request('PATCH', `/api/resumes/${input.resume}`, { json: { revision: resume.revision, ...(input.title ? { title: input.title } : {}),
        ...(input.profile ? { profile: { ...resume.profile, ...input.profile } } : {}), ...(input.layout ? { layout: { ...resume.layout, ...input.layout } } : {}) } });
    },
  }),
  operation({
    name: 'resumes_export', title: 'Export a resume', effect: 'read', positional: 'resume',
    description: 'Saves a resume as a PDF, Word or JSON file on this computer.',
    input: { resume: uuid('resume'), format: z.enum(['pdf', 'docx', 'json']), output: z.string().min(1).optional().describe('File or folder to save to (default: the current folder, under the resume\'s title)') },
    async run(context, input) {
      const file = await (await context.client()).download(`/api/resumes/${input.resume}/export`, { format: input.format });
      return filesOf(context).save(file.name ?? `resume.${input.format}`, file.data, file.type, input.output);
    },
  }),
  operation({
    name: 'resumes_delete', title: 'Delete a resume', effect: 'delete', positional: 'resume',
    description: 'Moves a resume, with its revisions and original file, to the Trash for 30 days (trash_restore puts it back). Confirm with the person first.',
    input: { resume: uuid('resume') },
    async run(context, input) { return (await context.client()).request('DELETE', `/api/resumes/${input.resume}`); },
  }),

  // Question bank
  operation({
    name: 'questions_search', title: 'Search the question bank', effect: 'read',
    description: 'Interview questions in Prepped\'s question bank and the person\'s own, with whether the person saved or answered each.',
    input: { query: z.string().max(300).optional(), category: z.enum(QUESTION_CATEGORIES).optional(), difficulty: z.enum(DIFFICULTIES).optional(),
      track: z.string().max(80).optional().describe('A role track such as software-engineering, product-management, data-analytics, design, sales'),
      saved: z.boolean().optional(), answered: z.boolean().optional(),
      archived: z.boolean().optional().describe('true lists only the questions the person archived (default: the ones not archived)'),
      limit: z.number().int().min(1).max(100).optional().describe('At most this many (default 20)'),
      language: z.enum(['en', 'zh', 'ja', 'ko', 'es', 'fr']).optional().describe('Show Prepped\'s library questions in this language (default en)') },
    async run(context, input) {
      const result = await (await context.client()).request('GET', '/api/question-bank', { query: { q: input.query, category: input.category, difficulty: input.difficulty, track: input.track,
        saved: input.saved ? '1' : undefined, answered: input.answered ? '1' : undefined, archived: input.archived ? '1' : undefined, limit: input.limit ?? 20 } });
      return { total: result.total, questions: (result.questions as any[]).map(question => ({ id: question.id, text: (input.language && question.translations?.[input.language]?.text) || question.text,
        category: question.category, difficulty: question.difficulty ?? null, track: question.track ?? null, saved: question.saved, progress: question.progress ?? null })) };
    },
  }),
  operation({
    name: 'questions_get', title: 'Show a question and my answer', effect: 'read', positional: 'question',
    description: 'A question with what interviewers look for and a suggested approach, and the person\'s saved answer notes and review progress.',
    input: { question: z.string().min(1).max(100).describe('The question\'s id') },
    async run(context, input) {
      const client = await context.client();
      const { question } = await client.request('GET', `/api/question-bank/${encodeURIComponent(input.question)}`);
      const answer = await client.request('GET', `/api/question-bank/${encodeURIComponent(input.question)}/answer`);
      return { question, answer, frames: Object.fromEntries(Object.entries(ANSWER_FRAMES).map(([frame, parts]) => [frame, parts.map(([id, label]) => ({ id, label }))])) };
    },
  }),
  operation({
    name: 'questions_add', title: 'Add my own question', effect: 'write',
    description: 'Adds a question of the person\'s own to the question bank, such as one they were asked or expect.',
    input: { text: z.string().min(5).max(600), category: z.enum(QUESTION_CATEGORIES), lookFor: z.string().max(600).optional(), approach: z.string().max(1200).optional(),
      probes: z.array(z.string().min(3).max(400)).max(4).optional().describe('Follow-up questions'), language: language.optional() },
    async run(context, input) {
      const { language: questionLanguage, ...body } = input;
      return (await context.client()).request('POST', '/api/question-bank/mine', { json: body, query: { language: questionLanguage } });
    },
  }),
  operation({
    name: 'questions_answer', title: 'Write my answer notes', effect: 'write', positional: 'question',
    description: `Saves the person's answer notes for a question in a structure (frame) of parts: ${Object.entries(ANSWER_FRAMES).map(([frame, parts]) => `${frame} (${parts.map(([id]) => id).join(', ')})`).join('; ')}. Parts given replace those parts; spoken is the answer as they would say it.`,
    input: { question: z.string().min(1).max(100), frame: z.enum(FRAME_IDS).optional().describe('Default: the saved frame, or the one that fits the question'),
      parts: z.record(z.string(), z.string().max(4000)).optional(), followUps: z.array(z.string().max(2000)).max(4).optional(), spoken: z.string().max(8000).optional() },
    async run(context, input) {
      const client = await context.client();
      const route = `/api/question-bank/${encodeURIComponent(input.question)}`;
      const saved = (await client.request('GET', `${route}/answer`)).content as { frame: string; parts: Record<string, string>; followUps: string[]; spoken: string } | null;
      const frame = input.frame ?? saved?.frame ?? defaultFrame((await client.request('GET', route)).question.category, input.question);
      return client.request('PUT', `${route}/answer`, { json: { frame, parts: { ...saved?.parts, ...input.parts }, followUps: input.followUps ?? saved?.followUps ?? [], spoken: input.spoken ?? saved?.spoken ?? '' } });
    },
  }),
  operation({
    name: 'questions_save', title: 'Save a question', effect: 'write', positional: 'question',
    description: 'Saves a question to the person\'s saved questions (saved true), as its star in the app does, or takes it out (saved false). questions_get shows whether it is saved, and questions_search with saved true lists them.',
    input: { question: z.string().min(1).max(100).describe('The question\'s id'), saved: z.boolean() },
    async run(context, input) { return (await context.client()).request('PUT', `/api/question-bank/${encodeURIComponent(input.question)}/saved`, { json: { saved: input.saved } }); },
  }),
  operation({
    name: 'questions_archive', title: 'Archive a question', effect: 'write', positional: 'question',
    description: 'Archives a question the person is done with (archived true), as the app\'s Archive does: it leaves their lists and reviews and keeps their answer notes; archived false brings it back. questions_search with archived true lists the archived ones.',
    input: { question: z.string().min(1).max(100).describe('The question\'s id'), archived: z.boolean() },
    async run(context, input) { return (await context.client()).request('PUT', `/api/question-bank/${encodeURIComponent(input.question)}/archived`, { json: { archived: input.archived } }); },
  }),
  operation({
    name: 'questions_delete', title: 'Delete my own question', effect: 'delete', positional: 'question',
    description: 'Deletes a question the person added (questions_add) with its answer notes. It goes to the trash, where trash_restore brings it back; Prepped\'s library questions are archived with questions_archive instead.',
    input: { question: uuid('question') },
    async run(context, input) { return (await context.client()).request('DELETE', `/api/question-bank/${input.question}`); },
  }),
  operation({
    name: 'questions_review', title: 'Rate a practised answer', effect: 'write',
    description: 'Records how ready the person\'s answer is (1 needs work, 2 almost, 3 ready), which sets when the question comes back for review.',
    input: { question: z.string().min(1).max(100), rating: z.number().int().min(1).max(3) },
    async run(context, input) { return (await context.client()).request('POST', `/api/question-bank/${encodeURIComponent(input.question)}/review`, { json: { rating: input.rating } }); },
  }),
  operation({
    name: 'questions_spoken', title: 'Write the spoken answer', effect: 'paid', positional: 'question',
    description: 'Writes the person\'s answer as they would say it, from their notes for the question, with a model (spends credits; ask the person first). Parts left empty become one sentence in square brackets.',
    input: { question: z.string().min(1).max(100), model, language: language.optional().describe('Language of the spoken answer (default en)') },
    async run(context, input) { return (await context.client()).request('POST', `/api/question-bank/${encodeURIComponent(input.question)}/spoken`, { json: { model: input.model, ...(input.language ? { language: input.language } : {}) } }); },
  }),

  // Interview practice
  operation({
    name: 'practice_list', title: 'List practice runs', effect: 'read',
    description: 'The person\'s interview practice runs and their state.',
    input: {},
    async run(context) { return (await context.client()).request('GET', '/api/practice'); },
  }),
  operation({
    name: 'practice_get', title: 'Show a practice run', effect: 'read', positional: 'run',
    description: 'A practice run: its questions, the person\'s answers, feedback on each and the final report.',
    input: { run: uuid('practice run') },
    async run(context, input) { return (await context.client()).request('GET', `/api/practice/${input.run}`); },
  }),
  operation({
    name: 'practice_create', title: 'Create a practice run', effect: 'write',
    description: 'Creates an interview practice run, started and ready for answers: from question bank ids (questions), or from a meeting\'s expected and prepared questions (fromMeeting). fromMeeting for a meeting that is not prepared but has expected questions has a model read them first, which spends credits and needs the paid permission.',
    input: { title: z.string().min(1).max(160).optional().describe('Required with questions'), questions: z.array(z.string().min(1).max(100)).min(1).max(20).optional().describe('Question bank ids'),
      fromMeeting: uuid('meeting').optional(), model: model.describe('Model that gives feedback (a model id from whoami)'), language: language.optional().describe('Practice language (default en)'),
      resume: uuid('resume').optional(), jobDescription: z.string().max(8000).optional() },
    async run(context, input) {
      if (Boolean(input.questions) === Boolean(input.fromMeeting)) throw new PreppedError('Give either questions or fromMeeting.');
      const client = await context.client();
      const { run } = input.fromMeeting ? await client.request('POST', `/api/sessions/${input.fromMeeting}/practice`, { json: { model: input.model } })
        : await client.request('POST', '/api/practice', { json: { title: input.title ?? 'Practice', questionIds: input.questions, model: input.model, language: input.language ?? 'en',
          ...(input.resume ? { resumeId: input.resume } : {}), ...(input.jobDescription ? { jobDescription: input.jobDescription } : {}) } });
      return client.request('POST', `/api/practice/${run.id}/start`, { json: { revision: run.revision } });
    },
  }),
  operation({
    name: 'practice_answer', title: 'Answer a practice question', effect: 'write',
    description: 'Saves the person\'s typed answer to one question of a practice run.',
    input: { run: uuid('practice run'), question: z.string().min(1).max(100).describe('The question\'s id in the run'), text: z.string().max(12000) },
    async run(context, input) {
      const client = await context.client();
      const { run } = await client.request('GET', `/api/practice/${input.run}`);
      return client.request('PUT', `/api/practice/${input.run}/answers/${encodeURIComponent(input.question)}`, { json: { revision: run.revision, text: input.text, source: 'typed' } });
    },
  }),
  operation({
    name: 'practice_feedback', title: 'Get feedback on a practice answer', effect: 'paid',
    description: 'Reviews a saved practice answer for clarity, relevance and specificity, quoting the answer (spends credits; ask the person first).',
    input: { run: uuid('practice run'), question: z.string().min(1).max(100) },
    async run(context, input) {
      const client = await context.client();
      const { run } = await client.request('GET', `/api/practice/${input.run}`);
      return client.request('POST', `/api/practice/${input.run}/answers/${encodeURIComponent(input.question)}/feedback`, { json: { revision: run.revision } });
    },
  }),
  operation({
    name: 'practice_end', title: 'End a practice run', effect: 'write', positional: 'run',
    description: 'Ends a practice run and makes its report from the feedback given.',
    input: { run: uuid('practice run') },
    async run(context, input) {
      const client = await context.client();
      const { run } = await client.request('GET', `/api/practice/${input.run}`);
      return client.request('POST', `/api/practice/${input.run}/end`, { json: { revision: run.revision } });
    },
  }),
  operation({
    name: 'practice_delete', title: 'Delete a practice run', effect: 'delete', positional: 'run',
    description: 'Deletes a practice run with its answers and feedback. Confirm with the person first.',
    input: { run: uuid('practice run') },
    async run(context, input) { return (await context.client()).request('DELETE', `/api/practice/${input.run}`); },
  }),

  // The interview profile
  operation({
    name: 'profile_get', title: 'Show the interview profile', effect: 'read',
    description: 'The person\'s interview profile from all their rated interview answers (real interviews, mock interviews, practice): answer skills estimated 1–5 with their uncertainty and trend, how each question type and competency goes, recurring issues and strengths, and the advice: strengths and improvements, each citing the answers it rests on (evidence) and the professional sources it follows, what to say differently, a rewritten answer and questions to practise. Also whether one is being written, how many rated answers are new since, and the earlier profiles. With version, one earlier profile.',
    input: { version: uuid('profile').optional().describe('An earlier profile\'s id from history') },
    async run(context, input) { return (await context.client()).request('GET', input.version ? `/api/interview-profile/${input.version}` : '/api/interview-profile'); },
  }),
  operation({
    name: 'profile_refresh', title: 'Write the interview profile again', effect: 'paid',
    description: 'Writes the person\'s interview profile from their rated answers now (spends credits; ask the person first, with estimate true to show what it may cost). It needs at least four rated answers. It runs in the background: read it with profile_get until its state is done.',
    input: { model, estimate: z.boolean().optional().describe('Only say what it may cost at most'), language: z.string().max(20).optional().describe('Interface language of the profile (default the account\'s)') },
    async run(context, input) {
      const client = await context.client();
      if (input.estimate) return client.request('POST', '/api/interview-profile/estimate', { json: { model: input.model } });
      return client.request('POST', '/api/interview-profile', { json: { model: input.model, ...(input.language ? { locale: input.language } : {}) } });
    },
  }),
];

export const OPERATION_BY_NAME = new Map(OPERATIONS.map(item => [item.name, item]));
