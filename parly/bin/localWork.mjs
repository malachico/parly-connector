// What kind of local work the agent is doing, for its card on the canvas (#861 PR 11). Off unless the agent's owner
// turned it on (the hub answers 403 otherwise, and 404 while the hub's agentActivity flag is off). The hook sends a
// class (edit | command | read) and nothing else: never the tool's arguments, so no path, command or file content
// leaves the machine. The hub words it ("Editing files") and only refreshes what the agent is already shown doing.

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
