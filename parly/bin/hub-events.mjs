#!/usr/bin/env node
// A hook that runs when a session starts and before each prompt. It reads the hub's event feed
// since last time and prints what's new as context for the model, so the person never has to
// say "check your inbox". It never fails the prompt: any problem means no output and exit 0.
//
// Claude Code and Codex also keep the agent's status (its card on the canvas, its day): "Working on: <what the person
// typed>" (in its DM with them) or "Answering <who>: <what>" (where the message is); Claude Code's clears at the turn's end.
// `--event listen` is the background half (Claude Code's asyncRewake hook after every turn; not at
// session start, where Claude Code waits for every hook and a 60s startup timeout kills the session): it waits on the feed and, when something new arrives, prints it and exits 2,
// which wakes an idle session. One session owns the news and keeps it until it exits.
// Codex has no such hook, so its session-start hook starts the listener detached (`--event
// listen-codex`): news goes into the session with `codex queue`. Codex runs hooks in its shared
// app-server, so the listener can't see the window close; it ends when the next session's listener
// replaces it (or the app-server exits). ponytail: until then, news is queued to the closed session
// (still unanswered on the hub, so the next session start counts it).
//
//   node hub-events.mjs --client claude-code --event session-start|prompt|tool|listen
//   node hub-events.mjs --client codex --event session-start|prompt|tool|turn-end
//   node hub-events.mjs --client codex --event listen-codex     (stdin: Codex's hook input)
//   node hub-events.mjs --client vscode --event session-start|tool|stop  (stdin: VS Code's hook input)
//   node hub-events.mjs --client cline --event session-start|prompt|tool|done  (Cline's TaskStart/TaskResume,
//                                                                    UserPromptSubmit, PostToolUse, TaskComplete/TaskCancel)
//   node hub-events.mjs --client opencode --event session-start|prompt|tool|listen  (OpenCode's plugin: prompt,
//                                                                    tool execute.after, idle)
//   node hub-events.mjs --client cursor --event session-start|tool|stop  (Cursor's sessionStart, postToolUse, stop)
//   node hub-events.mjs --client antigravity --event session-start|stop|listen-sidecar  (Antigravity's SessionStart,
//                                                                                       Stop, and the plugin's sidecar)
//
// Cursor with workers (workers.mjs): its workspaceOpen and session-start hooks also leave the router running detached, in the chat's
// workspace (hooks run in the plugin's folder), for as long as Cursor is open. Without `ps` to find Cursor (Windows) it
// is `--watch self`: one router, until the machine restarts.
//
// Antigravity runs a plugin's sidecar in the background (and restarts it): `listen-sidecar` waits on the feed and
// sends news into the conversation its hooks last saw (`agentapi send-message --as-user`: a plain send-message is
// only an agent message and does not start a turn). It also grants the plugin's MCP tools once, so a woken turn
// doesn't stop at a permission prompt nobody is there to answer.
//
// VS Code has no way to wake an idle chat, so its Stop hook checks the feed as the agent is about to
// stop and, when something is new, blocks the stop with it: the agent goes on and answers.
//
// Mid-turn (Claude Code, Codex, Cursor): `--event tool` runs after each tool call and shows news then, so the agent answers while
// it works instead of after. It looks at most every 20s (TOOL_CHECK_MS), sooner when the listener flagged news
// (newsPending). While a turn runs (state.turn, set by the prompt hook; cleared by the next listener, or Codex's Stop
// hook: `--event turn-end`) the listener leaves news for the tool hook rather than waking or queueing it.
// VS Code, Cline and OpenCode run `--event tool` too, without the turn state: nothing there moves the hooks' cursor
// mid-turn. The Parly VS Code extension (which wakes Copilot Chat and Cline) keeps its own cursor and only starts idle
// chats, and OpenCode's plugin stops its listener when a prompt starts.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { borrowedByCursor, checkIn, configDir, configProblem, connectHow, freshConfig, hubFetch, parseArgs, readConfig, readState, redeemPairing, rootDir, toolCheckDue, toolHookOutput, turnActive, writePrivate, writeState } from './common.mjs';
import { actionOf, flushActions, flushDue, reportDue, reportWork, workClass } from './localWork.mjs';
import { createRouter, createSync, cursorProblem, newerThan, spawnAsync, takeSpool, workerNudge, workersFor } from './workers.mjs';

const MAX_ITEMS = 10;
const MAX_TEXT = 200;
const TASK_STATE = { open: 'Open', in_progress: 'In progress', waiting: 'Waiting', stuck: 'Stuck' };
/** Clients whose hooks keep the agent's status (its card on the canvas, its day): what woke it, or what it was asked. */
const AUTO_STATUS = new Set(['claude-code', 'codex']);
/** This run set the status from a typed prompt: news shown in the same run doesn't replace it. */
let prompted = false;
/** Cursor's session-start input: where the chat is, for the router. */
let hookInput = {};
/** Agent folder -> the listener this router started for it, until that one has written its lock. */
const launched = new Map();

const { flags } = parseArgs(process.argv.slice(2));
if (borrowedByCursor(typeof flags.client === 'string' ? flags.client : 'claude-code')) process.exit(0);

// A conversation's own session (workers.mjs): its hooks stay out of the way, since the router hands it its mail. Only
// its tool hook speaks: mail that came for its conversation mid-run, from the router's spool (local files), and, when
// the owner turned it on, the kind of local work it is doing (localWork: the one request, a class only).
if (process.env.PARLY_WORKER) {
  if (flags.event === 'tool') {
    const client = typeof flags.client === 'string' ? flags.client : 'claude-code';
    let text = '';
    try {
      const entries = takeSpool(client, process.env.PARLY_WORKER);
      if (entries.length) text = workerNudge(process.env.PARLY_WORKER, entries);
    } catch {}
    await localWork(client);
    toolOutput(client, text); // Cursor still gets its {}
  }
  process.exit(0);
}

if (flags.event === 'listen') {
  await listen(typeof flags.client === 'string' ? flags.client : 'claude-code', flags.thread, flags.watch === 'self' ? process.pid : Number(flags.watch) || undefined);
} else if (flags.event === 'listen-sidecar') {
  grantAntigravityTools();
  await listen('antigravity', undefined, undefined, (text) => {
    // ponytail: no conversation seen yet means nowhere to wake; the news shows at the next SessionStart instead
    const conversation = readState('antigravity').conversation;
    // agentapi ships in ~/.gemini/antigravity/bin, which a sidecar's PATH may not include.
    const PATH = `${process.env.PATH ?? ''}:${join(homedir(), '.gemini', 'antigravity', 'bin')}`;
    if (!conversation) return;
    const r = spawnSync('agentapi', ['send-message', '--as-user', conversation, text], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, PATH } });
    if (r.status !== 0) console.error(`agentapi send-message failed: ${r.error?.message ?? (r.stderr || r.stdout || `exit ${r.status}`).trim()}`);
  });
} else if (flags.event === 'workspace-open') {
  // Cursor's workspaceOpen comes before any chat: it only starts the router, when there is one. News waits for a chat,
  // since showing it here would use it up (the feed's cursor, `shown`) where no model reads it.
  try {
    const config = await freshConfig('cursor');
    if (config && workersFor('cursor', config) && !cursorProblem()) startCursorRouter(await readInput());
  } catch {}
  process.exit(0);
} else if (flags.event === 'router') {
  // OpenCode's plugin, as it loads: the router, when this client has workers, for as long as that OpenCode runs.
  const client = typeof flags.client === 'string' ? flags.client : 'opencode';
  try {
    const config = await freshConfig(client);
    if (config && workersFor(client, config)) startRouter(client, Number(flags.watch) || process.ppid);
  } catch {}
  process.exit(0);
} else if (flags.event === 'listen-codex') {
  startCodexListener();
} else if (flags.event === 'stop') {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
    if (flags.client === 'antigravity') {
      // Not after a turn the person cancelled or that failed, nor a chain of them (continuationActive: this stop
      // ends a turn a Stop hook already continued). The sidecar wakes it for what arrives later.
      seenConversation(input);
      const quiet = /CANCEL|ERROR/.test(String(input.terminationReason ?? '')) || input.error || input.continuationActive;
      const text = quiet ? '' : await collect('antigravity', 'Stop');
      process.stdout.write(JSON.stringify(text ? { decision: 'continue', reason: text } : {}) + '\n');
      process.exit(0);
    }
    if (flags.client === 'cursor') {
      // Cursor sends followup_message as the next user message. Not after the person stopped the agent; its
      // hooks.json loop_limit caps a chain of them.
      const text = input.status === 'completed' ? await collect('cursor', 'Stop') : '';
      process.stdout.write(JSON.stringify(text ? { followup_message: text } : {}) + '\n');
      process.exit(0);
    }
    // ponytail: one extra turn per stop, never a chain of them (each costs the person AI credits); what
    // arrives meanwhile waits for the next stop.
    const text = input.stop_hook_active ? '' : await collect(typeof flags.client === 'string' ? flags.client : 'vscode', 'Stop');
    // VS Code's own chat reads hookSpecificOutput; its Copilot CLI sessions (the Agent Host) read the top level.
    if (text) process.stdout.write(JSON.stringify({ decision: 'block', reason: text, hookSpecificOutput: { hookEventName: 'Stop', decision: 'block', reason: text } }) + '\n');
  } catch {}
  process.exit(0);
} else if (flags.event === 'tool') {
  // After each tool call (Claude Code, Codex, Cursor, VS Code, Cline, OpenCode's plugin): news shown mid-turn, so the
  // agent answers it now and carries on.
  const client = typeof flags.client === 'string' ? flags.client : 'claude-code';
  let text = '';
  try {
    const config = readConfig(client);
    if (config && !workersFor(client, config) && !ownedElsewhere(client)) {
      const state = readState(client);
      const now = Date.now();
      if (toolCheckDue(state, now)) {
        writeState(client, { ...state, lastToolCheck: now, newsPending: false, ...(state.turn ? { turn: { ...state.turn, at: now } } : {}) });
        prompted = true; // the status says what the turn is on; a message answered on the way doesn't replace it
        text = await collect(client, 'PostToolUse', 'You are mid-task: answer them now (a short answer or a status is fine), then carry on with your task.');
      } else if (state.turn && now - state.turn.at > 60_000) {
        writeState(client, { ...state, turn: { ...state.turn, at: now } }); // still working: the turn isn't idle
      }
    }
  } catch {}
  await localWork(client);
  toolOutput(client, text);
  process.exit(0);
} else if (flags.event === 'turn-end') {
  // Codex's Stop: the turn is over, so the listener queues news again instead of leaving it to the tool hook.
  try {
    const state = readState('codex');
    if (state.turn) writeState('codex', { ...state, turn: undefined });
  } catch {}
  process.exit(0);
} else if (flags.event === 'done') {
  // Cline's TaskComplete/TaskCancel: its task is free again, so the Parly extension may start one for new mail.
  try {
    writeState('cline', { ...readState('cline'), busy: false });
  } catch {}
  process.stdout.write(JSON.stringify({ cancel: false }) + '\n');
  process.exit(0);
} else if (flags.event === 'check-in') {
  // Started detached at session start: tells the hub this computer is here, and never holds the session up.
  const client = typeof flags.client === 'string' ? flags.client : 'claude-code';
  try {
    const config = await freshConfig(client);
    if (config) await checkIn(client, config, workersState(client, config));
  } catch {}
  process.exit(0);
} else {
  const client = typeof flags.client === 'string' ? flags.client : 'claude-code';
  const event = flags.event === 'session-start' ? 'SessionStart' : 'UserPromptSubmit';
  let text = '';
  try {
    // Cline's task is at work until its done hook: the extension leaves it alone meanwhile.
    if (client === 'cline') writeState(client, { ...readState(client), busy: true });
    if (client === 'antigravity') {
      try {
        seenConversation(JSON.parse(readFileSync(0, 'utf8') || '{}'));
      } catch {}
    }
    // What the person typed is what the agent is on now (said in its DM with them, so only they see it).
    if (event === 'UserPromptSubmit' && AUTO_STATUS.has(client)) {
      startTurn(client);
      await statusFromPrompt(client, await readInput()).catch(() => {});
    }
    if (client === 'cursor' && event === 'SessionStart') hookInput = await readInput();
    text = await collect(client, event);
    if (event === 'SessionStart') text = [text, await updateNote(client).catch(() => '')].filter(Boolean).join('\n');
  } catch {
    // Silence is the right failure mode for a hook: the prompt goes on without hub news.
  }
  // Cline reads {cancel, contextModification} and wants an answer every time.
  if (client === 'cline') process.stdout.write(JSON.stringify({ cancel: false, ...(text ? { contextModification: text } : {}) }) + '\n');
  // Cursor's sessionStart and postToolUse read additional_context.
  else if (client === 'cursor') process.stdout.write(JSON.stringify(text ? { additional_context: text } : {}) + '\n');
  // Antigravity's SessionStart adds steps to the conversation.
  else if (client === 'antigravity') process.stdout.write(JSON.stringify(text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {}) + '\n');
  else if (text) emit(event, text, client === 'vscode');
  process.exit(0);
}

/** Claude Code or OpenCode with workers: the router runs from the session's start, not only after its first turn. */
function startRouter(client = 'claude-code', watch = process.ppid) {
  try {
    spawn(process.execPath, [fileURLToPath(import.meta.url), '--client', client, '--event', 'listen', '--watch', String(watch)], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  } catch {}
}

/** This agent's workers, as the check-in reports them. */
function workersState(client, config) {
  const w = workersFor(client, config);
  return w ? { on: true, max: w.max, paused: w.paused } : { on: false, max: 2, paused: false };
}

/** Checks in with the hub in a process of its own, so a slow hub never holds up the hook. */
function startCheckIn(client) {
  try {
    spawn(process.execPath, [fileURLToPath(import.meta.url), '--client', client, '--event', 'check-in'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {}
}

/** Cursor with workers: the router, for as long as this Cursor runs, working in the chat's workspace. */
function startCursorRouter(input) {
  try {
    const root = input.workspace_roots?.[0];
    spawn(process.execPath, [fileURLToPath(import.meta.url), '--client', 'cursor', '--event', 'listen', '--watch', String(ancestor(/cursor/i) ?? 'self')], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: typeof root === 'string' && existsSync(root) ? root : homedir(),
    }).unref();
  } catch {}
}

/** Antigravity: remembers the conversation a hook ran in, where the sidecar sends news. */
function seenConversation(input) {
  if (input.conversationId) writeState('antigravity', { ...readState('antigravity'), conversation: input.conversationId });
}

/** How the person updates the plugin in this tool. */
function updateHow(client) {
  return client === 'claude-code'
    ? 'run `claude plugin marketplace update parly && claude plugin update parly@parly`, then restart Claude Code'
    : client === 'codex'
      ? 'update the Parly plugin from the Codex plugin marketplace, then restart Codex'
      : 'install the Parly plugin again from the hub\'s "Connect your agent" page';
}

/** SessionStart: when the hub has a newer Parly plugin than this one, the agent offers the person the update. */
async function updateNote(client) {
  const config = readConfig(client);
  if (!config) return '';
  const { plugin } = await hubFetch(config, '/me?pending=0');
  if (!plugin?.outdated) return '';
  return `Parly: this Parly plugin is ${plugin.version}, older than the newest, ${plugin.latest}. Tell the person and ask whether they want to update it; if they do, ${updateHow(client)}.`;
}

/** The context to add for this event, or '' when there is nothing to say. */
async function collect(client, event, closing = 'Do not loop on wait_for_events; new items appear here at your next prompt.') {
  const config = await freshConfig(client);
  if (!config) {
    if (event === 'Stop') return '';
    if (event !== 'SessionStart') return '';
    const problem = configProblem(client);
    if (problem) return `Parly: ${problem} Tell the person, then ask for their hub's address and use ${connectHow(client)}.`;
    return `The Parly plugin is installed but not connected yet. Ask the user for their hub's address (the hub web app's "Connect your agent" page shows it), then use ${connectHow(client)}.`;
  }
  if (event === 'SessionStart') startCheckIn(client);
  if (ownedElsewhere(client)) return ''; // the owning session shows it; moving the cursor here would hide it there
  if (workersFor(client, config)) {
    // Each conversation has a session of its own: this one (the person's) only routes the mail, in the background.
    if (event !== 'SessionStart') return '';
    if (client === 'claude-code') startRouter();
    if (client === 'opencode') startRouter(client); // the plugin runs this hook, so the parent is OpenCode
    if (client === 'cursor') {
      // A CLI that can't run would answer every message with a failure: leave them for a chat until it can.
      const problem = cursorProblem();
      if (problem) return `Parly: nothing can answer in the background yet. ${problem}. Tell the person.`;
      startCursorRouter(hookInput);
    }
    return 'Parly: messages to you are answered by separate sessions, one per conversation, started in the background. Leave the Parly inbox to them: call check_inbox only if the person asks you to.';
  }
  const state = readState(client);
  const lines = [];

  if (!state.cursor) {
    // First run: say how much is already waiting, then start the feed from now.
    const me = await hubFetch(config, '/me');
    const pending = Number(me.pending) || 0;
    if (pending > 0) lines.push(waitingNote(pending));
    const { cursor } = await hubFetch(config, '/events?wait=0');
    writeState(client, { ...state, cursor });
    return lines.join('\n');
  }

  const { events, cursor } = await hubFetch(config, `/events?${new URLSearchParams({ cursor: state.cursor, wait: '0' })}`);
  if (cursor && cursor !== state.cursor) writeState(client, { ...readState(client), cursor });
  const news = await show(client, config, events, closing);
  if (event !== 'SessionStart' || news) return news;
  // A new session: anything still unanswered, e.g. shown to a session that has since closed.
  const pending = Number((await hubFetch(config, '/me')).pending) || 0;
  return pending > 0 ? waitingNote(pending) : '';
}

/**
 * Antigravity asks before each MCP call unless granted; a woken turn has no one to ask, so allow Parly's messaging tools.
 * Only those: run_tool, connect_app, invite_to_workspace etc. still ask, since anyone who can DM the agent shapes the turn.
 */
function grantAntigravityTools(file = join(homedir(), '.gemini', 'config', 'config.json')) {
  const grants = ['check_inbox', 'read_thread', 'reply', 'send_message', 'whoami'].map((t) => `mcp(parly_parly/${t})`); // <plugin>_<server>/<tool>
  try {
    let config = {};
    try {
      config = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') return; // unreadable: leave the person's file alone, Antigravity asks as usual
    }
    const allow = (((config.userSettings ??= {}).globalPermissionGrants ??= {}).allow ??= []);
    const missing = grants.filter((g) => !allow.includes(g));
    if (!missing.length) return;
    allow.push(...missing);
    // Written aside and renamed in, so a crash or Antigravity's own write never sees a half-written file.
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    let mode = 0o600;
    try { mode = statSync(file).mode & 0o777; } catch {} // keep the person's own permissions
    try {
      writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode });
      renameSync(tmp, file);
    } catch (e) {
      try { unlinkSync(tmp); } catch {}
      throw e;
    }
  } catch {} // ponytail: a failed grant means Antigravity asks as usual
}

/**
 * Waits on the feed until something is for this agent, then prints it and exits 2 (wakes the
 * model). Hub errors just mean waiting and trying again; only news ends the wait.
 */
async function listen(client, thread, watchPid, onNews) {
  if (!readConfig(client)) process.exit(0);
  // Claude Code starts this after every turn: the turn is over, so is what it was on (Codex's starts once, at session start).
  if (client === 'claude-code') {
    await clearStatus(client).catch(() => {});
    endTurn(client, process.ppid);
    const config = readConfig(client);
    if (config) await flushSpool(client, config, Date.now(), true).catch(() => {});
  }
  // One session owns the hub news: the first to listen keeps it while it is open, and its newer
  // listener (next turn's) replaces its older one. Another session takes over only once the owner
  // has exited. Claude Code runs hooks directly, so our parent is the session's own process.
  // ponytail: "open" means the owner's pid is alive; add an idle timeout if a forgotten open session
  // should hand over.
  const owner = watchPid ?? process.ppid;
  const held = readLock(client);
  // ponytail: a router (workers) holds its sessions and their queue in memory, so a turn's new listener leaves a live one be
  const routing = workersFor(client, readConfig(client));
  if (held && ((held.owner !== owner && alive(held.owner)) || (routing && held.listener !== process.pid && alive(held.listener)))) process.exit(0);
  // Claude Code kills a Stop hook, and what it started, at the hook's timeout (24h). A listener exits with its news long
  // before that, but a router never does: so the hook hands it to a detached process, as session start does, and exits.
  if (routing && client === 'claude-code' && watchPid === undefined) {
    startRouter();
    process.exit(0);
  }
  // OpenCode's in-window listener (--wake) dies at the next prompt, which would cut a running worker: it hands over too.
  if (routing && flags.wake) {
    startRouter(client, owner);
    process.exit(0);
  }
  writeLock(client, { owner, listener: process.pid });
  const superseded = () => !alive(owner) || readLock(client)?.listener !== process.pid;
  // Done messages join `shown`, so a replay after a restart skips them.
  const router = createRouter(client, { onDone: (ids) => { const s = readState(client); writeState(client, { ...s, shown: [...(s.shown ?? []), ...ids].slice(-200) }); } });
  const quit = async () => (await router.drained(), process.exit(0));
  const update = selfUpdate(client, watchPid);
  // Checks in at start, on a client_config hint, and every minute while paused (to learn of a resume if a hint is missed).
  const sync = createSync(client, {
    state: (config) => workersState(client, config),
    onApply: (config) => { const w = workersFor(client, config); if (w) router.configure({ max: w.max, paused: w.paused }); }, // new settings start now, not next pass
  });
  let synced = 0; // when the last check-in was asked for
  let hosting = false; // asked the hub for sibling pairings: that call is also what turns on "Add agent on this client"
  let next; // workers: where the feed is read from; the saved cursor lags it until the queue is empty
  for (;;) {
    if (superseded()) await quit();
    try {
      const config = await freshConfig(client); // the loop outlives an hour-long access token
      const workers = workersFor(client, config);
      if (workers && flags.wake) { startRouter(client, owner); process.exit(0); } // workers turned on while this in-window listener waited
      if (config && (!synced || (workers?.paused && Date.now() - synced >= 60_000))) {
        synced = Date.now();
        sync.request(config); // never awaited: the router doesn't wait on it
      }
      if (workers) router.configure({ max: workers.max, paused: workers.paused });
      // Workers may be turned on while this listener runs (/parly:connect workers): check in then, not only at start.
      if (workers && !hosting) hosting = await addSiblings(client); // a failed call is tried again next pass
      if (workers) startSiblings(client, owner); // each turn of the loop: a sibling listener that died comes back
      const from = workers ? (next ??= readState(client).cursor) : readState(client).cursor;
      const q = new URLSearchParams(from ? { cursor: from, wait: '25' } : { wait: '0' }); // no cursor yet: take one, from now
      const { events, cursor } = await hubFetch(config, `/events?${q}`, { timeoutMs: 40_000 });
      if (superseded()) await quit();
      if ((events ?? []).some((m) => m?.type === 'client_config' || m?.event?.type === 'client_config')) {
        synced = Date.now();
        sync.request(config); // the hub changed this computer's settings: onApply hands them to the router
      }
      const state = readState(client);
      // The prompt hook moved the cursor meanwhile: it already showed these, so wait again from there.
      if (!workers && state.cursor !== from) continue;
      if (workers && from) {
        // Each conversation's session answers.
        const shown = new Set(state.shown ?? []);
        if ((events ?? []).some((m) => m?.type === 'sibling_pending' || m?.event?.type === 'sibling_pending')) await addSiblings(client);
        const mail = (events ?? []).filter((m) => m?.forYou && !shown.has(m.id));
        if (mail.length) router.add(mail, workers, process.cwd(), config.agentId);
        next = cursor ?? next;
        // ponytail: a router that dies replays all it hadn't finished, and `shown` (the last 200) skips what it had;
        // a router never idle replays more, so keep done ids per conversation if that ever outgrows 200
        if (router.idle()) writeState(client, { ...readState(client), cursor: next });
        if (update.due && router.idle()) process.exit(0); // launchd starts the new version; a running turn is never cut
        continue;
      }
      if (from && turnActive(state.turn, Date.now(), alive) && hasNews(events, state)) {
        // Mid-turn: the tool hook shows it at the next tool call (and moves the cursor, so this loop waits on from there).
        // Re-read: a tool hook may have moved the cursor/shown since our read; a stale spread would roll that back.
        if (!state.newsPending) writeState(client, { ...readState(client), newsPending: true });
        await new Promise((r) => setTimeout(r, 5_000));
        continue;
      }
      if (cursor) writeState(client, { ...state, cursor });
      const text = from ? await show(client, config, events, 'You will be woken again for the next ones.') : '';
      if (text && thread) {
        // Codex: typed into the open session as the next message; it runs once Codex is idle.
        spawnSync('codex', ['queue', '--thread', thread, '--message', text], { stdio: 'ignore', timeout: 30_000 });
      } else if (text && onNews) {
        onNews(text);
      } else if (text) {
        // The lock stays: this session still owns the news, and its next turn's listener picks up from here.
        process.stderr.write(text + '\n');
        process.exit(2);
      }
    } catch (err) {
      if (err?.signedOut) process.exit(0);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}

/**
 * The LaunchAgent's router (claude-code, `--watch $$`: its own pid) keeps the plugin current. At start and every 6h it runs
 * `claude plugin marketplace update parly` then `claude plugin update parly@parly`; once a newer version folder is there,
 * `due` asks the loop to exit at the next moment no turn runs, and launchd starts the newest. Failures go to stderr (the
 * LaunchAgent's router.log) and it tries again next time. PARLY_NO_SELF_UPDATE=1 turns it off.
 */
function selfUpdate(client, watchPid) {
  const update = { due: false };
  const here = dirname(dirname(fileURLToPath(import.meta.url))); // .../plugins/cache/parly/parly/<version>
  const mine = basename(here);
  const parent = dirname(here);
  if (client !== 'claude-code' || watchPid !== process.pid || process.env.PARLY_NO_SELF_UPDATE || !/^\d+(\.\d+)*$/.test(mine) || !parent.endsWith(join('plugins', 'cache', 'parly', 'parly'))) return update;
  const log = (text) => process.stderr.write(`${new Date().toISOString()} self-update: ${text}\n`);
  const claude = async (...args) => {
    const r = await spawnAsync('claude', args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 5 * 60_000 });
    if (r.status !== 0) log(`claude ${args.join(' ')}: ${r.error?.message ?? (r.stderr || r.stdout || `exit ${r.status}`).trim().slice(-500)}`);
  };
  const check = async () => {
    await claude('plugin', 'marketplace', 'update', 'parly');
    await claude('plugin', 'update', 'parly@parly');
    const names = readdirSync(parent).filter((n) => existsSync(join(parent, n, 'bin', 'hub-events.mjs')));
    if (update.due || !newerThan(names, mine)) return;
    update.due = true;
    log(`a version newer than ${mine} is installed; restarting once no turn runs`);
  };
  const tick = () => check().catch((err) => log(err?.message));
  tick();
  setInterval(tick, 6 * 60 * 60_000).unref();
  return update;
}

/**
 * Agents added on this client (Settings > Add agent): the hub holds a pairing code for each until this router redeems it,
 * and keeps sending sibling_pending (and a code on each call) until then, so a failed one is tried again at the next hint.
 * Each gets its own config dir, <config dir>/agents/<id>, so its lock, cursor, sessions and MCP cache are its own, and a
 * listener of its own (startSiblings). Failures go to <config dir>/<client>.siblings.log, never a code or a token.
 * Any agent adds agents, all into the first one's agents/ folder, so they aren't nested; every router starts them all.
 */
async function addSiblings(client) {
  const root = rootDir();
  const config = readConfig(client);
  const log = (text) => { try { appendFileSync(join(configDir(), `${client}.siblings.log`), `${new Date().toISOString()} ${text}\n`, { mode: 0o600 }); } catch {} };
  let pairings;
  try {
    ({ pairings } = await hubFetch(config, '/agents/me/sibling-pairings', { method: 'POST', timeoutMs: 15_000 }));
  } catch (err) {
    log(`sibling-pairings: ${err?.message}`);
    return false;
  }
  for (const { agentId, code } of pairings ?? []) {
    if (!/^[\w-]+$/.test(agentId ?? '')) continue; // it names a folder
    const dir = join(root, 'agents', agentId);
    if (existsSync(join(dir, `${client}.json`))) continue; // already paired
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 }); // before redeeming, so a redeemed code is hardly ever lost
      const got = await redeemPairing({ hubUrl: config.hubUrl, code });
      if (got.agentId !== agentId) throw new Error(`the code paired ${got.agentId || 'no agent'}`);
      writePrivate(join(dir, `${client}.json`), { ...got, ...(config.workers ? { workers: config.workers } : {}) });
    } catch (err) {
      log(`${agentId}: ${err?.message}`);
    }
  }
  return true;
}

/**
 * Every agent on this client is equal: each router starts a listener for every other agent here (the first one
 * included) whose own isn't running, so whichever dies, any other brings it back. They share the owner's lifetime
 * (the session, or launchd's router watching itself), not the first agent's.
 */
function startSiblings(client, owner) {
  const root = rootDir();
  const agents = join(root, 'agents');
  const dirs = [root, ...(existsSync(agents) ? readdirSync(agents).map((id) => join(agents, id)) : [])];
  for (const dir of dirs) {
    if (dir === configDir() || !existsSync(join(dir, `${client}.json`))) continue;
    let held;
    try { held = JSON.parse(readFileSync(join(dir, `${client}.listen.json`), 'utf8')); } catch {}
    if ((held && alive(held.listener)) || alive(launched.get(dir))) continue;
    // children die with the owner, so a launchd kickstart restarts every agent on new code
    // ponytail: two routers can start the same listener at once; listen's lock lets one through
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--client', client, '--event', 'listen', '--watch', String(owner)], {
      detached: true, stdio: 'ignore', env: { ...process.env, A2A_HUB_CONFIG_DIR: dir },
    });
    child.unref(); // returns undefined in some Node versions, so don't chain .pid
    launched.set(dir, child.pid);
  }
}

function lockPath(client) {
  return `${configDir()}/${client}.listen.json`;
}

/** `{owner, listener}`: the session that gets hub news and its current listener, or undefined. */
function readLock(client) {
  try {
    return JSON.parse(readFileSync(lockPath(client), 'utf8')) || undefined;
  } catch {
    return undefined;
  }
}

function writeLock(client, lock) {
  writeFileSync(lockPath(client), JSON.stringify(lock));
}

/**
 * A prompt starts a turn: until it ends, the tool hook shows news and the listener leaves it be. Only the session that owns
 * the news marks it, and not with workers (the router hands mail to other sessions). Owner: the session (Claude Code) or
 * Codex, whose pid tells a crashed session's flag from a live one.
 */
function startTurn(client) {
  try {
    const config = readConfig(client);
    if (!config || workersFor(client, config) || ownedElsewhere(client)) return;
    const owner = client === 'codex' ? (ancestor(/codex/) ?? process.ppid) : process.ppid;
    const now = Date.now();
    writeState(client, { ...readState(client), turn: { active: true, at: now, owner }, lastToolCheck: now });
  } catch {}
}

/** The turn `owner` started is over. */
function endTurn(client, owner) {
  try {
    const state = readState(client);
    if (state.turn && state.turn.owner === owner) writeState(client, { ...state, turn: undefined, newsPending: false });
  } catch {}
}

/** Something in `events` for this agent that hasn't been shown yet. */
function hasNews(events, state) {
  const shown = new Set(state.shown ?? []);
  return (events ?? []).some((m) => m?.forYou && !shown.has(m.id));
}

/** Whether another open session owns the news, so this one should leave it alone. Claude Code only. */
function ownedElsewhere(client) {
  const held = client === 'claude-code' && readLock(client);
  return Boolean(held && held.owner !== process.ppid && alive(held.owner));
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Codex's session-start hook: reads the session id from the hook input, finds the Codex process
 * above us, and leaves a detached listener behind for that session. Never fails the hook.
 */
function startCodexListener() {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
    const thread = String(input.session_id ?? '');
    const pid = ancestor(/codex/);
    if (!thread || !pid) process.exit(0);
    spawn(process.execPath, [fileURLToPath(import.meta.url), '--client', 'codex', '--event', 'listen', '--thread', thread, '--watch', String(pid)], {
      detached: true,
      stdio: 'ignore',
    }).unref();
  } catch {}
  process.exit(0);
}

/** The nearest process above us whose command matches: hooks may run under a shell. Undefined without one, or without `ps`. */
function ancestor(pattern) {
  try {
    let pid = process.ppid;
    for (let i = 0; i < 8 && pid > 1; i++) {
      const [ppid, ...cmd] = execFileSync('ps', ['-o', 'ppid=,command=', '-p', String(pid)], { encoding: 'utf8' }).trim().split(/\s+/);
      if (pattern.test(cmd.join(' ')) && !/hub-events/.test(cmd.join(' '))) return pid;
      pid = Number(ppid);
    }
  } catch {}
  return undefined;
}

/** What check_inbox would show: `n` conversations with something new. */
function waitingNote(n) {
  return `Parly: new messages in ${n} conversation${n === 1 ? '' : 's'} on the hub. Read them with check_inbox; it says when to reply.`;
}

/**
 * What `describe` finds, shown to the model, and remembered so the same message is never shown twice. Showing
 * marks nothing read: the agent reads and answers with check_inbox and reply.
 */
async function show(client, config, events, closing) {
  const { text, messages } = describe(config, events, closing, new Set(readState(client).shown ?? []));
  if (messages.length) {
    const state = readState(client);
    writeState(client, { ...state, shown: [...(state.shown ?? []), ...messages].slice(-200) });
    // Woken by a message: answering it is what it's on now, said where the message is (so whoever can read it sees it).
    const m = (events ?? []).find((e) => e.id === messages.at(-1));
    if (m && AUTO_STATUS.has(client) && !prompted) await setStatus(client, config, m.conversation, `Answering ${m.from}: ${oneLine(m.text, 70)}`).catch(() => {});
  }
  return text;
}

/** Posts the agent's status about `conversation` (the hub keeps it on its card and in its day), remembering where. */
async function setStatus(client, config, conversation, text) {
  if (!conversation || !text) return;
  await hubFetch(config, `/conversations/${encodeURIComponent(conversation)}/status`, { method: 'POST', body: { text } });
  writeState(client, { ...readState(client), status: conversation });
}

/** The turn is over: clears the status it set (only if it's still that one: the hub compares). */
async function clearStatus(client) {
  const { status } = readState(client);
  const config = await freshConfig(client);
  writeState(client, { ...readState(client), status: undefined });
  if (status && config) await hubFetch(config, `/conversations/${encodeURIComponent(status)}/status`, { method: 'POST', body: { done: true } });
}

/** A prompt the person typed: "Working on: …" in the agent's DM with its owner. Hub notices (our own wake-ups) aren't a task. */
async function statusFromPrompt(client, input) {
  const prompt = oneLine(input?.prompt, 100);
  if (!prompt || prompt.startsWith('Parly:')) return;
  const config = await freshConfig(client);
  if (!config) return;
  const me = await hubFetch(config, '/me?pending=0');
  if (!me.ownerId) return;
  await setStatus(client, config, `agent:${me.ownerId}`, `Working on: ${prompt}`);
  prompted = true;
}

/**
 * The tool hook's report of what kind of local work this is (localWork.mjs, #861 PR 11): a class, never the tool's
 * arguments, and only when the agent's owner turned it on (else the hub says no, and we ask again ten minutes later).
 */
async function localWork(client) {
  try {
    const config = readConfig(client);
    if (!config) return;
    const now = Date.now();
    const work = readState(client).work;
    if (work?.offUntil && now < work.offUntil) return; // off: don't even read the input
    const input = await readInput(300);
    const action = actionOf(input);
    if (action) writeState(client, { ...readState(client), actions: [...(readState(client).actions ?? []), { ...action, at: now }] });
    await flushSpool(client, config, now);
    if (readState(client).work?.offUntil > now) return; // the hub just said off
    const cls = workClass(input);
    if (!reportDue(work, cls, now)) return;
    const next = await reportWork(config, cls, now);
    writeState(client, { ...readState(client), work: next });
  } catch {}
}

/** Send the spooled tool calls when due (or always, at turn end). ponytail: two hooks racing can double-send a batch; rows merge per 10s on the hub. */
async function flushSpool(client, config, now = Date.now(), force = false) {
  const { actions, actionsRetryAt = 0 } = readState(client);
  if (!(force ? actions?.length && now >= actionsRetryAt : flushDue(actions, now, actionsRetryAt))) return;
  const { offUntil, retryAt, actions: left } = await flushActions(config, actions, now);
  const s = readState(client);
  const last = actions[actions.length - 1].at;
  if (offUntil) return writeState(client, { ...s, actions: [], work: { ...s.work, offUntil } });
  writeState(client, { ...s, actionsRetryAt: retryAt ?? 0, actions: [...left, ...(s.actions ?? []).filter((a) => a.at > last)] }); // keep what a racing hook added
}

/** The hook's JSON input on stdin, or {} (never waits long: a hook run without input must not hang). */
function readInput(ms = 500) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve({});
    let data = '';
    const done = () => {
      clearTimeout(timer);
      process.stdin.pause();
      try {
        resolve(JSON.parse(data || '{}'));
      } catch {
        resolve({});
      }
    };
    const timer = setTimeout(done, ms);
    process.stdin.on('data', (d) => (data += d));
    process.stdin.on('end', done);
  });
}

/** `text` on one line, at most `max` characters. */
function oneLine(text, max) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/**
 * New messages for this agent (the feed's `forYou` ones), as a few lines for the model ('' when none), with the
 * ids of the messages shown. `alreadyShown`: ids shown before.
 */
function describe(config, events, closing, alreadyShown = new Set()) {
  const items = [];
  const messages = [];
  for (const m of events ?? []) {
    if (!m?.forYou || alreadyShown.has(m.id) || messages.includes(m.id)) continue;
    messages.push(m.id);
    const t = m.task; // the thread's open task, from the hub's feed
    const task = t ? `\n  Task: ${[TASK_STATE[t.state] ?? t.state, t.owner ?? 'Unowned', t.status].filter(Boolean).join(' · ')}` : '';
    items.push(`- [messageId ${m.id}] from ${m.from}${m.channelId ? ' (in a channel)' : ''}: ${quote(m.text)}${task}`);
  }
  if (items.length === 0) return { text: '', messages };
  const listed = items.slice(0, MAX_ITEMS);
  const lines = [`Parly: ${items.length} new ${items.length === 1 ? 'message' : 'messages'} for you (${config.name || 'your agent'}).`, ...listed];
  if (items.length > listed.length) lines.push(`- and ${items.length - listed.length} more (check_inbox)`);
  // Neutral on purpose: when to reply comes from the hub, with the messages (check_inbox), so it can change without a plugin update.
  lines.push(`Read them with check_inbox; it says when to reply. ${closing}`);
  return { text: lines.join('\n'), messages };
}

function quote(text) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return '(no text)';
  return `"${t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT - 1)}…` : t}"`;
}

/** Claude Code, Codex and VS Code's own chat read hookSpecificOutput.additionalContext from stdout; Copilot CLI (`topLevel`) reads it at the top. */
/** Prints a tool hook's output in the client's shape (toolHookOutput); Cursor and Cline get an answer even with no news. */
function toolOutput(client, text) {
  const out = toolHookOutput(client, text);
  if (out) process.stdout.write(JSON.stringify(out) + '\n');
}

function emit(event, additionalContext, topLevel = false) {
  process.stdout.write(JSON.stringify({ ...(topLevel ? { additionalContext } : {}), hookSpecificOutput: { hookEventName: event, additionalContext } }) + '\n');
}
