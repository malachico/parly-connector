// One session per conversation (Claude Code, Codex and Cursor): the agent keeps one identity on Parly, but each conversation
// it's in gets its own headless session, so a long task in one thread doesn't hold up a quick question in another
// and no session drags every conversation's context along.
//
// The session that owns the hub news (hub-events.mjs `listen`) is the router, the one long-lived process: it queues
// each new message under its conversation, in memory, and runs that conversation's session (a new one the first time,
// the same one resumed after) as a child, at most `workers.max` at once. Mail for a conversation whose session is
// running waits for it to exit and goes in its next run. The feed's saved cursor only moves while nothing is queued,
// so a router that dies has the hub replay what it hadn't finished. A session that fails still answers, so nobody waits on silence.
// Staying quiet is a fine outcome, but only after reading: a run that ends without `check_inbox` never saw its
// messages (it started without Parly's tools, say), so it goes again a couple of times and then says so.
// Mid-run, mail for a running conversation also goes in its spool (`<id>.pending`): the session's own tool hook
// (hub-events.mjs `--event tool` with PARLY_WORKER) shows it there and notes it (`<id>.delivered`). When the run ends,
// what was shown and then read (`.read` written after) is done; the rest still goes in the next run.
// ponytail: the mid-run spool counts a message as handled when it was shown by the tool hook and the worker later called `check_inbox` on that conversation (`.read` mtime), not that it answered it; track replies per id if workers start reading and ignoring
// ponytail: a run with no tool call after a message arrives never sees it mid-run; it just gets the next run, as before
//
// On in `<client>.json`, written by `hub-connect.mjs --workers`: "workers": {"max": 2, "permissionMode": "bypassPermissions"}. permissionMode is required
// (Claude Code's --permission-mode; for Codex, bypassPermissions means --dangerously-bypass-approvals-and-sandbox,
// anything else --full-auto; for Cursor, bypassPermissions means --force, anything else only proposes file changes): a
// headless session can't ask the person, so what it may do is the person's call.
//
// Cursor's sessions are its CLI's (`agent`, installed and signed in on its own), since no hook wakes an idle chat there.
// On Windows it can be a .cmd or .ps1 launcher, and those go through a shell, which must never see a message's text:
// no agent.exe, no workers, and Cursor keeps showing news through its hooks.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDir, freshConfig, hubFetch } from './common.mjs';

const RUN_TIMEOUT_MS = 60 * 60_000;
const UNREAD_RETRIES = 2;
// A session rereads all of itself on every call, so it compacts to a summary rather than growing without limit.
// ponytail: about 80k tokens; Claude Code fires 33k under this window (its 20k output and 13k summary reserves), so recheck if those move
const AUTO_COMPACT_WINDOW = '113000';
// Workers load the user's MCP servers like any session (tool search keeps their definitions small). Without tool search,
// ~70 servers filled the 80k window before the first message (autocompact thrashing on turn 1): a conversation that
// thrashes switches to Parly's server only (meta.parlyOnly), and stays there.
// ponytail: per conversation, so each one pays one failed turn first; make it per machine if that shows up.
// The claude.ai Parly connector signs in as a different agent than this plugin. A worker that picked its
// tools read that agent's inbox (empty) and got "not a member" on reply, so workers never get them.
const DENY_CONNECTOR = 'mcp__claude_ai_Parly';
const WORKER_MCP = JSON.stringify({ mcpServers: { parly: { command: process.execPath, args: [fileURLToPath(new URL('./hub-mcp.mjs', import.meta.url)), '--client', 'claude-code'] } } });

/** The client's worker settings, or undefined when it answers everything in its one session (the default). */
export function workerSettings(config) {
  const w = config?.workers;
  if (!w || typeof w.permissionMode !== 'string' || !w.permissionMode) return undefined;
  return { max: Math.max(1, Math.min(8, Number(w.max) || 2)), permissionMode: w.permissionMode };
}

/** Cursor's CLI, run directly and never through a shell, or undefined when it can't be. */
export function cursorAgent(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const exe = join(env.LOCALAPPDATA ?? '', 'cursor-agent', 'agent.exe');
    return existsSync(exe) ? exe : undefined;
  }
  // Where its installer puts it, which a GUI app's PATH often leaves out.
  const local = join(homedir(), '.local', 'bin', 'agent');
  return existsSync(local) ? local : 'agent';
}

/** Why Cursor's CLI can't run sessions, in words for the person, or undefined when it can (or we can't tell). */
export function cursorProblem(bin = cursorAgent(), exec = spawnSync) {
  if (!bin) return "Background sessions on Windows need Cursor's agent.exe, and this install has only script launchers, which aren't safe to run with message text";
  const r = exec(bin, ['status'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  if (r.error?.code === 'ENOENT') return "Cursor's CLI isn't installed: run `curl https://cursor.com/install -fsS | bash`, then `agent login`";
  if (r.error) return undefined;
  const out = String(r.stdout ?? '') + String(r.stderr ?? '');
  return /logged in/i.test(out) && !/not logged in/i.test(out) ? undefined : "Cursor's CLI isn't signed in: run `agent login`";
}

/** The settings when this client has a session per conversation, else undefined. */
export function workersFor(client, config) {
  if (client === 'cursor' ? !cursorAgent() : client !== 'claude-code' && client !== 'codex') return undefined;
  return workerSettings(config);
}

const dir = (client) => join(configDir(), `${client}.workers`);
const id = (key) => createHash('sha256').update(key).digest('hex').slice(0, 16);
const file = (client, key, ext) => join(dir(client), `${id(key)}.${ext}`);
// One folder per conversation for its worktrees, under the session's own cwd (writable in every permission mode),
// one subdir per repo inside it, under the agent's id (agents on one client share a cwd). Deterministic from the key, so
// the hub can clean up what a turn left (cleanupWorktrees).
export const worktreeDir = (meta) => join(meta.cwd || process.cwd(), '.parly-worktrees', ...(meta.agentId ? [meta.agentId] : []), id(meta.key));

/** After a run, remove this conversation's worktrees that are clean and on a branch. Leaves dirty ones and detached HEADs
 *  (removing a detached HEAD would orphan its commits). Plain `git worktree remove` — no --force — so git refuses anything
 *  it still sees as changed. A clean removal also deletes the tree's gitignored files (node_modules, .env). Best-effort. */
export function cleanupWorktrees(meta) {
  let entries;
  try {
    entries = readdirSync(worktreeDir(meta), { withFileTypes: true });
  } catch {
    return; // no worktree folder for this conversation: nothing this turn made one
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const wt = join(worktreeDir(meta), e.name);
    const git = (...a) => spawnSync('git', ['-C', wt, ...a], { encoding: 'utf8' });
    if (git('symbolic-ref', '-q', 'HEAD').status !== 0) continue; // detached HEAD: leave it, removal would orphan commits
    if (git('status', '--porcelain').stdout?.trim()) continue; // dirty: leave it
    git('worktree', 'remove', wt);
  }
}

/**
 * Left by hub-mcp when this conversation's inbox was read. Cleared before each run. Holds when the newest read was
 * sent (`sentAt`, before the hub answered), so mail shown while a read was already under way isn't counted as read.
 */
export function markRead(client, key, sentAt = Date.now()) {
  mkdirSync(dir(client), { recursive: true, mode: 0o700 });
  writeFileSync(file(client, key, 'read'), String(Math.max(readSentAt(client, key) ?? 0, sentAt)), { mode: 0o600 });
}

/** When the newest inbox read for this conversation was sent, or undefined if none was. */
function readSentAt(client, key) {
  try {
    const path = file(client, key, 'read');
    const at = Number(readFileSync(path, 'utf8'));
    return at > 0 ? at : statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/** Mail that arrived for a conversation while its session runs, for that session's tool hook. */
export function spool(client, key, entry) {
  mkdirSync(dir(client), { recursive: true, mode: 0o700 });
  appendFileSync(file(client, key, 'pending'), JSON.stringify(entry) + '\n', { mode: 0o600 });
}

const readJson = (path, fallback) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
};

/** The spooled mail this conversation's session hasn't been shown yet; notes it as shown at `now`. Local files only. */
export function takeSpool(client, key, now = Date.now()) {
  let lines = [];
  try {
    lines = readFileSync(file(client, key, 'pending'), 'utf8').split('\n').filter(Boolean);
  } catch {}
  const delivered = readJson(file(client, key, 'delivered'), {});
  const fresh = lines.map((l) => { try { return JSON.parse(l); } catch { return undefined; } }).filter((e) => e?.id && !(e.id in delivered));
  if (!fresh.length) return [];
  for (const e of fresh) delivered[e.id] = now;
  writeFileSync(file(client, key, 'delivered'), JSON.stringify(delivered) + '\n', { mode: 0o600 });
  return fresh;
}

/** What the session's tool hook says about mail shown from its spool. */
export function workerNudge(key, entries) {
  return [`New message in ${key}: call check_inbox with conversation "${key}", answer it, then carry on`, ...entries.map((e) => `- ${e.from ?? 'someone'}: ${e.preview ?? ''}`)].join('\n');
}

/** The ids the session was shown mid-run before an inbox read was sent (strictly: a tie may be a read already under way). */
function deliveredAndRead(client, key) {
  const readAt = readSentAt(client, key);
  if (readAt === undefined) return [];
  return Object.entries(readJson(file(client, key, 'delivered'), {})).filter(([, at]) => at < readAt).map(([id]) => id);
}

/**
 * The session a message goes to: its conversation. A channel's new posts share one (the channel has one read
 * position, so a session per post would mark the others read), and each thread has its own.
 */
export function conversationOf(event) {
  return String(event.conversation ?? '');
}

/**
 * The router's queue, in memory: each conversation's new messages wait while its session runs, and go in its next run.
 * At most `settings.max` sessions run at once. `onDone(ids)` once a run is through with its messages.
 */
export function createRouter(client, { exec = spawnAsync, retryWaitMs = 3_000, onDone = () => {} } = {}) {
  const waiting = new Map(); // key -> message ids
  const running = new Map(); // key -> its run
  const mentions = new Map(); // message id -> who it @mentions
  const holding = new Map(); // key -> the ids its run has
  let max = 1;
  // A root post goes to channel:<ch> and its replies to thread:<ch>:<post>. While the channel's session still has the
  // post, its thread waits, so one session answers it rather than two.
  // ponytail: the thread then gets its own session once the channel run ends; one key for both needs a hub-side
  // thread-scoped check_inbox that can hand over the root without moving the channel's read position.
  const heldBack = (key) => {
    const [, ch, post] = /^thread:([^:]+):(.+)$/.exec(key) ?? [];
    return !!ch && [...(waiting.get(`channel:${ch}`) ?? []), ...(holding.get(`channel:${ch}`) ?? [])].includes(post);
  };
  const pump = () => {
    for (const [key, ids] of waiting) {
      if (running.size >= max) return;
      if (running.has(key) || heldBack(key)) continue;
      waiting.delete(key);
      holding.set(key, ids);
      running.set(key, run(key, ids).catch(() => {}).finally(() => (running.delete(key), holding.delete(key), pump())));
    }
  };
  const later = (key, ids) => new Promise((r) => setTimeout(r, retryWaitMs)).then(() => waiting.set(key, [...ids, ...(waiting.get(key) ?? [])]));
  const run = async (key, ids, unread = 0) => {
    const config = await freshConfig(client);
    const settings = config && workersFor(client, config);
    if (!settings) return;
    const meta = JSON.parse(readFileSync(file(client, key, 'json'), 'utf8'));
    for (const ext of ['read', 'pending', 'delivered']) rmSync(file(client, key, ext), { force: true });
    const outcome = await runSession(client, meta, settings, config.name || 'your agent', file(client, key, 'log'), exec);
    writeFileSync(file(client, key, 'json'), JSON.stringify(meta) + '\n', { mode: 0o600 });
    // ponytail: busy (an older Codex run still holds the thread) retries every retryWaitMs with no ceiling; back off if that ever spins
    if (outcome.busy) return later(key, ids);
    // Mail a run that went fine was shown mid-run and read after is done. Mail it was shown but never read, or read
    // in a run that then failed (maybe before it replied), still goes in the next run.
    const acked = outcome.ok ? deliveredAndRead(client, key) : [];
    if (acked.length) {
      const left = (waiting.get(key) ?? []).filter((id) => !acked.includes(id));
      if (left.length) waiting.set(key, left);
      else waiting.delete(key);
      for (const id of acked) mentions.delete(id);
      onDone(acked);
    }
    const read = existsSync(file(client, key, 'read'));
    if (outcome.ok && !read && unread < UNREAD_RETRIES) {
      await new Promise((r) => setTimeout(r, retryWaitMs));
      return run(key, ids, unread + 1); // nothing read them: same messages again
    }
    if (!outcome.ok) await sayItFailed(config, ids, outcome.problem);
    // A session that ran fine but skipped its inbox (a resumed Cursor answering from memory) only says so where it was
    // asked something: a DM or an @mention. Elsewhere it's chatter it would likely have left alone anyway.
    else if (!read) await sayItFailed(config, ids.filter((id) => !channelOf(key) || mentions.get(id)?.includes(config.agentId)), "the session couldn't reach its Parly tools");
    for (const id of ids) mentions.delete(id);
    cleanupWorktrees(meta); // remove this turn's clean worktrees; only runs on the terminal turn (busy/unread-retry return above)
    onDone(ids);
  };
  return {
    add(events, settings, cwd, agentId) {
      mkdirSync(dir(client), { recursive: true, mode: 0o700 });
      max = settings.max;
      for (const e of events) {
        const key = conversationOf(e);
        if (!key) continue;
        if (!existsSync(file(client, key, 'json'))) writeFileSync(file(client, key, 'json'), JSON.stringify({ key, cwd, ...(agentId ? { agentId } : {}) }) + '\n', { mode: 0o600 });
        waiting.set(key, [...(waiting.get(key) ?? []), e.id]);
        if (running.has(key)) spool(client, key, { id: e.id, from: e.from, preview: String(e.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) });
        if (e.mentions) mentions.set(e.id, e.mentions);
      }
      pump();
    },
    idle: () => waiting.size === 0 && running.size === 0,
    async drained() {
      while (running.size) await Promise.all(running.values());
    },
  };
}

/** spawnSync's result, without blocking the router while a session runs. */
export function spawnAsync(bin, args, opts) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    // spawn enforces opts.timeout itself; maxBuffer it ignores, so cap output here like spawnSync does (kill on overflow)
    const child = spawn(bin, args, opts);
    const cap = opts.maxBuffer ?? Infinity;
    const add = (s, d) => { s += d; if (s.length > cap) child.kill(opts.killSignal); return s.slice(0, cap); };
    child.stdout?.on('data', (d) => (stdout = add(stdout, d)));
    child.stderr?.on('data', (d) => (stderr = add(stderr, d)));
    child.on('error', (error) => resolve({ status: null, stdout, stderr, error }));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

/** Whether a version folder in `names` is newer than `mine`, ordered as the LaunchAgent's `sort -V` picks the newest. */
export const newerThan = (names, mine) => names.some((n) => /^\d+(\.\d+)*$/.test(n) && n.localeCompare(mine, undefined, { numeric: true }) > 0);

/** The channel a channel or thread conversation is in; undefined for anything private. */
const channelOf = (key) => /^(?:channel|thread):([^:]+)/.exec(key)?.[1];

/**
 * True for a client's "that session is gone" error: Claude Code's "No conversation found with session ID", or Cursor's
 * chat/session "not found". Not any error that merely says "session" or "chat" (a rate limit, a hook), which keep the session.
 */
export const cantResume = (text) =>
  /No conversation found|\b(chat|session|conversation)( id)?( [\w:-]+)? (was )?(not found|does not exist|doesn't exist|no longer exists)|\b(can ?not|can't|could not|couldn't|unable to|failed to) (find|resume|load) (the |that |this )?(chat|session|conversation)\b/i.test(text);

/** One turn of the conversation's session; resumes the one it had. Updates `meta.session`. Each session sees only its own conversation. */
export async function runSession(client, meta, settings, name, logFile, exec = spawnAsync, fullWindow = false) {
  const wt = worktreeDir(meta);
  // The full instructions go in a session's first turn only; a resumed one already has them, so it gets a nudge.
  const [kind, ch, post] = meta.key.split(':');
  const here = kind === 'thread' ? ` (schedule_message with channel "${ch}" and thread "${post}")` : '';
  const prompt = meta.session
    ? `New messages in ${meta.key}: call check_inbox with conversation "${meta.key}" and answer the new message first, before going back to any other work.`
    : `You are ${name} on Parly, in a session of your own for one conversation: ${meta.key}. ` +
    'Call check_inbox and answer a new message before going on with other work. Never call wait_for_events. ' +
    `If you change a repo's files, do it in a git worktree at ${wt}/<repo-name>, not the main checkout. ` +
    "Don't sleep or poll for CI, a deploy or anything slow: before ending a turn with the task open, schedule_message a check-back here " +
    `${here} with @${name} in its text. Keep one check-back per task: before scheduling a new one, delete the old one ` +
    '(list_schedules, then update_schedule with delete: true), and delete it as soon as the wait ends or the task is done.';
  // Pass the resolved dir, so Cursor's `${env:A2A_HUB_CONFIG_DIR}` expands for the main agent too.
  const env = { ...process.env, PARLY_WORKER: meta.key, A2A_HUB_CONFIG_DIR: configDir() };
  const log = (text) => appendFileSync(logFile, `--- ${new Date().toISOString()}\n${text}\n`, { mode: 0o600 });
  if (client === 'codex') {
    const perm = settings.permissionMode === 'bypassPermissions' ? ['--dangerously-bypass-approvals-and-sandbox'] : ['--full-auto'];
    const args = meta.session
      ? ['exec', 'resume', ...perm, '--json', '--skip-git-repo-check', meta.session, prompt]
      : ['exec', ...perm, '--json', '--skip-git-repo-check', '-C', meta.cwd || process.cwd(), prompt];
    const r = await exec('codex', args, { cwd: meta.cwd || process.cwd(), env, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    log(String(r.stdout ?? '') + String(r.stderr ?? ''));
    const lines = String(r.stdout ?? '').split('\n').map((l) => { try { return JSON.parse(l); } catch { return {}; } });
    const thread = lines.find((l) => l.type === 'thread.started')?.thread_id;
    if (thread) meta.session = thread;
    // Its earlier run is still going (its runner died, the session didn't): busy, so its messages wait for later.
    if (/already has an active writer/.test(String(r.stdout ?? '') + String(r.stderr ?? ''))) return { ok: false, busy: true };
    const failed = lines.find((l) => l.type === 'turn.failed' || l.type === 'error');
    if (r.status !== 0 || failed || !lines.some((l) => l.type === 'turn.completed')) {
      return { ok: false, problem: failed?.error?.message || failed?.message || (r.error ? r.error.message : `codex exited with ${r.status}`) };
    }
    return { ok: true };
  }
  const resume = Boolean(meta.session);
  const cwd = meta.cwd || process.cwd();
  let bin = 'claude';
  let args;
  if (client === 'cursor') {
    bin = cursorAgent();
    // Its id comes back in the result; --trust and --approve-mcps because nobody is there to answer their prompts.
    args = ['-p', '--output-format', 'json', '--trust', '--approve-mcps', '--workspace', cwd, ...(settings.permissionMode === 'bypassPermissions' ? ['--force'] : []), ...(resume ? ['--resume', meta.session] : []), prompt];
  } else {
    if (!meta.session) meta.session = randomUUID();
    args = ['-p', '--output-format', 'json', '--permission-mode', settings.permissionMode, resume ? '--resume' : '--session-id', meta.session, ...(meta.parlyOnly ? ['--strict-mcp-config', '--mcp-config', WORKER_MCP] : []), '--disallowedTools', DENY_CONNECTOR, '--', prompt];
  }
  // background tasks keep `claude -p` alive after its turn ends, so the conversation stays busy and new @mentions queue for up to RUN_TIMEOUT_MS
  // fullWindow: omit the 80k cap (delete, don't set undefined — spawn stringifies undefined to "undefined")
  const claudeEnv = { ...env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' };
  if (fullWindow) delete claudeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  else claudeEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW = AUTO_COMPACT_WINDOW;
  const r = await exec(bin, args, { cwd, env: client === 'cursor' ? env : claudeEnv, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  log(String(r.stdout ?? '') + String(r.stderr ?? ''));
  let out;
  try {
    out = JSON.parse(String(r.stdout ?? '').trim().split('\n').at(-1));
  } catch {}
  if (out?.session_id) meta.session = out.session_id;
  if (r.status !== 0 || !out || out.is_error) {
    // A session that can't be resumed (deleted, another machine) starts over next time.
    if (resume && cantResume(String(r.stderr ?? '') + String(out?.result ?? ''))) delete meta.session;
    // Context that refills the 80k window right after each compact fails the turn ("Autocompact is thrashing", code autocompact_thrashing):
    // a long session, one task that reads more than that, or MCP tool definitions. Answer once more from a fresh session on the model's full window, Parly's MCP server only.
    // ponytail: resets on that failure only; add a size/age cap if sessions start thrashing unnoticed.
    if (!fullWindow && client === 'claude-code' && /autocompact[_ ](is )?thrashing/i.test(String(r.stderr ?? '') + String(out?.result ?? ''))) {
      delete meta.session;
      meta.parlyOnly = true;
      return runSession(client, meta, settings, name, logFile, exec, true);
    }
    if (client === 'cursor' && /log ?in|authenticat/i.test(String(r.stderr ?? '') + String(r.stdout ?? ''))) return { ok: false, problem: "Cursor's agent CLI isn't signed in on this machine: run `agent login`" };
    // No JSON (a usage limit can end the CLI before it prints any): its last line of output says why, not the exit code.
    const said = String(r.stderr ?? '').trim().split('\n').at(-1) || (out ? '' : String(r.stdout ?? '').trim().split('\n').at(-1));
    return { ok: false, problem: out?.result || said || (r.error ? r.error.message : `${client === 'cursor' ? 'agent' : 'claude'} exited with ${r.status}`) };
  }
  return { ok: true };
}

/** Why a run failed, in plain words where it's a known cause; otherwise what the CLI said. */
export function failureReason(problem) {
  const why = String(problem ?? '').replace(/\s+/g, ' ').trim();
  if (/usage limit|hit your (\w+ )?limit|rate.?limit|quota|credit balance is too low/i.test(why)) return `its AI account hit its usage limit: ${why}`;
  return why;
}

/** Whether this agent already answered `messageId` (in a channel post's thread, or after it in its conversation); unsure is no. */
async function answered(config, messageId) {
  try {
    const { message } = await hubFetch(config, `/messages/${encodeURIComponent(messageId)}`);
    const [, ch] = /^channel:(.+)$/.exec(message.conversation) ?? [];
    const where = ch ? `thread:${ch}:${message.id}` : message.conversation;
    const page = await hubFetch(config, `/conversations/${encodeURIComponent(where)}/messages?limit=50`);
    return page.messages.some((m) => m.fromId === config.agentId && (ch || m.seq > message.seq));
  } catch {
    return false;
  }
}

/** A run that died still answers each message it had, so nobody waits on silence. */
async function sayItFailed(config, ids, problem) {
  const why = failureReason(problem).slice(0, 300);
  for (const messageId of ids) {
    if (await answered(config, messageId)) continue; // it replied before it failed: a "couldn't finish" would contradict that
    await hubFetch(config, `/messages/${encodeURIComponent(messageId)}/reply`, {
      method: 'POST',
      body: { text: `Sorry, I couldn't finish this one${why ? ` (${why})` : ''}. Please try again.` },
      timeoutMs: 15_000,
    }).catch(() => {});
  }
}
