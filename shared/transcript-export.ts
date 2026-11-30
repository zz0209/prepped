// A meeting's transcript as a file to keep or send (src/TranscriptShare.tsx): plain text with a time and a speaker on
// every turn, for pasting into an AI tool or a chat, and a Word document for reading and sending. The page builds both
// from the transcript it already shows, in the same blocks of each speaker's continuous speech
// (shared/transcript-blocks.ts), so a meeting that keeps no history exports the same way while it exists. The words of
// the interface come translated in `ExportWords`; the transcript's own text is never changed.

/** One block of the transcript: when its first piece was saved, who spoke (named in the interface language), whether it is the person's own microphone, and what was said. */
export type ExportLine = { at: string; speaker: string; mine: boolean; text: string };
export type TranscriptExport = { title: string; startedAt: string | null; endedAt: string | null; participants: string[]; lines: ExportLine[] };
/** The interface's language and its words for the export, and the time zone whose clock the times show. */
export type ExportWords = { locale: string; timeZone: string; transcript: string; participants: string };
export const EXPORT_FORMATS = ['txt', 'docx'] as const;
export type ExportFormat = typeof EXPORT_FORMATS[number];
export const EXPORT_TYPES: Record<ExportFormat, string> = {
  txt: 'text/plain',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

/** A line with text, as it is written: its time and day in the export's time zone. */
export type ExportTurn = { at: Date; day: string; time: string; speaker: string; mine: boolean; text: string };
/** The turns and the heading of one export, worked out once for every format. */
export type PreparedExport = { data: TranscriptExport; words: ExportWords; turns: ExportTurn[]; start: Date; when: string; participants: string | null };

function clock(date: Date, timeZone: string, seconds = true) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)!.value;
  return seconds ? `${part('hour')}:${part('minute')}:${part('second')}` : `${part('hour')}:${part('minute')}`;
}
const dayKey = (date: Date, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
const longDate = (date: Date, words: ExportWords) => new Intl.DateTimeFormat(words.locale, { timeZone: words.timeZone, dateStyle: 'long' }).format(date);
export const fullDate = (date: Date, words: ExportWords) => new Intl.DateTimeFormat(words.locale, { timeZone: words.timeZone, dateStyle: 'full' }).format(date);
const zoneName = (date: Date, words: ExportWords) => new Intl.DateTimeFormat(words.locale, { timeZone: words.timeZone, timeZoneName: 'short' }).formatToParts(date).find(item => item.type === 'timeZoneName')!.value;
/** The colon after a speaker's name: full width in Chinese and Japanese. */
export const speakerColon = (locale: string) => /^(zh|ja)/.test(locale) ? '：' : ': ';

export function exportTurns(lines: ExportLine[], timeZone: string): ExportTurn[] {
  const turns = lines.filter(line => line.text.trim()).map(line => {
    const at = new Date(line.at);
    if (Number.isNaN(at.getTime())) throw new Error(`Transcript line time is not a date: ${line.at}`);
    return { at, day: dayKey(at, timeZone), time: clock(at, timeZone), speaker: line.speaker, mine: line.mine, text: line.text.trim() };
  });
  if (!turns.length) throw new Error('A transcript export needs at least one line with text');
  return turns;
}

/** The turns, and the lines under the title: when the meeting took place, and who took part when the meeting names them. */
export function prepareExport(data: TranscriptExport, words: ExportWords): PreparedExport {
  const turns = exportTurns(data.lines, words.timeZone);
  const times = [data.startedAt, data.endedAt].filter((value): value is string => Boolean(value)).map(value => new Date(value).getTime());
  const start = new Date(Math.min(...times, turns[0].at.getTime()));
  const end = new Date(Math.max(...times, ...turns.map(turn => turn.at.getTime())));
  const zone = zoneName(start, words);
  const when = dayKey(start, words.timeZone) === dayKey(end, words.timeZone)
    ? `${longDate(start, words)} ${clock(start, words.timeZone, false)}–${clock(end, words.timeZone, false)} ${zone}`
    : `${longDate(start, words)} ${clock(start, words.timeZone, false)} – ${longDate(end, words)} ${clock(end, words.timeZone, false)} ${zone}`;
  const names = data.participants.map(name => name.trim()).filter(Boolean);
  const participants = names.length ? `${words.participants}${speakerColon(words.locale)}${new Intl.ListFormat(words.locale, { type: 'conjunction' }).format(names)}` : null;
  return { data, words, turns, start, when, participants };
}

/** The transcript as plain text with line feeds, as it is copied. */
export function transcriptText(prepared: PreparedExport): string {
  const { data, words, turns } = prepared;
  const out = [data.title, prepared.when, ...(prepared.participants ? [prepared.participants] : [])];
  let day = turns[0].day;
  for (const turn of turns) {
    if (turn.day !== day) { out.push('', fullDate(turn.at, words)); day = turn.day; }
    out.push('', `[${turn.time}] ${turn.speaker}${speakerColon(words.locale)}${turn.text}`);
  }
  return `${out.join('\n')}\n`;
}

/** The plain-text file: UTF-8 with a byte order mark and Windows line ends, so Notepad and chat previews read Chinese correctly. */
export function transcriptTextFile(prepared: PreparedExport): Uint8Array {
  return new TextEncoder().encode(`﻿${transcriptText(prepared).replace(/\n/g, '\r\n')}`);
}

// Speakers keep one colour through the document; the person's own microphone has its own.
const SPEAKER_COLOURS = ['B45309', '047857', '7C3AED', 'BE123C', '0E7490', '4D7C0F', '9D174D'];
const MINE_COLOUR = '1D4ED8';
// Word's own East Asian fallback follows each reader's system; the interface language names a common font where it is known.
const EAST_ASIAN_FONTS: Record<string, string> = { zh: 'Microsoft YaHei', ja: 'Yu Gothic', ko: 'Malgun Gothic' };

export async function transcriptDocx(prepared: PreparedExport): Promise<Uint8Array> {
  const { data, words, turns } = prepared;
  const { Document, HeadingLevel, Packer, Paragraph, TextRun } = await import('docx');
  const eastAsia = EAST_ASIAN_FONTS[words.locale.slice(0, 2)];
  const colours = new Map<string, string>();
  const colourOf = (turn: ExportTurn) => {
    if (turn.mine) return MINE_COLOUR;
    if (!colours.has(turn.speaker)) colours.set(turn.speaker, SPEAKER_COLOURS[colours.size % SPEAKER_COLOURS.length]);
    return colours.get(turn.speaker)!;
  };
  const muted = (text: string) => new Paragraph({ spacing: { after: 60 }, children: [new TextRun({ text, color: '667085', size: 20 })] });
  const children = [
    new Paragraph({ heading: HeadingLevel.TITLE, spacing: { after: 120 }, children: [new TextRun({ text: data.title, bold: true, size: 36, color: '111827' })] }),
    muted(prepared.when),
    ...(prepared.participants ? [muted(prepared.participants)] : []),
  ];
  let day = turns[0].day;
  for (const turn of turns) {
    if (turn.day !== day) {
      children.push(new Paragraph({ heading: HeadingLevel.HEADING_2, spacing: { before: 360, after: 120 }, children: [new TextRun({ text: fullDate(turn.at, words), bold: true, size: 24, color: '344054' })] }));
      day = turn.day;
    }
    children.push(new Paragraph({ keepNext: true, spacing: { before: 240, after: 40 }, children: [
      new TextRun({ text: turn.speaker, bold: true, color: colourOf(turn) }),
      new TextRun({ text: `  ${turn.time}`, color: '98A2B3', size: 18 }),
    ] }));
    children.push(new Paragraph({ spacing: { after: 60, line: 300 }, children: [new TextRun({ text: turn.text })] }));
  }
  const document = new Document({
    title: `${data.title} · ${words.transcript}`, creator: 'Prepped', description: prepared.when,
    styles: { default: { document: { run: { size: 22, color: '1F2937', font: { ascii: 'Calibri', hAnsi: 'Calibri', cs: 'Calibri', ...(eastAsia ? { eastAsia } : {}) } } } } },
    sections: [{ properties: { page: { margin: { top: 1080, bottom: 1080, left: 1200, right: 1200 } } }, children }],
  });
  return Packer.pack(document, 'uint8array');
}

/** "<meeting> <Transcript> <date>.<format>", without the characters a file name cannot hold. */
export function exportFileName(prepared: PreparedExport, format: ExportFormat): string {
  const title = prepared.data.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80).trim();
  return `${[title, prepared.words.transcript, dayKey(prepared.start, prepared.words.timeZone)].filter(Boolean).join(' ')}.${format}`;
}
