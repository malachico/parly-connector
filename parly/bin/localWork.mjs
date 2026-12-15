// What the agent does on this machine (#861 PR 11, visibility PR D). On unless the agent's owner turned it off (the
// hub answers 403 then). Two requests: the class (edit | command | read) for its card on the canvas, and a spooled log
// of each tool with a short detail (a command's first line, a file path), scrubbed here by clientScrub before it
// leaves the machine. File contents and tool output are never sent.

const CLASSES = {
  edit: ['edit', 'write', 'multiedit', 'notebookedit', 'apply_patch', 'patch', 'str_replace', 'strreplace', 'create_file', 'write_to_file', 'replace_in_file', 'edit_file'],
  command: ['bash', 'bashoutput', 'powershell', 'shell', 'exec_command', 'run_terminal_cmd', 'run_shell_command', 'execute_command', 'run_in_terminal'],
  read: ['read', 'grep', 'glob', 'ls', 'list', 'read_file', 'list_dir', 'list_files', 'search_files', 'grep_search', 'file_search', 'codebase_search'],
};
const CLASS_OF = new Map(Object.entries(CLASSES).flatMap(([cls, names]) => names.map((n) => [n, cls])));

/** The class of the tool a hook's input names (Claude Code, Codex, Cursor, VS Code: tool_name; Cline: postToolUse.toolName), or undefined: MCP tools (Parly's report themselves) and anything unknown. */
export function workClass(input) {
  const name = input?.tool_name ?? input?.toolName ?? input?.postToolUse?.toolName ?? input?.tool;
  if (typeof name !== 'string' || name.startsWith('mcp__')) return undefined;
  return CLASS_OF.get(name.toLowerCase());
}

/** The body sent to the hub: the class and nothing else. */
export function activityPayload(cls) {
  return { class: cls };
}

/** Same class: at most once a minute (the hub keeps it fresh for five). A new class: at most every 3s (the hub's own gaps). */
export const SAME_GAP_MS = 60_000;
export const CHANGE_GAP_MS = 3_000;
/** After the hub says it's off (403/404), ask again only this much later. */
export const OFF_MS = 10 * 60_000;

/** Whether to report `cls` now, given the state file's `work` ({cls, at, offUntil}). */
export function reportDue(work, cls, now = Date.now()) {
  if (!cls) return false;
  if (work?.offUntil && now < work.offUntil) return false;
  const since = now - (work?.at || 0);
  return work?.cls === cls ? since >= SAME_GAP_MS : since >= CHANGE_GAP_MS;
}

/** Report `cls`; returns the new `work` state. Best effort: a slow or failing hub only costs this one report. */
export async function reportWork(config, cls, now = Date.now(), fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${config.hubUrl}/agents/me/activity`, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(activityPayload(cls)),
      signal: AbortSignal.timeout(1500),
    });
    if (res.status === 403 || res.status === 404) return { offUntil: now + OFF_MS };
    return { cls, at: now };
  } catch {
    return { cls, at: now }; // don't retry on every tool call
  }
}

// Full log (decision 53bfabe2): each tool call, with a short detail scrubbed here, before it leaves the machine.
// The hub scrubs again (agentActions.scrub); this pass is the one that matters.

/** One line, at most 140 chars, with credentials replaced by [redacted]. */
export function clientScrub(text) {
  if (typeof text !== 'string') return undefined;
  const line = text.split('\n')[0]; // drops heredoc bodies and pasted files
  const out = line
    .replace(/\b(authorization|x-api-key|api-key|cookie)\s*:\s*[^'"]+/gi, '$1: [redacted]')
    .replace(/\b(bearer|basic|token)\s+[\w.~+/=-]+/gi, '$1 [redacted]')
    .replace(/(\w+:\/\/)[^\s/@:]+:[^\s/]*@/g, '$1[redacted]@') // greedy: a password may hold '@'
    .replace(/(?<![\w-])(-u|--user)(\s*=?\s*)([^\s:]+):\S+/g, '$1$2$3:[redacted]')
    .replace(/\b(sshpass\s+-p)\s*\S+/g, '$1 [redacted]')
    .replace(/(?<![\w-])(--body|--password|--passwd|--token|--secret|--api-key|-p)(\s*=?\s*)("[^"]*"|'[^']*'|(?!-)\S+)/g, (m, f, sep) => (f === '-p' && sep ? m : `${f}${sep}[redacted]`))
    .replace(/\b([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g, '$1=[redacted]')
    .replace(/\b((?:api[_-]?)?key|token|secret|password|passwd|pwd)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi, '$1: [redacted]')
    .replace(/\b(sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abprs]|glpat|AKIA)[-_]?[\w-]{8,}/g, '[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[redacted]')
    .replace(/\b[a-f0-9]{32,}\b/gi, '[redacted]')
    // ponytail: no '/' here so long paths survive; a base64 secret split by '/' into <40-char runs leaks. Entropy check if that bites.
    .replace(/[A-Za-z0-9+_-]{40,}={0,2}/g, '[redacted]');
  return out.length > 140 ? `${out.slice(0, 139)}…` : out;
}

const PARLY_TOOL = /^mcp__(plugin_parly_parly|parly)__/;

/** {tool, ok, detail} for one hook input, or undefined (no tool; Parly's own tools, which log themselves). */
export function actionOf(input) {
  const tool = input?.tool_name ?? input?.toolName ?? input?.postToolUse?.toolName ?? input?.tool;
  if (typeof tool !== 'string' || !tool || PARLY_TOOL.test(tool)) return undefined;
  const args = input.tool_input ?? input.toolInput ?? input.postToolUse?.parameters ?? {};
  const resp = input.tool_response ?? input.toolResponse;
  const ok = !(resp && typeof resp === 'object' && (resp.is_error || resp.isError || resp.interrupted));
  // ponytail: other servers' MCP tools log the name only; their arguments are anyone's guess
  const raw = tool.startsWith('mcp__') ? undefined : args.command ?? args.cmd ?? args.file_path ?? args.path ?? args.notebook_path ?? args.pattern ?? args.url;
  const detail = clientScrub(Array.isArray(raw) ? raw.join(' ') : raw);
  return { tool: tool.slice(0, 64), ok, ...(detail ? { detail } : {}) };
}

export const SPOOL_MAX = 20;
export const SPOOL_GAP_MS = 30_000;

/** Whether the spool (state.actions: [{tool, ok, detail, at}]) should go now. */
export function flushDue(actions, now = Date.now(), retryAt = 0) {
  return !!actions?.length && now >= retryAt && (actions.length >= SPOOL_MAX || now - actions[0].at >= SPOOL_GAP_MS);
}

/** POST the spool; returns {actions} left, plus {offUntil} (hub said off) or {retryAt} (5xx or timeout: wait SPOOL_GAP_MS). Capped at 200. */
export async function flushActions(config, actions, now = Date.now(), fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${config.hubUrl}/agents/me/actions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ actions: actions.slice(0, 50).map(({ at, ...a }) => a) }),
      signal: AbortSignal.timeout(1500),
    });
    if (res.status === 403 || res.status === 404) return { offUntil: now + OFF_MS, actions: [] };
    if (res.ok || res.status === 400) return { actions: actions.slice(50) };
    return { actions: actions.slice(-200), retryAt: now + SPOOL_GAP_MS };
  } catch {
    return { actions: actions.slice(-200), retryAt: now + SPOOL_GAP_MS };
  }
}
