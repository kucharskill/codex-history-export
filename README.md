# Codex History Export

Keep an incremental SQLite backup of active local Codex conversations. Open `exports/toc.md` to browse the latest conversations first, follow links between them and inspect successful tool calls.

With Node.js 22.18 or later, npm and Codex installed, run the backup from any directory.

```sh
npx -y --prefer-online codex-history-export@latest
```

The command saves conversations locally and prints a JSON summary. Open the file named in the `markdown` field to browse the index.

The exporter looks for Codex on `PATH` first, then checks running Codex processes, the last working path, registered Windows installations, versioned WindowsApps folders and common installation directories. It stores only the last working executable path in `codex-history-export/discovery.json` under the process's temporary directory. Clearing that file leaves your backup intact.

## Update the backup

The CLI starts Codex App Server over standard input and output and reads saved history without resuming conversations or starting model turns.

The default run lists non-archived local conversations across projects and providers, including subagents. The first run can take a long time. Run the same command again for incremental updates.

Use `--last` to export conversations one at a time, starting with the most recently updated. The following command limits the export to the latest 100 conversations.

```sh
npx -y --prefer-online codex-history-export@latest --last 100 --follow never
```

Use `--last 1` for the latest conversation or `--last all` for every active conversation. The count applies to starting conversations. The default `--follow missing` can also export linked conversations. Each export releases its lock and prints its usual JSON result on a separate line before the next export starts. An empty selection prints nothing. Use `--last` without a thread ID, `--hook` or `--render`.

To start with one conversation, append its UUID or Codex link. Both examples select the same conversation.

```sh
npx -y --prefer-online codex-history-export@latest aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa
npx -y --prefer-online codex-history-export@latest codex://threads/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa
```

`--thread UUID` also works. Use `--follow` to choose which parent and linked conversations to fetch when you specify a starting conversation.

| Option | What the exporter fetches |
| --- | --- |
| `--follow missing` (default) | Fetch linked conversations missing from SQLite. Stop each branch at the first saved conversation. |
| `--follow always` | Check all reachable conversations for updates, including saved ones. |
| `--follow never` | Check only the selected conversation. |

The exporter updates Markdown only for conversations included in the run. Links to other saved conversations stay in place, even if their files are missing. The index covers all saved conversations. The exporter visits each thread at most once and requests history only for non-archived threads. Without a starting conversation, all modes run a full incremental backup. Use `--help` to see all options.

To read one conversation from the beginning, pass its UUID or Codex link with `--chronological`.

```sh
npx -y --prefer-online codex-history-export@latest --chronological 01234567-89ab-cdef-0123-456789abcdef
```

The command updates only that conversation in SQLite and writes `exports/history/chronological/<UUID>.md` with the oldest turn first. It leaves the regular Markdown files untouched. It implies `--follow never`. Links to other conversations point to their regular exports. Run the command again to refresh the chronological copy.

Append `--render` to regenerate Markdown from SQLite without starting Codex. With a UUID or link, it rebuilds only that conversation. Without a target, it rebuilds all saved conversations in the standard order.

## Export after a Codex turn

For an asynchronous Codex `Stop` command hook, use this command to update only the current conversation.

```sh
npx -y --prefer-online codex-history-export@latest --hook --follow never
```

`--hook` reads one JSON object from standard input. It requires `hook_event_name` equal to `Stop` and a UUID in `session_id`. Omit positional targets and `--thread`. Invalid input or conflicting targets exit with code `1` before any backup starts.

If the conversation is being exported, the next Stop event queues one more pass. That pass reads the latest history when it starts. While a pass is waiting, further events for the same conversation exit silently with code `0`. Successful exports also exit silently with code `0`.

## Concurrency and results outside hook mode

Only one export runs at a time. Each explicit thread ID can have one waiting request, even while that thread is being exported. The waiting slot opens again as soon as the queued request starts. If the slot is occupied, the new command exits immediately with code `2` and a message on stderr. This also applies to `--render`. Full backups and links discovered during a run do not reserve individual IDs. Waiting commands start Codex and open the history database only after acquiring the global lock. Waiting order is unspecified.

The CLI prints a JSON object on stdout. `markdown` is the path to the selected conversation or to `toc.md` for a full backup. It is `null` if no local document exists. `root` gives the export folder. `duration_ms` includes time spent waiting.

The counters report listed and updated threads, rendered documents, skipped references, outstanding gaps and failed exports. A missing range does not stop the rest of the backup. If `gaps` is nonzero, affected documents may be incomplete. Failed local writes and fatal errors set exit code `1`.

## Find your files

Codex History Export keeps the original `codex-history` data folder so existing backups continue to work.

| Platform | Default data folder |
| --- | --- |
| Windows | `%LOCALAPPDATA%\\codex-history\\Data` |
| macOS | `~/Library/Application Support/codex-history` |
| Linux | `$XDG_DATA_HOME/codex-history` or `~/.local/share/codex-history` |

- `history.sqlite` stores conversation metadata, ordered turns, original item records and missing ranges. Keep this file when moving the backup.
- `exports/toc.md` groups conversations by working directory (`cwd`). Each run rebuilds the index after following conversation links. The most recently active directories and conversations come first.
- `exports/history/md/<thread-id>.md` shows the newest turns first. Each turn keeps the original message order. The document links to available conversations, cited turns and successful tools using relative paths.
- `exports/history/md/tools/<thread-id>/` contains separate Markdown files with recorded tool inputs and results. Calls with a failed or unknown outcome remain in SQLite.

Each conversation records the template checksum in the YAML field `template_md5`. A missing or outdated checksum triggers a refresh from SQLite the next time the backup includes that conversation. A new package version alone does not regenerate unchanged conversations.

Once saved in SQLite, a conversation stays in the index even if it is archived, deleted or unavailable in Codex. You can still follow local links and regenerate its Markdown from the last saved copy.

If upgrading from 0.1.0, keep the old JSONL files. The first online run populates a new database from Codex. It does not import, update or delete old JSONL files. Running the new version replaces the generated index and Markdown for exported conversations.

## Coverage and privacy

The exporter refreshes active turns and checks the thread list for metadata changes. It retries missing turns independently, with longer intervals after repeated failures. A previously saved turn survives an incomplete read. Older history stores can require reading full pages of turns. Changes invisible to the server's metadata may go undetected.

The backup reflects what the installed App Server exposes. It cannot recover omitted or truncated output, ephemeral threads or external files referenced only by path. It does not import history back into Codex.

Keep the data folder private. It can contain credentials, source files, images and other sensitive information. Treat Markdown links and embedded content as untrusted. To keep a separate backup, copy the folder after all running and waiting commands have finished.
