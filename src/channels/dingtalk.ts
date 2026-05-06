/**
 * DingTalk channel adapter (native, factory-function pattern).
 *
 * Uses `dingtalk-stream` for real-time WebSocket messaging via DingTalk's
 * Stream mode. Messages arrive through the TOPIC_ROBOT callback; outbound
 * delivery uses the robot batch-send REST API.
 *
 * Credentials: DINGTALK_CLIENT_ID (AppKey) + DINGTALK_CLIENT_SECRET (AppSecret)
 * from the DingTalk Developer Console.
 */
import { DWClient, DWClientDownStream, TOPIC_ROBOT } from 'dingtalk-stream';

import { log } from '../log.js';
import type { ChannelAdapter, ChannelSetup, OutboundMessage } from './adapter.js';
import { registerChannelAdapter } from './channel-registry.js';

const DINGTALK_API = 'https://api.dingtalk.com';
const DINGTALK_OAPI = 'https://oapi.dingtalk.com';
const MESSAGE_DEDUP_TTL = 5 * 60 * 1000; // 5 minutes
const MAX_MEDIA_SIZE = 50 * 1024 * 1024; // 50 MB
const MEDIA_MSGTYPES = new Set(['picture', 'audio', 'video', 'file']);

// ─── Media helpers ────────────────────────────────────────────────

/** Map DingTalk msgtype to the attachment `type` the downstream pipeline expects. */
function mediaMsgTypeToAttachmentType(msgtype: string): string {
  if (msgtype === 'picture') return 'image';
  return msgtype; // audio, video, file pass through
}

const DEFAULT_MIME: Record<string, string> = {
  picture: 'image/jpeg',
  audio: 'audio/mpeg',
  video: 'video/mp4',
  file: 'application/octet-stream',
};

const EXT_TO_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  pdf: 'application/pdf',
  zip: 'application/zip',
};

/** Best-effort MIME from DingTalk msgtype + download URL extension. */
function guessMimeType(msgtype: string, downloadUrl: string): string {
  try {
    const pathname = new URL(downloadUrl).pathname;
    const ext = pathname.split('.').pop()?.toLowerCase() ?? '';
    if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  } catch {
    /* ignore malformed URLs */
  }
  return DEFAULT_MIME[msgtype] ?? 'application/octet-stream';
}

// ─── Thinking indicator ──────────────────────────────────────────────
const THINKING_MESSAGE = '\u{1F4AD} *Thinking...*';
const TYPING_STATE_TTL = 2 * 60 * 1000; // 2 minutes

interface TypingEntry {
  processQueryKey: string;
  sentAt: number;
}

// ─── Access token cache ──────────────────────────────────────────────
let cachedToken: string | null = null;
let tokenExpiry = 0;

function createAdapter(): ChannelAdapter | null {
  const clientId = process.env.DINGTALK_CLIENT_ID?.trim() ?? '';
  const clientSecret = process.env.DINGTALK_CLIENT_SECRET?.trim() ?? '';
  if (!clientId || !clientSecret) return null;

  let client: DWClient | null = null;
  let connected = false;
  let config: ChannelSetup | null = null;

  // Message dedup
  const processedMessages = new Map<string, number>();

  // Outgoing queue (buffered while disconnected)
  const outgoingQueue: Array<{ userId: string; text: string }> = [];
  let flushing = false;

  // Typing state (per-user thinking message tracking)
  const typingState = new Map<string, TypingEntry>();

  // ── Access token ─────────────────────────────────────────────────
  async function getAccessToken(): Promise<string> {
    const now = Date.now();
    if (cachedToken && tokenExpiry > now + 60_000) {
      return cachedToken;
    }
    const res = await fetch(`${DINGTALK_API}/v1.0/oauth2/accessToken`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appKey: clientId, appSecret: clientSecret }),
    });
    const data = (await res.json()) as {
      accessToken?: string;
      expireIn?: number;
    };
    if (!data.accessToken) {
      throw new Error(`DingTalk accessToken request failed: HTTP ${res.status}`);
    }
    cachedToken = data.accessToken;
    tokenExpiry = now + (data.expireIn ?? 7200) * 1000;
    return cachedToken;
  }

  // ── Dedup helpers ────────────────────────────────────────────────
  function isProcessed(messageId: string): boolean {
    return processedMessages.has(messageId);
  }

  function markProcessed(messageId: string): void {
    processedMessages.set(messageId, Date.now());
    if (processedMessages.size >= 100) {
      const now = Date.now();
      for (const [id, ts] of processedMessages.entries()) {
        if (now - ts > MESSAGE_DEDUP_TTL) processedMessages.delete(id);
      }
    }
  }

  // ── Outgoing queue ───────────────────────────────────────────────
  async function flushQueue(): Promise<void> {
    if (flushing || outgoingQueue.length === 0) return;
    flushing = true;
    try {
      log.info('DingTalk: flushing outgoing queue', { count: outgoingQueue.length });
      while (outgoingQueue.length > 0) {
        const item = outgoingQueue.shift()!;
        await sendMarkdown(item.userId, item.text);
      }
    } finally {
      flushing = false;
    }
  }

  // ── Send helpers ─────────────────────────────────────────────────
  async function sendMarkdown(userId: string, text: string): Promise<string | null> {
    const token = await getAccessToken();
    const res = await fetch(`${DINGTALK_API}/v1.0/robot/oToMessages/batchSend`, {
      method: 'POST',
      headers: {
        'x-acs-dingtalk-access-token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        robotCode: clientId,
        userIds: [userId],
        msgKey: 'sampleMarkdown',
        msgParam: JSON.stringify({ title: 'Message', text }),
      }),
    });
    const data = (await res.json()) as { processQueryKey?: string };
    if (!res.ok) {
      log.warn('DingTalk: markdown send failed', { userId, status: res.status });
      return null;
    }
    return data.processQueryKey ?? null;
  }

  async function sendImage(userId: string, mediaId: string): Promise<void> {
    const token = await getAccessToken();
    await fetch(`${DINGTALK_API}/v1.0/robot/oToMessages/batchSend`, {
      method: 'POST',
      headers: {
        'x-acs-dingtalk-access-token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        robotCode: clientId,
        userIds: [userId],
        msgKey: 'sampleImageMsg',
        msgParam: JSON.stringify({ photoURL: mediaId }),
      }),
    });
  }

  async function uploadMedia(filePath: string): Promise<string> {
    const fs = await import('fs');
    const path = await import('path');

    const token = await getAccessToken();
    const fileBuffer = fs.readFileSync(filePath);
    const fileName = path.basename(filePath);
    const blob = new Blob([fileBuffer], { type: 'image/jpeg' });
    const form = new FormData();
    form.append('media', blob, fileName);

    const res = await fetch(`${DINGTALK_OAPI}/media/upload?access_token=${token}&type=image`, {
      method: 'POST',
      body: form,
    });
    const data = (await res.json()) as { media_id?: string };
    if (!data.media_id) {
      throw new Error(`DingTalk media upload failed: HTTP ${res.status}`);
    }
    return data.media_id;
  }

  // ── Thinking indicator helpers ───────────────────────────────────
  async function sendThinkingMessage(userId: string): Promise<string | null> {
    try {
      return await sendMarkdown(userId, THINKING_MESSAGE);
    } catch (err) {
      log.warn('DingTalk: failed to send thinking message', { userId, err });
      return null;
    }
  }

  async function recallThinkingMessage(processQueryKey: string): Promise<void> {
    try {
      const token = await getAccessToken();
      await fetch(`${DINGTALK_API}/v1.0/robot/otoMessages/batchRecall`, {
        method: 'POST',
        headers: {
          'x-acs-dingtalk-access-token': token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          robotCode: clientId,
          processQueryKeys: [processQueryKey],
        }),
      });
    } catch (err) {
      log.warn('DingTalk: failed to recall thinking message', { processQueryKey, err });
    }
  }

  function cleanupTypingState(): void {
    const now = Date.now();
    for (const [userId, entry] of typingState.entries()) {
      if (now - entry.sentAt > TYPING_STATE_TTL) {
        typingState.delete(userId);
        // Best-effort recall orphaned thinking messages
        recallThinkingMessage(entry.processQueryKey).catch(() => {});
      }
    }
  }

  // ── Inbound media helpers ───────────────────────────────────────
  async function downloadMedia(downloadCode: string): Promise<{ buffer: Buffer; downloadUrl: string }> {
    const token = await getAccessToken();
    const res = await fetch(`${DINGTALK_API}/v1.0/robot/messageFiles/download`, {
      method: 'POST',
      headers: {
        'x-acs-dingtalk-access-token': token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ downloadCode, robotCode: clientId }),
    });
    if (!res.ok) {
      throw new Error(`DingTalk download API failed: HTTP ${res.status}`);
    }
    const body = (await res.json()) as { downloadUrl?: string };
    if (!body.downloadUrl) {
      throw new Error('DingTalk download API returned no downloadUrl');
    }

    const fileRes = await fetch(body.downloadUrl);
    if (!fileRes.ok) {
      throw new Error(`DingTalk file fetch failed: HTTP ${fileRes.status}`);
    }
    const buffer = Buffer.from(await fileRes.arrayBuffer());
    if (buffer.length === 0) {
      throw new Error('DingTalk file fetch returned empty body');
    }
    if (buffer.length > MAX_MEDIA_SIZE) {
      throw new Error(`DingTalk file too large: ${(buffer.length / 1024 / 1024).toFixed(1)} MB`);
    }
    return { buffer, downloadUrl: body.downloadUrl };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function buildAttachment(
    msgtype: string,
    downloadCode: string,
    fileName?: string,
  ): Promise<Record<string, any> | null> {
    try {
      const { buffer, downloadUrl } = await downloadMedia(downloadCode);
      return {
        type: mediaMsgTypeToAttachmentType(msgtype),
        mimeType: guessMimeType(msgtype, downloadUrl),
        data: buffer.toString('base64'),
        size: buffer.length,
        ...(fileName ? { name: fileName } : {}),
      };
    } catch (err) {
      log.warn('DingTalk: media download failed', { msgtype, err });
      return null;
    }
  }

  // ── Inbound handler ──────────────────────────────────────────────
  async function handleMessage(res: DWClientDownStream): Promise<void> {
    let data: any;
    try {
      data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
    } catch {
      log.warn('DingTalk: failed to parse message data');
      return;
    }

    const msgtype = data.msgtype || 'text';

    // ── Extract text + attachments based on message type ──────────
    let text = '';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let attachments: Array<Record<string, any>> | undefined;

    if (msgtype === 'text') {
      text = data.text?.content?.trim() || '';
    } else if (msgtype === 'richText') {
      // richText contains paragraphs of mixed text/picture elements
      const richText = data.content?.richText;
      if (Array.isArray(richText)) {
        const textParts: string[] = [];
        const downloadTasks: Array<{ index: number; downloadCode: string }> = [];
        let placeholderIndex = 0;

        for (const paragraph of richText) {
          if (!Array.isArray(paragraph)) continue;
          const paraTexts: string[] = [];
          for (const element of paragraph) {
            if (typeof element.text === 'string') {
              paraTexts.push(element.text);
            } else if (element.downloadCode || element.pictureDownloadCode) {
              const code = element.downloadCode || element.pictureDownloadCode;
              const idx = placeholderIndex++;
              downloadTasks.push({ index: idx, downloadCode: code });
              paraTexts.push(`\0IMG${idx}\0`); // placeholder for potential failure
            }
          }
          textParts.push(paraTexts.join(''));
        }

        // Download all images in parallel
        const results = await Promise.allSettled(downloadTasks.map((t) => buildAttachment('picture', t.downloadCode)));

        attachments = [];
        const failedIndices = new Set<number>();
        for (let i = 0; i < results.length; i++) {
          const result = results[i];
          if (result.status === 'fulfilled' && result.value) {
            attachments.push(result.value);
          } else {
            failedIndices.add(downloadTasks[i].index);
          }
        }

        // Replace placeholders: remove successful ones, turn failed ones into [image]
        text = textParts
          .join('\n')
          .replace(/\0IMG(\d+)\0/g, (_match, idx) => {
            return failedIndices.has(Number(idx)) ? '[image]' : '';
          })
          .trim();

        if (attachments.length === 0) attachments = undefined;
      } else {
        text = '[richText]';
      }
    } else if (MEDIA_MSGTYPES.has(msgtype)) {
      const downloadCode = data.content?.downloadCode;
      if (downloadCode) {
        const fileName = msgtype === 'file' ? data.content?.fileName : undefined;
        const att = await buildAttachment(msgtype, downloadCode, fileName);
        if (att) {
          attachments = [att];
        } else {
          text = `[${msgtype}: download failed]`;
        }
      } else {
        text = `[${msgtype}]`;
      }
    } else {
      text = `[${msgtype}]`;
    }

    if (!text && (!attachments || attachments.length === 0)) return;

    const senderId = data.senderStaffId || data.senderId;
    if (!senderId) return;

    const senderName = data.senderNick || senderId;
    const isGroup = data.conversationType === '2';
    const platformId = `dingtalk:${senderId}`;
    const timestamp = new Date(data.createAt ? Number(data.createAt) : Date.now()).toISOString();

    log.info('DingTalk: message received', {
      sender: senderName,
      platformId: senderId,
      msgtype,
      isGroup,
    });

    // Report metadata
    config?.onMetadata(platformId, senderName, isGroup);

    // Deliver inbound
    // DingTalk message IDs are base64-encoded and may contain '/' or '+',
    // which are unsafe for filesystem paths (extractAttachmentFiles uses the
    // ID as a directory name). Convert to URL-safe base64.
    const rawMsgId: string = data.msgId || res.headers?.messageId || `dt-${Date.now()}`;
    const safeMsgId = rawMsgId.replace(/\//g, '_').replace(/\+/g, '-');
    await config?.onInbound(platformId, null, {
      id: safeMsgId,
      kind: 'chat',
      timestamp,
      content: {
        text: text || undefined,
        sender: senderName,
        senderId: platformId,
        ...(attachments?.length ? { attachments } : {}),
      },
      isGroup,
    });
  }

  // ── Adapter object ──────────────────────────────────────────────
  const adapter: ChannelAdapter = {
    name: 'dingtalk',
    channelType: 'dingtalk',
    supportsThreads: false,

    async setup(cfg: ChannelSetup): Promise<void> {
      config = cfg;

      client = new DWClient({
        clientId,
        clientSecret,
      });

      client.registerCallbackListener(TOPIC_ROBOT, (res: DWClientDownStream) => {
        const messageId = res.headers?.messageId;

        // ACK immediately to prevent DingTalk 60s timeout re-delivery
        if (messageId) {
          client!.socketCallBackResponse(messageId, { success: true });
        }

        // Dedup
        if (messageId && isProcessed(messageId)) {
          log.debug('DingTalk: duplicate message, skipping', { messageId });
          return;
        }
        if (messageId) markProcessed(messageId);

        handleMessage(res).catch((err) => {
          log.error('DingTalk: failed to handle message', { err });
        });
      });

      client.on('open', () => {
        connected = true;
        log.info('DingTalk Stream connected');
        flushQueue().catch((err) => log.error('DingTalk: failed to flush outgoing queue', { err }));
      });

      client.on('close', () => {
        connected = false;
        log.info('DingTalk Stream disconnected');
      });

      await client.connect();
      connected = true;
    },

    async teardown(): Promise<void> {
      connected = false;
      client?.disconnect();
      client = null;
      config = null;
    },

    isConnected(): boolean {
      return connected;
    },

    async deliver(platformId: string, _threadId: string | null, message: OutboundMessage): Promise<string | undefined> {
      const userId = platformId.startsWith('dingtalk:') ? platformId.slice('dingtalk:'.length) : platformId;

      // Recall any pending thinking message before sending actual reply
      const thinking = typingState.get(userId);
      if (thinking) {
        typingState.delete(userId);
        await recallThinkingMessage(thinking.processQueryKey);
      }

      // Extract text
      const content = message.content as Record<string, unknown> | string | undefined;
      let text: string | null = null;
      if (typeof content === 'string') {
        text = content;
      } else if (content && typeof content === 'object' && typeof content.text === 'string') {
        text = content.text;
      }

      if (!text && (!message.files || message.files.length === 0)) {
        return undefined;
      }

      if (!connected) {
        if (text) {
          outgoingQueue.push({ userId, text });
          log.info('DingTalk: disconnected, message queued', {
            userId,
            queueSize: outgoingQueue.length,
          });
        }
        return undefined;
      }

      // Send text
      if (text) {
        try {
          await sendMarkdown(userId, text);
          log.info('DingTalk: message delivered', { userId, length: text.length });
        } catch (err) {
          outgoingQueue.push({ userId, text });
          log.warn('DingTalk: delivery failed, queued', { userId, err });
        }
      }

      // Send file attachments (images)
      if (message.files) {
        for (const file of message.files) {
          if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(file.filename)) {
            try {
              // Write to temp, upload, send
              const fs = await import('fs');
              const os = await import('os');
              const path = await import('path');
              const tmpPath = path.join(os.tmpdir(), `dingtalk-${Date.now()}-${file.filename}`);
              fs.writeFileSync(tmpPath, file.data);
              try {
                const mediaId = await uploadMedia(tmpPath);
                await sendImage(userId, mediaId);
                log.info('DingTalk: image delivered', { userId, filename: file.filename });
              } finally {
                fs.unlinkSync(tmpPath);
              }
            } catch (err) {
              log.warn('DingTalk: failed to send image', { userId, filename: file.filename, err });
            }
          }
        }
      }

      return undefined;
    },

    async setTyping(platformId: string): Promise<void> {
      if (!connected) return;
      const userId = platformId.startsWith('dingtalk:') ? platformId.slice('dingtalk:'.length) : platformId;

      // Debounce: only send on first call per user (typing module calls every 4s)
      if (typingState.has(userId)) return;

      cleanupTypingState();

      const processQueryKey = await sendThinkingMessage(userId);
      if (processQueryKey) {
        typingState.set(userId, { processQueryKey, sentAt: Date.now() });
      }
    },
  };

  return adapter;
}

registerChannelAdapter('dingtalk', { factory: createAdapter });
