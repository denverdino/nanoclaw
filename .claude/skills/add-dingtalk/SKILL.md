---
name: add-dingtalk
description: Add DingTalk robot channel integration (native adapter using dingtalk-stream).
---

# Add DingTalk Channel

Adds DingTalk robot support via a native adapter using `dingtalk-stream` for real-time messaging over WebSocket (Stream mode).

## Install

### Pre-flight (idempotent)

Skip to **Credentials** if all of these are already in place:

- `src/channels/dingtalk.ts` exists
- `src/channels/index.ts` contains `import './dingtalk.js';`
- `dingtalk-stream` is listed in `package.json` dependencies

Otherwise continue. Every step below is safe to re-run.

### 1. Create the adapter

Create `src/channels/dingtalk.ts` — a native adapter implementing the v2 `ChannelAdapter` interface. This adapter:

- Connects to DingTalk via `dingtalk-stream` (`DWClient`, `TOPIC_ROBOT`)
- Receives inbound robot messages over WebSocket
- Sends outbound messages via the DingTalk robot batch-send API (`/v1.0/robot/oToMessages/batchSend`, markdown format)
- Handles image file attachments via media upload (`/media/upload`)
- Self-registers via `registerChannelAdapter('dingtalk', { factory })`
- Returns `null` from factory if `DINGTALK_CLIENT_ID` or `DINGTALK_CLIENT_SECRET` env vars are missing

Refer to `src/channels/cli.ts` for the native adapter factory-function pattern.

### 2. Append the self-registration import

Append to `src/channels/index.ts` (skip if the line is already present):

```typescript
import './dingtalk.js';
```

### 3. Install the adapter package (pinned)

```bash
pnpm install dingtalk-stream@2.1.5
```

### 4. Build

```bash
pnpm run build
```

## Credentials

### Create DingTalk Robot

1. Go to the [DingTalk Developer Console](https://open.dingtalk.com) and sign in
2. Create an enterprise internal application (企业内部应用)
3. In the app settings, add the "Robot" capability (添加机器人能力)
4. Under robot settings, set the message receive mode to **Stream** (消息接收模式 → Stream 模式)
5. Copy the **Client ID** (AppKey) and **Client Secret** (AppSecret) from the application's basic info page (应用信息 → 凭证与基础信息)

### Configure environment

Both values are required — the adapter returns `null` at startup without them.

Add to `.env`:

```bash
DINGTALK_CLIENT_ID=your-app-key
DINGTALK_CLIENT_SECRET=your-app-secret
```

Sync to container: `mkdir -p data/env && cp .env data/env/env`

## Next Steps

If you're in the middle of `/setup`, return to the setup flow now.

Otherwise, run `/manage-channels` to wire this channel to an agent group.

## Channel Info

- **type**: `dingtalk`
- **terminology**: DingTalk has "单聊" (DMs) and "群聊" (group chats). The robot receives messages via Stream mode (WebSocket). Messages directed at the robot in DMs or via @mention in groups are delivered as robot callbacks.
- **platform-id-format**: Raw DingTalk userId (e.g., `manager4220`). Auto-discovered during setup from the first message sent to the robot — no manual input needed. The host auto-prefixes with `dingtalk:` for storage.
- **how-to-find-id**: No manual lookup needed. During `/setup`, the operator sends a message to the robot and the adapter automatically discovers their senderStaffId. If auto-discovery times out, a manual fallback prompt appears. Outside of setup, send a message to the robot and check `logs/nanoclaw.log` for `DingTalk: message received platformId=<userId>`.
- **supports-threads**: no
- **typical-use**: Interactive DM chat via DingTalk robot
- **default-isolation**: Same agent group for a single operator. Separate agent groups if different teams or departments use different robots with distinct information boundaries.
