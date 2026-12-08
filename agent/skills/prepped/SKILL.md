---
name: prepped
description: Set up and read the person's Prepped account (interview, meeting and presentation preparation) - create meetings and weekly or monthly repeating meetings, attach material from local files, add project folders, import resumes, prepare answers, read and search meeting records and notes, bring in meetings from other notes apps, work with the question bank and interview practice. Use when the person mentions Prepped, or asks to set up, schedule or prepare a meeting, interview, group meeting or presentation in it.
---

# Prepped

Prepped prepares people for interviews, meetings, presentations and media interviews from their material, and helps them live. You set things up in their account with the `prepped` command (or the same operations as MCP tools named `whoami`, `meetings_create`, `groups_create`, … when the Prepped MCP server is connected). Commands return JSON to a pipe. In an interactive terminal, `connect` displays a readable receipt. Use `connect --json` when parsing its response or `--text` to share the setup instructions. A failure prints `{"error": …}` on standard error with exit code 1.

## Before anything

1. Run `prepped whoami`. It shows the account, what the token may do (`read`, `write`, `paid`), the service (the desktop app on this computer, or the web), the available models, and this computer's time zone.
2. If a tool call reports a missing named connection, run the exact connect command in the error on this computer. For Antigravity that is `npx -y prepped@latest connect --name antigravity`. Show the person the approval code. If the result is `waiting`, run the same command after approval and retry the original call. Keep the existing MCP settings when they already name this connection. On first setup, add the returned `mcpServer` to the client's settings and reload its MCP server. An existing authorization survives package updates. Add `--url <address>` for a hosted connection or `--paid` when paid work is requested. Keep access keys out of chat.

3. `prepped <command> --help` lists a command's options. `prepped types` lists the six meeting types and every setup field (allowed values, limits).
4. Long or quoted input (Windows PowerShell quotes JSON differently): write it to a JSON file and pass `--input @file.json`; the file's keys are the option names in camelCase (`firstDate`, `timeZone`).

## Turning a request into Prepped

Choose the meeting's `preparationBy` and `preparationTiming` in `meetings_create`, `meetings_update` or `calendar_setup`. With `agent`, research the requested sources yourself and save the finished work with `material_add`. With `prepped`, use `scheduled` for the account schedule, `manual` to wait for an explicit start, or `now` for immediate preparation using credits. Keep the meeting manual while attaching sources, then select now. Follow `prep_wait` and its `nextTool` until the current material is ready. Attach missing material if requested. Use a supplied `recoveryTool` once for the authorized preparation, then resume waiting. Report a repeated failure or another blocker with its reason.

- Pick the meeting type: `interview` (a job interview of theirs, a recruiter call, a mock interview), `meeting` (team, lab or project meeting, 1:1, client or sales call), `presentation` (a talk, defense, demo or pitch they give), `media` (press or podcast), `research` (they interview users), `lecture` (a lecture, class or seminar they only listen to: Prepped transcribes, translates, and explains or suggests questions for the speaker when they ask), `pocket` (pocket hints: a dinner, a trade fair or a call where they cannot look things up; when the other person brings up a field, a company or a trend, a card shows its key point and one sentence to say; `about` is what the person does), `general`. Any other type shows the same cards beside its answers with `setup.pocketHints: true`.
- Fill the setup fields from what the person said and from their files: for a meeting `agenda`, `goals`, `decisions`, `myRole` (host, presenter, participant, observer); for an interview `company`, `role`, `field`, `round`, `interviewers`, `jobDescription`; for a presentation `title`, `audience`, `abstract`, `durationMinutes`; for media `outlet`, `hostOrGuests`, `topic`, `keyMessages`, `offLimitTopics`; for a lecture `title`, `speaker`, `topic` (and `translateInto` when they want it translated). What the meeting is for goes in `purpose`, who attends in `participants`, and requirements no field covers in `instructions`.
- Do not invent facts about the person. Leave a field empty when you do not know it.

## Choosing each option

Choose an option when the person's words or files support it, and leave the others to their defaults: `prepped types` gives every setup field with how to choose it, its default and an example, and `prepped <command> --help` does the same for each option. When an option would clearly change the meeting and nothing shows it (who presents which part of a shared talk, the round of an interview with no invitation), ask one short question before creating. After creating, list each choice and why, a line each, so the person can correct it.

What the person says or gives, and what it sets:

- A job posting → `jobDescription` from it, `company`, `role`, and `field` from the role (`software` for engineers, `data`, `product`, …).
- "Second round, technical" → `round: technical`; live coding on CoderPad → `coding`; "design a URL shortener" → `system-design`; a recruiter or intro call → `screening`.
- A resume file → `prepped resumes import <file>`, then write its content from the file with `prepped resumes update <id> --profile '{"basics":{…},"experience":[…],…}'` (the parts as `resumes get` shows them; answers read this content), or `resumes import --read` to have Prepped read it (paid); then `setup.resumeId` with its id. Without one, a new meeting takes the most recently changed resume.
- They report or present in the meeting → `myRole: presenter`; they run it → `host`; a 1:1 or a call where they mostly answer → `participant` (the default).
- Answer length comes from the person's words only: nothing said → `responseStyle.length: balanced`, for every meeting type; "short answers" → `concise`; "detailed" → `detailed`. Never lengthen answers because the person presents (a lab meeting with `detailed` gave 130 to 309 words an answer) or shorten them because it is a call (a recruiter call with `concise` and cues gave 6 to 40). "I'll read the answers out word for word" → `responseStyle.form: script`; "just keywords" → `cues`. An interview or a recruiter call → `form: plain`, `length: balanced`, `format: paragraphs`: open questions then get what the person did, used and measured, and factual ones stay short. Cues and bullets leave out what to say: cues only when the person asks for keyword cards, and never with `concise`.
- `--instructions` holds facts only: the graduation date, how to state work authorization, the experiences to stress, questions to ask. Words such as "concise" or "brief" there override `responseStyle`. A podcast or a friendly chat → `responseStyle.tone: conversational`; a committee or a board → `formal`.
- "Answer in Chinese" → `--language zh` (the answers' language); otherwise leave `auto`, which answers in the language of each question.
- Everyone speaks one language (an English podcast) → `setup.speechLanguage: en`; more than one, or not known → `auto` (the default).
- A phone on speaker beside the computer, or the same room → `setup.otherSide: nearby`.
- "Only when I press the button" → `--answers manual`; nearly every turn of the other side is a question for them (a rapid mock interview) → `every`; otherwise leave `judged`.
- "Confidential", "don't keep a record" → `--input '{"keepRecord":false}'`. A budget for the meeting ("no more than 100 credits") → `--limit-credits 100`.
- "Translate what they say into Chinese" → `prepped settings update --translation --translate-into zh` (a setting of this computer for every meeting; say that you turned it on).
- Prepare planned meetings by themselves → `prepped settings update --auto-prepare` (planned meetings with material prepare themselves while the credits cover it); `prep start` needs the paid permission and their yes after they have seen the credits `prep status` expects it to use.
- The meeting is in their calendar → `prepped calendar events`, then `prepped calendar setup <key>`, so the meeting follows the event and its call link; change its fields afterwards with `meetings update`.
- A talk given with others → `prepped talk outline` with each of their sections' `presenter`, the minutes adding up to `durationMinutes`.
- A large project folder → `prepped projects add` for its code and docs folders (such as `src`), leaving out data, outputs, dependencies and builds.
- A coding interview, a project demo, or a talk that switches to a live web page, where Prepped should see the screen → `--read-screen` on `meetings create` / `meetings update` (the meeting page's "Read the shared screen when this meeting starts"); it is a choice of this computer, and the overlay's Read screen button turns it on or off during the meeting.
- "Think before answering" → `--reasoning medium` (or `low`, `high`; `none` for no thinking, `default` back to the model's own) on `meetings create` / `meetings update`; leave it out otherwise.
- Leave `--model` and `--speed` out unless the person asks; Prepped chooses the model for the meeting type.

A weekly series takes the same choices: how the answers read for every meeting (`myRole`, `responseStyle`, `speechLanguage`) in `--setup`, and the answer language and switches as `--language`, `--answers`, `--keep-record`, `--limit-credits` on `groups create`, which its meetings carry on.

The report after creating, for example:

```text
Created "Northwind interview" on Thu 12 Nov, 11:00 (America/New_York):
- interview, round technical: you said "second round (technical)"
- field software: the role is Backend Engineer
- job description from jd.md; resume.md imported and used as your background
- answers when a turn needs one, record kept, no credit limit of its own: the defaults
Prepped prepares it by itself on this computer: keep Prepped running until it is done (closing its window is fine; quitting pauses it until you open Prepped again).
```

## Material from this computer

When the person points to files or folders ("用这个文件夹里的资料", "the slides in ./talk"), read them yourself first, then attach what matters:

- Attach local files with `--files <path>` on `meetings create` or `groups create`, or use `prepped material add --meeting <id> --files <path> --files <path>`. Use absolute paths. Documents can be PDF, DOCX, PPTX, TXT or Markdown. CSV, TSV, XLSX, JSON, JSONL, NDJSON, Parquet and TIFF are available for calculations during the meeting. Each upload can be up to 8 MiB. Each meeting or group holds up to 8 documents and 200,000 characters of extracted text. Add a project folder for additional files.
- Anything else (spreadsheets in other formats, notes scattered in chat): write the useful text into `--text "…" --text-name requirements.md`.
- Web pages and shared Google Docs: `--urls <address>`.
- A code project or a folder of work: `prepped projects add --meeting <id> --folder <absolute path>` (desktop app only), or `--github owner/name`. Prepped indexes it and only reads it; `prepped projects get <project>` shows whether it is ready and whether it was cut short (`truncated`), in which case add its important subfolders as their own projects; its overview and the AI coding tools' memory files come by size, and with `--full` by their text. `projects reindex` returns at once with `indexing`; `projects get` shows a new `indexedAt` when it is done. Status `copy`: another project of the meeting or group is the same repository and is read in its place (`sameAs`). `prepped projects update <project> --brief "…"` writes what the project is in the person's words, which answers read first; `--input '{"codingTools":[]}'` leaves the coding tools' memory and session records out (`null` follows the tools found again).
- Material on a group is read by every meeting of the group.

## Switches

- The person asks for a meeting to be translated: set `"translateInto": "auto"` in that meeting's or group's setup (meetings_create, meetings_update, groups_create, groups_update), which translates into the app's interface language; a language code such as `"ja"` only when the person names a language, `"none"` when they want none. The desktop app translates the meeting on whichever computer runs it; this computer's translation setting below may be on while the computer the person meets on has it off.
- The person asks for the live translation in general, another speech recognition, hiding from screen sharing or meeting detection: `prepped settings update --translation --translate-into zh` (and the others; `prepped settings get` shows them under the same names). They are the desktop app's settings on this computer and change at once; a switch turned off is given as JSON (`--input '{"translation":false}'`). `--answer-wait quick|balanced|patient` sets how long the other side's pause lasts before an answer.
- A meeting's own switches: `--answers every|judged|manual`, `--keep-record`, `--limit-credits <n>`, `--speed standard|ultrafast` on `meetings create` / `meetings update`; how the answers read (length, tone, format) is `setup.responseStyle` (`prepped types`). A series' shared memory: `--memory` on `groups create` / `groups update` (`--input '{"memory":false}'` turns it off).
- Whatever you set reads back under the same names: `settings get`, `meetings get`, `groups get`, `talk get`, `projects get`, `material get` (a document's text), `questions get`.
- The person does not need to open Prepped for you to set things up: when the desktop app is closed, the first command starts it in the background (only its icon appears, in the taskbar's notification area on Windows or the menu bar on macOS); wait for that answer.
- A result with `tellThePerson` explains when Prepped started in the background and where it prepares the meeting. In the desktop app it runs on this computer and needs Prepped to keep running until it finishes. Closing the window is fine. Quitting pauses preparation until Prepped opens again. On the web it runs online. Pass each point on in your reply in the person's language, once per reply. `prepped prep status <meeting>` shows how far it is.
- A presentation or defense can be rehearsed in the app before it starts (Rehearse, beside Activate meeting); `prepped meetings get` lists its rehearsals.

## Weekly or monthly meetings

A repeating meeting is a session group with a repeat rule. Prepped makes each next meeting by itself.

```bash
prepped groups create --name "Lab meeting" --type meeting \
  --setup '{"agenda":"Each person reports progress; then paper discussion","myRole":"presenter","goals":"Get feedback on the experiment plan","responseStyle":{"length":"balanced"}}' \
  --repeat weekly --days fri --time 14:00 --minutes 60 --language zh \
  --purpose "Weekly lab meeting with Prof. Li's group" --participants "Prof. Li" --participants "Wang Fang" \
  --instructions "Name the dataset and the number of runs behind each result" \
  --files /Users/me/lab/plan.md
```

- `--time` is local time in `--time-zone` (default: this computer's, from `whoami`). Without `--first-date`, the first meeting is the next chosen day whose time has not passed. Monthly series need `--first-date` (they fall on that weekday of the month).
- The answer shows the group, its next meeting times (`schedule.next`) and the first meeting. Tell the person the date and time of the first meeting.
- Change later with `prepped groups update <group> …` (`--repeat none` stops the series).
- For a single date's type, read `groups_get` → `schedule.occurrences`. Call `occurrences_update` with the group, the occurrence's `start` (Prepped rule) or `key` (imported calendar), and its new `type`. Send JSON `null` as the type to inherit the group default again. Use `groups_update` to change the default for the series.
- To change the next meeting's purpose, instructions or material, take its ID from `prepped groups get <group>` → `nextMeeting` and use `prepped meetings update <meeting> …`. A meeting made separately can join the group with `meetings update <meeting> --group <group>`.

## One meeting

```bash
prepped meetings create --title "Design review" --type meeting --start 2026-11-06T14:00 \
  --purpose "Review the new onboarding flow" --setup '{"agenda":"…","myRole":"presenter"}' --files /abs/path/spec.pdf
```

From the person's calendar: `prepped calendar events`, then `prepped calendar setup <event key>` (`--keep-series` for a repeating event).

## A talk or a defense

A presentation meeting has its own slides, the person's draft script and an outline. When the meeting is activated, Prepped writes what to say on each slide; during the talk the desktop app looks at the screen each time the slide changes and shows what to say on that slide, fitted to what was said, the time left and the questions asked.

```bash
prepped meetings create --title "Thesis defense" --type presentation --start 2026-11-12T10:00 \
  --setup '{"title":"Adaptive retrieval for meeting answers","audience":"Thesis committee","abstract":"…","durationMinutes":20}'
prepped talk slides --meeting <id> --file /abs/path/defense.pptx            # .pptx or .pdf, up to 80 MB
prepped talk script --meeting <id> --file /abs/path/draft-script.md         # or --text "…"; a reference, its wording is fitted later
prepped projects add --meeting <id> --github owner/repo                     # the code or work the talk presents (or --folder)
prepped talk draft <id>                                                     # paid: drafts the outline from slides and script, saved
prepped talk get <id>                                                       # sections with their slides and minutes
```

- Instead of `talk draft`, write the outline yourself with `prepped talk outline --meeting <id> --input @outline.json` (`{"sections":[{"title":"…","points":["…"],"minutes":3,"fromSlide":1,"toSlide":4}, …]}`): sections in order, taking the slides in order, minutes adding up to `durationMinutes`.
- `prepped talk write <id> --estimate` says what writing what to say in each section costs; `prepped talk write <id>` (paid, after the person's yes) writes it before the meeting, and `prepped talk get <id> --said` shows it so you and the person can check it. Activating the meeting then writes only the sections changed since.
- `prepped talk follow --meeting <id> --follow off` stops the desktop app from reading the screen during the talk.
- Prepare the likely questions as for any meeting (`prep start`, paid).

## Preparation and money

- Planned meetings with material are prepared by themselves (see `tellThePerson` above for what to tell the person), on the computer that has the meeting's project folders, else on the one it was made on. `prepped prep status <meeting>` shows the state; `automatic.preparedOn` names the computer that prepares it.
- `prep start`, `talk write`, `resumes import --read`, `questions spoken` and `practice feedback` spend the person's credits. Before running one, tell the person what it does and the credits it is expected to use (for `prep start`, `estimate.credits` of `prep status`, such as 20; for `talk write`, `estimate.credits` of `talk write --estimate`), and wait for their yes. A token without the `paid` permission is refused; tell them to create one with it if they want this.

## Reading back

- `prepped meetings computers <meeting>` shows each computer's online, open, listening and answering roles. At the person's request, use `--action update --computer <id> --open`, then `--listening` or `--answering` in a separate update. Several desktops can listen. One writes the answers. To stop listening, pass `--input '{"action":"update","computer":"<id>","listening":false}'`.
- `prepped settings get` shows this desktop's folder sharing and overlay appearance and the account's quick actions. For example, `prepped settings update --overlay '{"layout":"list","preset":"glass","size":"large","opacity":0.85}'`.

- `prepped meetings list --status completed`, `prepped meetings record <meeting>` (transcript, questions, answers and notes; `--format markdown` for one text). `meetings list --from now --sort start` lists the meetings still to come, soonest first; `--from 2026-11-02 --to 2026-11-09` a week; `--participant Dana` the meetings with a person.

## After meetings

- `prepped meetings search --query "pricing decision"` finds words across every meeting's record: titles, participants, what was said (with who said it and the minute), notes, questions and answers. Each meeting comes with up to three excerpts, the words in `**bold**`. To answer "what did we decide about pricing?", search its key words, read the meetings that matter with `meetings record`, and answer with each fact's source: the meeting's title, its date and the minute. Time words go in the query as the person said them (`--query "pricing last week"`, `--query "上周 定价"`): the result's `span` says which days were searched.
- `prepped meetings record <meeting> --format text` gives the transcript as the meeting page exports it, to paste elsewhere; `--format markdown` adds the notes and the questions and answers; `--format docx --output <folder>` saves the Word document.
- `prepped meetings notes <meeting>` reads a meeting's notes; `--write` has Prepped write them when there are none (free for an ended meeting; a live meeting's are paid). They take a minute or so: read them again afterwards. To rewrite them as the person asks ("shorter", "for the client"), read the record, write them yourself, and give them with `--markdown`.
- `prepped meetings recordings <meeting>` lists its recordings (kept by the desktop app with Settings › Meeting records on); `--save all --output <folder>` copies them here.
- Meetings held elsewhere come in with `prepped meetings import --input @meetings.json`: `{"meetings":[{"title":"Weekly sync","start":"2026-11-03T10:00","file":"C:/Users/me/Downloads/sync.vtt","participants":["Dana"],"writeNotes":true}]}`. The transcript is a file (`.vtt`, `.srt`, `.txt`, `.md`), its text, or `lines` (`speaker`, `me`, `startSeconds`, `text`); the other app's own summary goes in `notes`. The same meeting (title and start) comes in once.
- Names and terms speech recognition should spell right in every meeting: `prepped settings get` shows `customWords`; `prepped settings update --custom-words "Kubernetes" --custom-words "Dana Whitfield"` replaces the list, so give it whole.
- Pocket hints in general (fewer or more cards, their language, topics never to show): `prepped settings update --input '{"pocketHints":{"frequency":"fewer","skip":"football, crypto"}}'`; only the fields given change, and `skip` replaces its list, so read it with `settings get` and give it whole.
- Resumes: `prepped resumes list`, `resumes import <file>`, `resumes export <id> --format pdf`.
- Question bank and practice: `prepped questions search --query "…"`, `questions answer <id> --frame star --parts '{"situation":"…"}'`, `practice create --questions <id> --model <model>`.

## Care

- Deleting (`meetings delete`, `groups delete`, `resumes delete`, …) cannot be undone: confirm first.
- A live meeting (listening, answering) runs in the Prepped app, not through these commands.
- After setting something up, say what you created with its date and time in the person's time zone.
