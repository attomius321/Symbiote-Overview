# Symbiote Overview

A local page that shows what your Claude Code sessions use, in tokens and dollars, per session and
per day, and that starts agent terminals.

- **Usage**: reads Claude Code's own session logs and adds up each reply's tokens: uncached input,
  output, cache writes (5-minute and 1-hour) and cache reads. It prices them with Claude API rates.
  Totals are kept in `~/.symbiote-overview`, so they stay after Claude Code deletes old logs.
- **Terminals**: start Claude Code or Codex in a folder, in a tab at the bottom of the page. **Pop out**
  moves a tab to its own window. **↗** opens a separate Windows Terminal window instead. **Resume**
  on a session reopens it with `claude --resume`.

It runs on WSL and on Windows. Under WSL it also reads the Windows side's Claude Code logs
(`/mnt/c/Users/<you>/.claude`), and on Windows it also reads the WSL side's
(`\\wsl.localhost\<distro>\home\<you>\.claude`).

## Install

You need Node 22.12 or newer. No compiler is needed: the terminal library ships prebuilt for Linux and
Windows.

```sh
git clone <this repository> && cd SymbioteOverview
npm install
npm link            # optional: puts `symbiote-overview` on your PATH
```

On Windows, run the same commands in PowerShell or Command Prompt, with Windows' own Node. A folder
installed from WSL cannot run under Windows, nor the reverse, because the terminal library is built for
one of them.

## Use

```sh
symbiote-overview              # start, and open the page in your browser
symbiote-overview usage        # tokens and cost per day, in the terminal
symbiote-overview url          # print the page's link again
symbiote-overview rebuild      # forget the totals and read every log again
symbiote-overview --help
```

Without `npm link`, run `node bin/symbiote-overview.js` instead.

The page lives at `http://127.0.0.1:4870`. A browser on Windows reaches it there when it runs in WSL.
Press **N** for a new agent.

Agent terminals in the page belong to the server: **stopping the server stops them**. Windows opened
with **↗** keep running on their own.

## What the numbers mean

- **Cost** is what the same use would cost on the Claude API. On a Claude subscription you pay a flat
  fee, so read it as the value of your use, not as a bill. Prices are in `src/pricing.js`, as of
  2026-11-03. To change one or add a model, set `"prices"` in `config.json` (shape below).
- **Each reply counts once.** Claude Code writes a reply on several lines, and copies earlier replies
  into a session it resumes or forks. Each reply counts for the session that made it, using
  `requestSessionId` when the log names it. Claude Code's own counter (`cost-state` in its logs)
  carries the cost of a resumed session forward, so for some sessions it shows more than this page.
  Summed over all sessions, the two were within 3% on the logs this was tested with.
- **Subagents** count toward the session that started them.
- **Days** are in your browser's time zone.
- **Codex** can be started from the page, but its tokens are not counted yet.

## Files

Everything is in `~/.symbiote-overview` (on Windows `%USERPROFILE%\.symbiote-overview`), readable
only by you:

| File | What it holds |
| --- | --- |
| `config.json` | Settings and launch profiles. Written with defaults on first start; yours to edit. |
| `auth.json` | The secret in the page's link. Delete it, or start with `--rotate-token`, to make a new one. |
| `usage/state.json` | Token totals per session and hour, and how far each log has been read. |
| `terminals.json` | The terminals started from the page. |
| `server.json` | The running server's process id and port. |

Set `SYMBIOTE_OVERVIEW_HOME` to keep these somewhere else.

### config.json

```json
{
  "port": 4870,
  "openBrowser": true,
  "scanIntervalSeconds": 15,
  "autoDetectOtherSide": true,
  "claudeDirs": [],
  "maxTerminals": 12,
  "profiles": [
    { "id": "claude", "label": "Claude Code", "command": "claude", "args": [], "claudeSession": true },
    { "id": "codex", "label": "Codex", "command": "codex", "args": [] },
    { "id": "claude-sonnet", "label": "Claude Code (Sonnet)", "command": "claude", "args": ["--model", "sonnet"], "claudeSession": true }
  ],
  "prices": {
    "claude-opus-5-5": { "input": 4, "output": 20, "cacheRead": 0.2, "fastMultiplier": 2 }
  }
}
```

- `profiles` are the **only** programs the page can start. The page names a profile and a folder,
  never a command line. A profile with `claudeSession` gets `--session-id <new id>`, so the page can
  show that terminal's own tokens, or `--resume <id>` for **Resume**.
- `claudeDirs` adds more Claude Code folders to read (each holding a `projects` folder).
- `prices` are dollars per million tokens. Cache writes default to 1.25× input (5-minute) and 2× input
  (1-hour), unless you set `cacheWrite5m` or `cacheWrite1h`.

Restart the server after editing the config.

## Security

The page can start programs, so the server lets in only your own browser on this machine:

- It listens on `127.0.0.1` only, never on your network.
- Every request needs a 256-bit secret. The link carries it once; the page then keeps it in a cookie
  that is `HttpOnly` and `SameSite=Strict`.
- The `Host` header must be `127.0.0.1` or `localhost` on its port. This blocks DNS rebinding.
- Requests that change something, and terminal WebSockets, must come from the page's own `Origin`.
  Browsers do not apply CORS to WebSockets, so without this check any website you visit could type
  into your terminals. Requests that change something must also send JSON, which a plain form on
  another site cannot do.
- It starts only the profiles in `config.json`, in a folder that exists. A session id must be a UUID.
- The page does not use inline scripts, and a strict Content-Security-Policy forbids framing.
- It only reads the logs and sends nothing anywhere: all the data stays on your machine.

Anyone who can run programs as your user can already read `auth.json`, and your Claude Code logs.
The protections above guard against other websites and other machines, not against your own account.

## Tests

```sh
npm test
```

The tests pass on WSL and on native Windows. They cover pricing, log reading (one count per reply,
partial lines, subagents, copied replies, time zones), command lookup, and the server's checks.
The server tests run a real terminal through a WebSocket.
