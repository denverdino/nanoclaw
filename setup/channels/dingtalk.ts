/**
 * DingTalk channel flow for setup:auto.
 *
 * `runDingtalkChannel(displayName)` owns the full branch from credential
 * collection through the welcome DM:
 *
 *   1. Ask if they have a DingTalk robot already; walk them through
 *      creating one in the DingTalk Developer Console if not
 *   2. Collect Client ID (AppKey) — format-validated
 *   3. Collect Client Secret (AppSecret) — password prompt
 *   4. Validate credentials by requesting an access token
 *   5. Install the adapter via setup/add-dingtalk.sh (non-interactive)
 *   6. Auto-discover the operator's DingTalk userId from the first message
 *   7. Ask for the messaging-agent name (defaulting to "Nano")
 *   8. Wire the agent via scripts/init-first-agent.ts
 *
 * All output obeys the three-level contract: clack UI for the user,
 * structured entries in logs/setup.log, full raw output in per-step files
 * under logs/setup-steps/. See docs/setup-flow.md.
 */
import fs from 'fs';
import path from 'path';

import * as p from '@clack/prompts';
import k from 'kleur';

import * as setupLog from '../logs.js';
import { brightSelect } from '../lib/bright-select.js';
import { confirmThenOpen } from '../lib/browser.js';
import { askOperatorRole } from '../lib/role-prompt.js';
import { ensureAnswer, fail, runQuietChild } from '../lib/runner.js';

const DEFAULT_AGENT_NAME = 'Nano';
const DINGTALK_API = 'https://api.dingtalk.com';
const DINGTALK_USER_ID_POLL_INTERVAL = 2000; // 2 seconds
const DINGTALK_USER_ID_TIMEOUT = 120_000; // 2 minutes

export async function runDingtalkChannel(displayName: string): Promise<void> {
  const hasRobot = await askHasRobot();
  if (!hasRobot) {
    await walkThroughRobotCreation();
  }

  const clientId = await collectClientId();
  const clientSecret = await collectClientSecret();
  await validateCredentials(clientId, clientSecret);

  const install = await runQuietChild(
    'dingtalk-install',
    'bash',
    ['setup/add-dingtalk.sh'],
    {
      running: 'Connecting DingTalk…',
      done: 'DingTalk connected.',
    },
    {
      env: {
        DINGTALK_CLIENT_ID: clientId,
        DINGTALK_CLIENT_SECRET: clientSecret,
      },
      extraFields: {
        CLIENT_ID: clientId,
      },
    },
  );
  if (!install.ok) {
    await fail(
      'dingtalk-install',
      "Couldn't connect DingTalk.",
      'See logs/setup-steps/ for details, then retry setup.',
    );
  }

  // Discover userId AFTER the adapter is installed and running — the
  // operator must send a message so the Stream adapter can log the
  // real senderStaffId.
  const { userId, senderName } = await discoverUserId();

  const role = await askOperatorRole('DingTalk');
  setupLog.userInput('dingtalk_role', role);

  const agentName = await resolveAgentName();

  const init = await runQuietChild(
    'init-first-agent',
    'pnpm',
    [
      'exec', 'tsx', 'scripts/init-first-agent.ts',
      '--channel', 'dingtalk',
      '--user-id', `dingtalk:${userId}`,
      '--platform-id', userId,
      '--display-name', displayName,
      '--agent-name', agentName,
      '--role', role,
    ],
    {
      running: `Connecting ${agentName} to your DingTalk…`,
      done: `${agentName} is ready. Check DingTalk for a welcome message.`,
    },
    {
      extraFields: {
        CHANNEL: 'dingtalk',
        AGENT_NAME: agentName,
        PLATFORM_ID: userId,
      },
    },
  );
  if (!init.ok) {
    await fail(
      'init-first-agent',
      `Couldn't finish connecting ${agentName}.`,
      'You can retry later with `/manage-channels`.',
    );
  }
}

async function askHasRobot(): Promise<boolean> {
  const answer = ensureAnswer(
    await brightSelect({
      message: 'Do you already have a DingTalk robot?',
      options: [
        { value: 'yes', label: 'Yes, I have the Client ID and Secret ready' },
        { value: 'no', label: "No, walk me through creating one" },
      ],
    }),
  );
  return answer === 'yes';
}

async function walkThroughRobotCreation(): Promise<void> {
  const url = 'https://open.dingtalk.com/document/orgapp/create-orgapp';
  p.note(
    [
      "You'll create a DingTalk robot in the Developer Console. It takes about two minutes.",
      '',
      '  1. Go to open.dingtalk.com and sign in',
      '  2. Create an enterprise internal application (企业内部应用)',
      '  3. In the app settings, add the "Robot" capability (添加机器人能力)',
      '  4. Under robot settings, set the message mode to "Stream" (消息接收模式 → Stream 模式)',
      '  5. Copy the Client ID (AppKey) and Client Secret (AppSecret)',
      '     from the application\'s basic info page (应用信息 → 凭证与基础信息)',
      '',
      k.dim(url),
    ].join('\n'),
    'Create a DingTalk robot',
  );
  await confirmThenOpen(url, 'Press Enter to open the DingTalk Developer Console');

  ensureAnswer(
    await p.confirm({
      message: 'Got your Client ID and Client Secret?',
      initialValue: true,
    }),
  );
}

async function collectClientId(): Promise<string> {
  const answer = ensureAnswer(
    await p.text({
      message: 'Paste your Client ID (AppKey)',
      validate: (v) => {
        const t = (v ?? '').trim();
        if (!t) return 'Client ID is required';
        if (t.length < 10) return "That doesn't look like a DingTalk Client ID";
        return undefined;
      },
    }),
  );
  const clientId = (answer as string).trim();
  setupLog.userInput('dingtalk_client_id', `${clientId.slice(0, 6)}…`);
  return clientId;
}

async function collectClientSecret(): Promise<string> {
  const answer = ensureAnswer(
    await p.password({
      message: 'Paste your Client Secret (AppSecret)',
      validate: (v) => {
        const t = (v ?? '').trim();
        if (!t) return 'Client Secret is required';
        if (t.length < 10) return "That doesn't look like a DingTalk Client Secret";
        return undefined;
      },
    }),
  );
  const secret = (answer as string).trim();
  setupLog.userInput(
    'dingtalk_client_secret',
    `${secret.slice(0, 4)}…${secret.slice(-4)}`,
  );
  return secret;
}

async function validateCredentials(clientId: string, clientSecret: string): Promise<void> {
  const s = p.spinner();
  const start = Date.now();
  s.start('Checking your credentials…');
  try {
    const res = await fetch(`${DINGTALK_API}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
    });
    const data = (await res.json()) as {
      accessToken?: string;
      expireIn?: number;
      code?: string;
      message?: string;
    };
    const elapsedS = Math.round((Date.now() - start) / 1000);
    if (res.ok && data.accessToken) {
      s.stop(`Credentials verified. ${k.dim(`(${elapsedS}s)`)}`);
      setupLog.step('dingtalk-validate', 'success', Date.now() - start, {});
      return;
    }
    const reason = data.message ?? `HTTP ${res.status}`;
    s.stop(`DingTalk didn't accept those credentials: ${reason}`, 1);
    setupLog.step('dingtalk-validate', 'failed', Date.now() - start, {
      ERROR: reason,
    });
    await fail(
      'dingtalk-validate',
      "DingTalk didn't accept those credentials.",
      'Double-check your Client ID and Secret in the Developer Console, then retry setup.',
    );
  } catch (err) {
    const elapsedS = Math.round((Date.now() - start) / 1000);
    s.stop(`Couldn't reach DingTalk. ${k.dim(`(${elapsedS}s)`)}`, 1);
    const message = err instanceof Error ? err.message : String(err);
    setupLog.step('dingtalk-validate', 'failed', Date.now() - start, {
      ERROR: message,
    });
    await fail(
      'dingtalk-validate',
      "Couldn't reach DingTalk.",
      'Check your internet connection and retry setup.',
    );
  }
}

// ─── Auto-discover DingTalk userId from the first message ─────────────

/**
 * Instead of asking the operator to manually find and paste their DingTalk
 * staffId (which is an internal identifier like "manager6465" that's hard to
 * locate), we wait for them to send a message to the robot. The adapter logs
 * the real senderStaffId in nanoclaw.log, so we poll the log file to extract
 * it automatically.
 *
 * Falls back to a manual prompt if no message arrives within the timeout.
 */
async function discoverUserId(): Promise<{ userId: string; senderName: string }> {
  p.note(
    [
      'The setup needs your real DingTalk user ID (an internal identifier',
      'like "manager6465" that\'s hard to find manually).',
      '',
      '  The easiest way: send any message (like "hi") to your DingTalk',
      '  robot right now. The adapter will discover your user ID automatically.',
      '',
      k.dim('Waiting for your message…'),
    ].join('\n'),
    'Discover your DingTalk user ID',
  );

  const s = p.spinner();
  s.start('Waiting for your message on DingTalk…');

  const discovered = await pollForDingtalkUserId();

  if (discovered) {
    s.stop(`Found your DingTalk user ID: ${k.cyan(discovered.userId)} (${discovered.senderName})`);
    setupLog.userInput('dingtalk_user_id', discovered.userId);
    return discovered;
  }

  s.stop('Timed out waiting for a DingTalk message.', 1);

  // Fallback: manual prompt
  p.note(
    [
      'No message was received within 2 minutes. You can enter your',
      'DingTalk user ID manually instead.',
      '',
      '  DingTalk Admin Console (管理后台) → 通讯录 → find yourself → copy the userId',
      '',
      k.dim('The userId is typically an alphanumeric string like "manager4220"'),
    ].join('\n'),
    'Manual DingTalk user ID',
  );

  const answer = ensureAnswer(
    await p.text({
      message: 'Paste your DingTalk user ID',
      validate: (v) => {
        const t = (v ?? '').trim();
        if (!t) return 'User ID is required';
        return undefined;
      },
    }),
  );
  const userId = (answer as string).trim();
  setupLog.userInput('dingtalk_user_id', userId);
  return { userId, senderName: userId };
}

/**
 * Poll logs/nanoclaw.log for a "DingTalk: message received" line that
 * contains the senderStaffId (platformId). Returns the userId and
 * senderName extracted from the log, or null if timed out.
 *
 * The log line format (from pinopretty) looks like:
 *   [HH:MM:SS] INFO DingTalk: message received sender="denverdino" platformId="manager6465" msgtype="text" isGroup=false
 */
async function pollForDingtalkUserId(): Promise<{ userId: string; senderName: string } | null> {
  const logPath = path.join(process.cwd(), 'logs', 'nanoclaw.log');
  const start = Date.now();
  // Remember the log file size at entry so we only scan newly appended lines.
  let lastSize = 0;
  try {
    lastSize = fs.statSync(logPath).size;
  } catch {
    // Log file may not exist yet (service hasn't started). Start from 0.
  }

  while (Date.now() - start < DINGTALK_USER_ID_TIMEOUT) {
    await sleep(DINGTALK_USER_ID_POLL_INTERVAL);

    let content: string;
    try {
      const stat = fs.statSync(logPath);
      if (stat.size <= lastSize) continue; // no new lines
      const buf = Buffer.alloc(stat.size - lastSize);
      const fd = fs.openSync(logPath, 'r');
      fs.readSync(fd, buf, 0, buf.length, lastSize);
      fs.closeSync(fd);
      content = buf.toString('utf-8');
      lastSize = stat.size;
    } catch {
      continue;
    }

    // Scan new lines for the DingTalk message-received pattern.
    // The log contains ANSI color codes around key names, so strip them
    // before matching: the raw bytes are like \x1b[35mplatformId\x1b[39m="…"
    for (const line of content.split('\n')) {
      const clean = line.replace(/\x1b\[[0-9;]*m/g, '');
      if (!clean.includes('DingTalk: message received')) continue;
      const platformIdMatch = clean.match(/platformId="([^"]+)"/);
      const senderMatch = clean.match(/sender="([^"]+)"/);
      if (platformIdMatch) {
        return {
          userId: platformIdMatch[1],
          senderName: senderMatch?.[1] ?? platformIdMatch[1],
        };
      }
    }
  }

  return null; // timed out
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveAgentName(): Promise<string> {
  const preset = process.env.NANOCLAW_AGENT_NAME?.trim();
  if (preset) {
    setupLog.userInput('agent_name', preset);
    return preset;
  }
  const answer = ensureAnswer(
    await p.text({
      message: 'What should your assistant be called?',
      placeholder: DEFAULT_AGENT_NAME,
      defaultValue: DEFAULT_AGENT_NAME,
    }),
  );
  const value = (answer as string).trim() || DEFAULT_AGENT_NAME;
  setupLog.userInput('agent_name', value);
  return value;
}