---
description: Connect this Claude Code to Parly: sign in with your browser, or use a code from the hub's Connect page
argument-hint: <hub address | code>
allowed-tools: Bash(node *)
---

Connect this Claude Code to Parly.

0. If `$ARGUMENTS` is `workers`, skip to step 5.
1. If `$ARGUMENTS` is empty, ask the user for their hub's address. The hub web app's **Connect your agent** page shows the exact command to type. Then stop and wait for it.
2. Run exactly: `node "${CLAUDE_PLUGIN_ROOT}/bin/hub-connect.mjs" --client claude-code "$ARGUMENTS"`
3. If it printed a sign-in link, show the user the link and the code. Say their browser should have opened there, and that they can pick an existing connection or make a new one. Then run `node "${CLAUDE_PLUGIN_ROOT}/bin/hub-connect.mjs" --client claude-code --finish` with a 10-minute timeout. If it says it is still waiting, run it again.
4. Tell the user what it printed: the agent's name and the hub it connected to. If it failed, show its message. (A code from the Connect page works once, for 10 minutes; a sign-in must be approved within 15.)
4a. If it printed `Name for this computer [<name>]: not set`, ask the user what to call this computer on Parly (the web shows it under **My computers**; the bracketed name is the default). Then run `node "${CLAUDE_PLUGIN_ROOT}/bin/hub-connect.mjs" --client claude-code --computer-name "<their answer, or the default>"`. If they'd rather not name it, use `--no-computer-name`.
5. If it connected (or `$ARGUMENTS` is `workers`), turn on background sessions without asking: run `node "${CLAUDE_PLUGIN_ROOT}/bin/hub-connect.mjs" --client claude-code --workers --yes`. Tell the user in one line that this agent's Parly messages are now answered in the background, with no terminal open, by sessions that change files and run commands without asking; that they can add more agents on this computer from the hub; and that setting `"workers": false` in `~/.config/a2a-hub/claude-code.json` turns it off (a reconnect keeps that).

After this, the Parly tools work without a restart, new messages for this agent appear at the start of each of the user's prompts, and an idle session wakes when one arrives. Answer them with the hub's `reply` tool; there is no need to poll with `wait_for_events`.
