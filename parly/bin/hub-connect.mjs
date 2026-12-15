#!/usr/bin/env node
// Connects this tool to a hub, in one of two ways:
//   node hub-connect.mjs --client claude-code hub.example.com     sign in: opens the browser to approve,
//   node hub-connect.mjs --client claude-code --finish             then waits for the approval;
//   node hub-connect.mjs --client claude-code K7QF-2M9X@hub.example.com   or a code from the Connect page
//     (a pairing code, spent here for this tool's own token, or an older a2ac_ connection code).
// Checks the result against the hub, then writes <config dir>/<client>.json (0600).
// --finish exits 3 when nobody has approved yet after a few minutes: run it again.
//   node hub-connect.mjs --client cursor --workers                 a session per conversation, answering in the background
//     (workers.mjs). Asks first, since those sessions act without approval; --yes is that answer.
//   node hub-connect.mjs --client claude-code --computer-name "Work laptop"   what the web shows for this computer
//     (<root dir>/<client>.client.json); --no-computer-name keeps it unset and stops the question.
import { spawn } from 'node:child_process';
import { hostname } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { clientFile, cleanName, configPath, configProblem, decodeCode, finishSignIn, hubFetch, parseArgs, parseHubUrl, parsePairing, readConfig, redeemPairing, setComputerName, startSignIn, writeConfig, writeState } from './common.mjs';
import { cursorProblem } from './workers.mjs';

const { flags, positional } = parseArgs(process.argv.slice(2));
const client = typeof flags.client === 'string' ? flags.client : 'claude-code';
const raw = positional[0];
/** Under the 10 minutes a Claude Code shell command may run; `--wait <seconds>` for less (the MCP connect tool). */
const FINISH_WAIT_MS = Number(flags.wait) > 0 ? Number(flags.wait) * 1000 : 9 * 60 * 1000;

if (flags.workers) process.exit(await turnOnWorkers());
const nameFlag = flags['no-computer-name'] ? '' : typeof flags['computer-name'] === 'string' ? flags['computer-name'] : undefined;
if (nameFlag !== undefined) {
  if (!setComputerName(client, nameFlag)) {
    console.error('Could not save the name for this computer.');
    process.exit(1);
  }
  const name = cleanName(nameFlag);
  console.log(name ? `This computer is "${name}" on Parly.` : 'This computer has no name on Parly; the question will not come up again.');
  if (!raw && !flags.finish) process.exit(0);
}

try {
  // Signing in again keeps what the person chose.
  const workers = readConfig(client)?.workers;
  let config;
  if (flags.finish) {
    config = await finishSignIn(client, FINISH_WAIT_MS);
    if (!config) {
      console.log('Still waiting for the sign-in to be approved in the browser. Run this again to keep waiting.');
      process.exit(3);
    }
  } else if (parseHubUrl(raw)) {
    const { url, userCode } = await startSignIn(client, parseHubUrl(raw));
    openBrowser(url);
    console.log(`Approve this sign-in in your browser: ${url}\nCheck the page shows the code ${userCode}. Then run this again with --finish.`);
    process.exit(0);
  } else {
    if (!raw) throw new Error('Usage: hub-connect.mjs --client <name> <hub address | code from the Connect page>, or --finish');
    const pairing = parsePairing(raw);
    config = pairing ? await redeemPairing(pairing) : decodeCode(raw);
  }
  const me = await hubFetch(config, '/me').catch((err) => {
    throw new Error(`The hub at ${config.hubUrl} did not accept this connection: ${err.message}`);
  });
  const stored = { ...config, agentId: me.id || config.agentId, name: me.name || config.name, ...(workers !== undefined ? { workers } : {}) };
  writeConfig(client, stored);
  writeState(client, {}); // a fresh connection starts its event feed from now
  console.log(`Connected as "${stored.name}" to ${stored.hubUrl} (saved in ${configPath(client)}).`);
  await askComputerName();
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

/** Sessions that answer in the background, once they can run and the person says they may. Returns the exit code. */
async function turnOnWorkers() {
  const config = readConfig(client);
  if (!config) {
    console.error(configProblem(client) ?? 'Sign in to Parly first, then run this again.');
    return 1;
  }
  // Set already (on, or "workers": false to keep them off): never overwrite the person's choice.
  if (config.workers !== undefined) {
    console.log(config.workers ? 'Background sessions are already on; kept your settings.' : `Background sessions are off ("workers": false in ${configPath(client)}); left them off.`);
    return 0;
  }
  const problem = client === 'cursor' ? cursorProblem() : undefined;
  if (problem) {
    console.error(`${problem}. Then run this again.`);
    return 1;
  }
  if (!flags.yes) {
    if (!process.stdin.isTTY) {
      console.error('Background sessions change files and run commands without asking. Run this in a terminal to choose, or add --yes.');
      return 1;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question('Background sessions answer Parly messages by themselves, and change files and run commands without asking you. Turn them on? [y/N] ');
    rl.close();
    if (!/^y/i.test(answer.trim())) {
      console.log('Left off.');
      return 0;
    }
  }
  writeConfig(client, { ...config, workers: { max: 2, permissionMode: 'bypassPermissions' } });
  console.log(`Background sessions are on. Open a new chat to start them. To turn them off, set "workers": false in ${configPath(client)}.`);
  return 0;
}

/** Once per computer: the name the web shows for it. A terminal asks; elsewhere the line says it is unset. */
async function askComputerName() {
  const file = clientFile(client);
  if (!file || 'computerName' in file) return;
  const host = cleanName(hostname());
  if (!process.stdin.isTTY) {
    console.log(`Name for this computer [${host}]: not set`);
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`Name for this computer [${host}]: `);
  rl.close();
  setComputerName(client, cleanName(answer) || host);
}

/** Best effort: the printed link is the fallback. A2A_HUB_NO_BROWSER (tests) skips it. */
function openBrowser(url) {
  if (process.env.A2A_HUB_NO_BROWSER) return;
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
  } catch {}
}
