# Codex History

Back up local Codex conversations as JSON Lines and browse the dialogue in Markdown. With Node.js 22.18 or later, npm and the local package archive, check the available commands first.

```sh
npx -y --prefer-online --package=./codex-history-0.1.0.tgz -- codex-history --help
```

The help lists the default backup, single-thread export and offline conversion. This local build is unpublished.

## Back up conversations

Run the following command with the Codex executable on PATH. The CLI starts Codex App Server over standard input and output and requests saved history without resuming threads or starting model turns.

```sh
npx -y --prefer-online --package=./codex-history-0.1.0.tgz -- codex-history
```

By default, the backup includes active and archived conversations visible to the local server across projects, providers and source types, including subagents. The first run can take a long time. Run the same command again to update the backup. The final JSON line on stdout reports the export folder and counts. Check stderr and the exit code for failures. An interrupted or changing conversation can be retried on the next run.

- Append `--thread UUID` to update just one thread. Use the ID from its Codex link.
- Append `--render` to regenerate the Markdown from local JSONL without starting Codex. Combine with `--thread UUID` for one conversation.

## Read the backup

Open `toc.md` in the exports folder. It groups conversations by working directory and links to `history/md/<thread-id>.md`. Titles, working directories and archive status follow the source metadata. A fork has its own file. YAML front matter records its source ID when available.

| Platform | Default export folder |
| --- | --- |
| Windows | `%LOCALAPPDATA%\codex-history\Data\exports` |
| macOS | `~/Library/Application Support/codex-history/exports` |
| Linux | `$XDG_DATA_HOME/codex-history/exports` or `~/.local/share/codex-history/exports` |

Markdown shows user messages, annotations and final replies. The corresponding `history/json/<thread-id>.jsonl` contains the server's item data, including intermediate messages, commands and available tool results. Each snapshot references item batches by byte offset and checksum. Keep the original JSONL bytes intact. Regeneration replaces the Markdown files.

## Coverage and privacy

- Keep exports private. They may contain credentials, source files, images and other sensitive information. Treat Markdown links and embedded content as untrusted.
- The backup reflects what the installed App Server exposes. It cannot recover omitted or truncated output, ephemeral threads or external files referenced only by path. It does not import history back into Codex.
- The exporter checks list metadata for changes, refreshes unfinished turns and reuses previously saved turns. Older stores may need to read full turn pages. Changes invisible to the server's metadata may go undetected.
- Threads missing from a later listing stay on disk. If a conversation loses turns or a refreshed turn has fewer items, the exporter reports the discrepancy and preserves the previous snapshot. For a separate backup, copy the entire exports folder to another drive when the command has finished.
