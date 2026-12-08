# prepped

Connect [Prepped](https://ai-overlay-alpha.fly.dev) to the coding tool you already use (Claude Code, Codex, Cursor, Antigravity, Gemini CLI or any other MCP client), then ask it things like:

> Set up a weekly lab meeting in Prepped, Fridays at 2 pm. I'm presenting the experiment results; the plan is in ./lab/plan.md.

The tool reads the file, picks the meeting type and its fields, and creates the series in your Prepped account with its agenda, people and material.

`prepped` is an MCP server and a command line. It works with your account through the Prepped desktop app on the same computer, or through Prepped on the web, using a key you allow in Prepped.

## Connect

**First connection on the desktop.** In Prepped, open **Settings › Connections** and click **Connect** next to your tool. Reload its MCP server list to see Prepped. The desktop app supplies the runtime and keeps the authorization across updates.

If Antigravity reports a missing `antigravity.json`, have it run `npx -y prepped@latest connect --name antigravity` on the same computer. Approve the displayed code in Prepped. Antigravity can then retry the original call using its existing MCP settings.

**Any other agent.** Ask it to run:

```bash
npx -y prepped@latest connect
```

Prepped shows the request with the tool's name and a code. Check that the code matches and click **Allow**. The command then prints the MCP server entry to add (`npx -y prepped@latest mcp --connection <name>`) and how Claude Code, Codex, Cursor and Antigravity add it. If it prints `"status": "waiting"`, allow the request and run the same command again; it continues the same request. For Prepped on the web, add `--url https://<your Prepped address>`. This needs Node.js 20 or later.

The `@latest` entry checks for the current published package when your tool starts its MCP connection. Existing connections and access keys stay in place. Restart the MCP connection or open a new tool session to use an update; an ongoing session continues uninterrupted. Connections added by the Prepped desktop app use its bundled MCP server and update with the app.

For an existing npm-based MCP entry, change the package argument from `prepped` or `prepped@<version>` to `prepped@latest`. Keep its `--connection` argument, environment variables and other server settings. The existing authorization continues to work.

When the desktop app is closed, the first request starts it in the background. Only its icon appears in the tray or menu bar.

**AI apps on the web and phone (Claude, ChatGPT, Coze, Kimi, Cherry Studio and others).** Prepped online is an MCP server too, at `https://ai-overlay-alpha.fly.dev/mcp` (Streamable HTTP). Add it as a custom connector or remote MCP server. The app sends you to Prepped to sign in and allow it, with OAuth. An app that only takes a request header can use an access key from **Settings › Connections**: `Authorization: Bearer prepped_…`. Online, files come from links and text, and project folders are added in the desktop app.

## What your tool can do

- Create, change, copy and delete meetings; read the transcript, questions and answers of a past one. A pocket hints meeting (a dinner, a trade fair, a call) shows a card with a key point and a sentence to say when the other person brings up a field, a company or a trend; any other meeting can show the same cards beside its answers.
- Set up weekly or monthly meetings with a default type, shared material and shared memory. Change a single occurrence to a presentation or lecture, even before its meeting is created.
- Attach documents (PDF, DOCX, PPTX, TXT, Markdown), data files (CSV, TSV, XLSX, JSON, JSONL, NDJSON, Parquet, TIFF), web pages and notes. Prepped can calculate from the original data during a meeting. You can also add project folders and Git repositories for search.
- Start, pause and check a meeting's preparation, and read the questions and answers it prepared.
- Give a talk or a defense its slides, draft script and outline.
- Set up meetings from calendar events, manage resumes, the question bank and interview practice.
- Turn the settings people change most: live translation and its language, speech recognition, automatic preparation, how long to wait before answering, how often pocket hints come.

Anything it sets, it can read back with the matching `_get` tool under the same names. `prepped --help` lists every operation.

It cannot sign in, pay, change your password or keys, or run a live meeting. Those stay in the app. Paid work, such as preparing a meeting, needs **Can spend credits** turned on for that tool in **Settings › Connections**, and the tool is told to ask you first.

## Where the key is kept

Each tool has its own connection in a file only you can read: `%APPDATA%\prepped\connections\<name>.json` on Windows, `~/.config/prepped/connections/<name>.json` on macOS and Linux. The tool's MCP settings name the connection, not the key. Prepped keeps only a hash of the key. Disconnect a tool in **Settings › Connections** at any time, or run `prepped disconnect --name <name>`.

## Command line

```bash
npm install -g prepped
prepped whoami
prepped groups create --name "Lab meeting" --type meeting --repeat weekly --days fri --time 14:00 --files ./lab/plan.md
prepped groups get <group-id>
prepped occurrences update <group-id> --start <scheduled-ISO-time> --type presentation
prepped meetings list --status planned
prepped --help
```

`prepped connect` shows a readable receipt in a terminal. Use `--text` to copy the receipt into a message or `--json` for structured output. Piping connect's output keeps JSON by default. A failure prints `{"error": …, "code": …}` on standard error and exits with 1. `prepped skill install` adds a Claude Code skill; `prepped skill agents-md` prints a section for a project's `AGENTS.md`.

## License

MIT. The Prepped name and logo are not covered by the license.
