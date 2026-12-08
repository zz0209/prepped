import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { version } from '../package.json';
import { Client, failure } from './client.js';
import { resolveTarget } from './config.js';
import { IMAGES, OPERATIONS, perform, type Context, type Operation, type ResultImage } from './operations.js';

// The MCP server (`prepped mcp`): every operation of src/operations.ts as a tool, for Claude Code, Codex, Cursor,
// Antigravity and any other MCP client. It signs in with the connection PREPPED_CONNECTION names (prepped connect, or the
// desktop app's Connect), with PREPPED_TOKEN and PREPPED_URL or PREPPED_DESKTOP=1 from the client's settings, or as
// `prepped login` saved (src/config.ts resolveTarget).

const INSTRUCTIONS = `Prepped prepares people for interviews, meetings, presentations and media interviews, helps them live, and keeps each meeting's record. These tools set up the person's Prepped account (meetings, session groups including weekly or monthly repeating meetings, material, project folders, resumes, the question bank and practice) and read what happened in their meetings: transcripts, notes and answers, searched across meetings.
- Minimize tool calls (to avoid repetitive permission prompts for the user):
  - Keep the configured connection name across updates. If its authorization file is missing, run the exact named connect command in the error yourself, show the approval code, then retry the original operation.
  - Choose preparationBy (prepped or agent) and preparationTiming (scheduled, manual or now) on the meeting. For agent preparation, read and index the requested sources, write the preparation yourself and attach it using material_add. For immediate Prepped preparation, attach all requested material first (use manual while assembling it), select now, and call prep_wait until it reports ready for the current material or a specific blocker. A saved meeting or a running job is not a completed preparation.
  - If monitoring returns recoveryTool for a recoverable model response, use it once for the authorized preparation and resume waiting. If it fails again, report the reason and the saved progress.
  - Do NOT call whoami first for ordinary lookups; call whoami only when you actually need the account's available models, token permissions, or time zone.
  - To find and summarize any meeting (including "today's meeting" or a resumed multi-day project meeting), call meetings_read ONCE: it finds the right meeting, detects recording runs, and returns notes plus the latest resumed run's transcript and messages in a single read-only call (no need to chain meetings_list + meetings_get + meetings_record + meetings_notes).
  - When setting up or updating a meeting with documents, pass purpose, participants, instructions, setup, and files/urls/text together in one meetings_create, meetings_update, or calendar_setup call instead of calling material_add repeatedly.
- Privacy boundaries: meetings and groups can be marked full, summary_only (raw transcript/documents withheld), or hidden (completely invisible to agents), and tokens may be scoped to specific groups/types or local-only. Respect privacy errors; agents may tighten agentAccess (e.g. mark a meeting confidential/hidden when asked) but can never relax it.
- Turn the person's request into a meeting type (types lists every type's setup fields) and fill the fields from what they said and the files they point to. Read those files yourself, then attach the ones that matter with material_add or the files field (PDF, DOCX, TXT, Markdown, CSV, JSON; up to 8 documents for a meeting or a group). Use absolute paths. A folder or repository of code and results goes in whole with projects_add, which Prepped indexes and searches during the meeting; give a large folder's important subfolders as their own projects (its code and docs, leaving out data, outputs, dependencies and builds).
- Choosing options: every field of types and every tool input says how to choose it, its default and an example. Choose a value when the person's words or files support it, and leave the rest to their defaults. When an option would clearly change the meeting and nothing shows it (who presents which part of a shared talk, the round of an interview with no invitation), ask one short question before creating. Afterwards list each choice you made and why, in a line each, so the person can correct it.
- How long answers are comes from the person's words only: responseStyle length balanced for every meeting type when they say nothing about it, concise only when they ask for short answers, detailed only when they ask for detailed ones. Never lengthen answers because the person presents or shorten them because it is an interview or a call. With nothing said about the answers, form plain and format paragraphs.
- Where things go: the answer language in language (a code such as zh for "answer in Chinese", auto otherwise), how answers read in setup.responseStyle (length, tone, form: script when the person reads answers aloud), the spoken language in setup.speechLanguage, a phone on speaker or the same room in setup.otherSide nearby (a presentation's default; computer for a talk given in a video call), the person's resume in setup.resumeId (a resume file they give: resumes_import it, then write its content from the file with resumes_update, which answers read; resumes_import with read has a model do it, paid). instructions hold facts only (dates, work authorization, what to stress); words about length or style there override responseStyle. Leave model and speed out unless the person asks. A meeting in their calendar (calendar_events) is made with calendar_setup, so it follows the event and its call link; change its fields afterwards with meetings_update.
- For a team presentation, set setup.teamPresentation=true, setup.mySlides to the numbers the person presents (e.g. [2,3,4,7]), and setup.teammateAudio to microphone (in the room), system (on the call), or both. The remaining pages belong to teammates. meetings_get reads these fields and meetings_update changes any field independently. Use talk_outline to name section presenters when known.
- Reading the shared screen during a meeting (a coding interview, a demo of a project, a talk that switches to a live web page) is this computer's choice: readScreen in meetings_create or meetings_update sets it for the desktop app here, as the meeting page's "Read the shared screen when this meeting starts" does; the overlay's Read screen button turns it on and off during the meeting.
- A weekly or monthly meeting uses groups_create with repeat, days and time in timeZone. Set its usual type with groups_update. To change one occurrence, use groups_get schedule.occurrences and pass its calendar key or its Prepped repeat start, plus type, to occurrences_update. Set type to null to restore the default. Prepare the next meeting's other fields with meetings_update using groups_get nextMeeting.
- How long a meeting's model thinks before each answer is its reasoning (meetings_create, meetings_update; a series carries it on): leave it at default unless the person asks for more or less thinking.
- A talk or a defense is a presentation meeting: put its title, audience, abstract and length in minutes (durationMinutes) in setup; give its slides with talk_slides (.pptx or .pdf) and the person's draft script with talk_script; when others present parts of it, name each of their sections' presenter in talk_outline; add the code or work it presents with projects_add (a folder, or a GitHub repository) and other papers with material_add. Then draft the outline with talk_draft (paid) or write it with talk_outline, each section with its slides and minutes. When the meeting is activated, Prepped writes what to say on each slide; talk_write (paid) writes it before the meeting, so you and the person can check it with talk_get said true. During the talk the desktop app follows the slides on screen.
- Rehearsals of a presentation are held in the app (meetings_get lists them). After one, talk_rehearsal shows it slide by slide against the script it showed and takes the person's notes; talk_revise (paid) writes the next version from it, in their own words, to read word for word. talk_versions lists every version, gives one's text or saves it as Word or PDF, and talk_restore brings an earlier one back.
- A person who brings a finished script to read out (speaker notes with a heading for each slide) wants setup.scriptUse verbatim: their words are shown as written, slide by slide, with no model and no credits, and the outline comes from the script's headings; do not rewrite their script into outline points. A rough draft keeps scriptUse draft. setup.teleprompter picks how the overlay shows the words: paragraph (the default), or a teleprompter for reading word for word, large (one line) or lines (a few lines). Ask the person only what their words and files leave open, in one short message with at most three questions, each with the option you suggest; when they are unsure how a style looks, call talk_previews and show them its pictures before they choose.
- Project tools return a project's state, brief and the sizes of its overview and memory files; projects_get with full true gives their text. projects_update codingTools chooses which AI coding tools' memory and session records Prepped reads with a project ([] for none).
- Tools marked paid spend the person's credits: for a preparation show the credits prep_status expects it to use (estimate.credits), for writing a talk ahead or its next script version those talk_write or talk_revise with estimate true expects, and get the person's agreement first.
- Live translation for a meeting: set translateInto in the meeting's or group's setup with meetings_create, meetings_update, groups_create or groups_update. "auto" translates into the app's interface language on the computer that runs the meeting; use a language code when the person names that language, or "none" for no translation.
- Switches: settings_update turns the live translation and its language, speech recognition, hiding from screen sharing and meeting detection in the desktop app on this computer, automatic preparation and how long the other side's pause lasts before an answer; a meeting's own (when to answer, keeping its record, its spending limit, the provider's speed) are in meetings_create and meetings_update, for a series in groups_create and groups_update (which give them to its meetings with the answer language), and a series' shared memory in groups_create and groups_update. A presentation or defense can be rehearsed in the app beforehand; meetings_get lists its rehearsals.
- After meetings: meetings_search finds words across every meeting's record (what was said, the notes, the answers); meetings_record reads one meeting's transcript and answers, meetings_notes its notes (write true has Prepped write them, free once it ended), meetings_review the debrief of a meeting the person led as interviewer, researcher or host, meetings_recordings its audio files. To answer a question across meetings, search with its key words, read the meetings that matter, and give each fact's source: the meeting's title and date and the minute it was said. meetings_list with from, to, participant and sort start lists the meetings of a span of time or with a person. Meetings held elsewhere (another notes app's transcripts, a Zoom or Teams transcript, captions) come in with meetings_import. Names and terms that speech recognition should spell right in every meeting go in settings_update customWords.
- What a tool sets, its _get tool reads back under the same names: settings_get, meetings_get, groups_get, talk_get, projects_get, material_get (a document's text), questions_get.
- Read meetings_computers before changing a live desktop's role. Only open, listen on or move answering to another computer when the person asks. Open it first, then set listening to true for another listener or answering to true for the sole answerer. Read-only keys can get the list.
- settings_get and settings_update also control this computer's folder sharing (searchForOtherComputers) and overlay appearance, and the account's quickActions and translateButton.
- When Prepped is selected to prepare, the desktop service runs in the background on the computer that holds the project's folders. Hosted preparation runs online. prep_status shows where it runs.
- A result with tellThePerson holds what the person has to know (that Prepped was started, where the preparation runs and that Prepped has to keep running for it): pass each of its points on in your reply, in the person's language (once in a reply, however many results carried it). Do not leave them out or fold them into something vaguer.
- Deleting a meeting, a document, a resume, a group or a question of the person's own moves it to the Trash for 30 days (trash_list, trash_restore); other deletions cannot be undone. Confirm first either way. A connection deletes at most 30 items an hour and 100 a day; deleting for good, emptying the Trash and deleting the account are the person's, in Prepped.`;

/** The MCP client that started the server, as the token's "last used by" in Settings names it. */
export function peerAgent(server: McpServer, program: string): string {
  const peer = server.server.getClientVersion();
  return `${program}/${version}${peer ? ` (${peer.name}${peer.version ? ` ${peer.version}` : ''})` : ''}`;
}

/** Each operation as a tool of `server`; this MCP server's and Prepped's online one's (server/mcp-remote.ts). */
export function registerOperations(server: McpServer, operations: readonly Operation[], context: Context): void {
  for (const operation of operations) {
    server.registerTool(operation.name, {
      title: operation.title,
      description: operation.effect === 'paid' ? `${operation.description} [Paid: spends credits.]` : operation.description,
      inputSchema: operation.input,
      annotations: { title: operation.title, readOnlyHint: operation.effect === 'read', destructiveHint: operation.effect === 'delete', idempotentHint: operation.effect === 'read', openWorldHint: false },
    }, async (args: unknown) => {
      try {
        const result = await perform(operation, context, args);
        const images = (result as { [IMAGES]?: ResultImage[] } | null)?.[IMAGES] ?? [];
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }, ...images.map(image => ({ type: 'image' as const, data: image.data, mimeType: image.mimeType }))] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: JSON.stringify(failure(error), null, 2) }] };
      }
    });
  }
}

export function createMcpServer(context: Omit<Context, 'client'>): McpServer {
  const server = new McpServer({ name: 'prepped', title: 'Prepped', version }, { instructions: INSTRUCTIONS });
  const client = async () => {
    const made = new Client(await resolveTarget());
    made.userAgent = peerAgent(server, 'prepped-mcp');
    return made;
  };
  registerOperations(server, OPERATIONS, { ...context, client });
  return server;
}

/** Serves the tools over standard input and output until the client closes them. */
export async function serveMcp(transport: Transport = new StdioServerTransport()): Promise<void> {
  const server = createMcpServer({ cwd: process.cwd(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, now: () => new Date() });
  await server.connect(transport);
}
