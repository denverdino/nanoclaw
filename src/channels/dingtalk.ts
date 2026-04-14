import fs from 'fs';
import path from 'path';

import axios from 'axios';
import { DWClient, DWClientDownStream, TOPIC_ROBOT } from 'dingtalk-stream';

import {
  ASSISTANT_HAS_OWN_NUMBER,
  ASSISTANT_NAME,
  DINGTALK_CLIENT_ID,
  DINGTALK_CLIENT_SECRET,
} from '../config.js';
import { resolveGroupFolderPath } from '../group-folder.js';
import { logger } from '../logger.js';
import {
  Channel,
  OnInboundMessage,
  OnChatMetadata,
  RegisteredGroup,
} from '../types.js';
import { registerChannel, ChannelOpts } from './registry.js';

const DINGTALK_API = 'https://api.dingtalk.com';
const DINGTALK_OAPI = 'https://oapi.dingtalk.com';

// Regex patterns for detecting image file paths in agent output
const IMAGE_EXTENSIONS = '(?:png|jpe?g|gif|webp|bmp|svg)';
// Markdown image: ![alt](/workspace/group/xxx.png)
const MD_IMAGE_RE = new RegExp(
  `!\\[[^\\]]*\\]\\((/workspace/group/[^\\s)]+\\.${IMAGE_EXTENSIONS})\\)`,
  'gi',
);
// Bare path: /workspace/group/xxx.png (not inside markdown syntax)
const BARE_IMAGE_RE = new RegExp(
  `(?<![[(])(/workspace/group/\\S+\\.${IMAGE_EXTENSIONS})(?![)\\]])`,
  'gi',
);
const MESSAGE_DEDUP_TTL = 5 * 60 * 1000; // 5 minutes

export interface DingTalkChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
  clientId: string;
  clientSecret: string;
}

// Access token cache
let accessToken: string | null = null;
let accessTokenExpiry = 0;

async function getAccessToken(
  clientId: string,
  clientSecret: string,
): Promise<string> {
  const now = Date.now();
  if (accessToken && accessTokenExpiry > now + 60_000) {
    return accessToken;
  }

  const response = await axios.post(`${DINGTALK_API}/v1.0/oauth2/accessToken`, {
    appKey: clientId,
    appSecret: clientSecret,
  });

  accessToken = response.data.accessToken;
  accessTokenExpiry = now + response.data.expireIn * 1000;
  return accessToken!;
}

export class DingTalkChannel implements Channel {
  name = 'dingtalk';

  private client!: DWClient;
  private connected = false;
  private outgoingQueue: Array<{ jid: string; text: string }> = [];
  private flushing = false;
  private processedMessages = new Map<string, number>();
  private opts: DingTalkChannelOpts;

  constructor(opts: DingTalkChannelOpts) {
    this.opts = opts;
  }

  async connect(): Promise<void> {
    this.client = new DWClient({
      clientId: this.opts.clientId,
      clientSecret: this.opts.clientSecret,
    });

    this.client.registerCallbackListener(
      TOPIC_ROBOT,
      (res: DWClientDownStream) => {
        const messageId = res.headers?.messageId;

        // ACK immediately to prevent DingTalk 60s timeout re-delivery
        if (messageId) {
          this.client.socketCallBackResponse(messageId, { success: true });
        }

        // Dedup check
        if (messageId && this.isMessageProcessed(messageId)) {
          logger.debug({ messageId }, 'DingTalk: duplicate message, skipping');
          return;
        }
        if (messageId) {
          this.markMessageProcessed(messageId);
        }

        // Process asynchronously
        this.handleMessage(res).catch((err) => {
          logger.error({ err }, 'DingTalk: failed to handle message');
        });
      },
    );

    this.client.on('open', () => {
      this.connected = true;
      logger.info('DingTalk Stream connected');
      this.flushOutgoingQueue().catch((err) =>
        logger.error({ err }, 'DingTalk: failed to flush outgoing queue'),
      );
    });

    this.client.on('close', () => {
      this.connected = false;
      logger.info('DingTalk Stream disconnected');
    });

    await this.client.connect();
    this.connected = true;
  }

  async sendMessage(jid: string, text: string): Promise<void> {
    const prefixed = ASSISTANT_HAS_OWN_NUMBER
      ? text
      : `${ASSISTANT_NAME}: ${text}`;

    if (!this.connected) {
      this.outgoingQueue.push({ jid, text: prefixed });
      logger.info(
        { jid, length: prefixed.length, queueSize: this.outgoingQueue.length },
        'DingTalk disconnected, message queued',
      );
      return;
    }

    try {
      const userId = jid.split('@')[0];
      const token = await getAccessToken(
        this.opts.clientId,
        this.opts.clientSecret,
      );

      await axios.post(
        `${DINGTALK_API}/v1.0/robot/oToMessages/batchSend`,
        {
          robotCode: this.opts.clientId,
          userIds: [userId],
          msgKey: 'sampleMarkdown',
          msgParam: JSON.stringify({
            title: ASSISTANT_NAME,
            text: prefixed,
          }),
        },
        {
          headers: {
            'x-acs-dingtalk-access-token': token,
            'Content-Type': 'application/json',
          },
          timeout: 10_000,
        },
      );

      logger.info(
        { jid, length: prefixed.length },
        'DingTalk markdown message sent',
      );
    } catch (err) {
      this.outgoingQueue.push({ jid, text: prefixed });
      logger.warn(
        { jid, err, queueSize: this.outgoingQueue.length },
        'DingTalk: failed to send, message queued',
      );
      return;
    }

    // After text is sent, detect and send any referenced images
    await this.processAndSendImages(jid, text);
  }

  isConnected(): boolean {
    return this.connected;
  }

  ownsJid(jid: string): boolean {
    return jid.endsWith('@dingtalk');
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.client?.disconnect();
  }

  async setTyping(_jid: string, _isTyping: boolean): Promise<void> {
    // DingTalk has no typing indicator API for bots — no-op
  }

  /**
   * Extract image file paths from agent output text.
   * Matches both markdown images and bare /workspace/group/ paths.
   */
  private extractLocalImages(text: string): string[] {
    const paths = new Set<string>();
    for (const re of [MD_IMAGE_RE, BARE_IMAGE_RE]) {
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(text)) !== null) {
        paths.add(match[1]);
      }
    }
    return [...paths];
  }

  /**
   * Map a container path like /workspace/group/xxx.png to the host path.
   * Returns null if the JID has no registered group or the file doesn't exist.
   */
  private resolveContainerPath(
    jid: string,
    containerPath: string,
  ): string | null {
    const group = this.opts.registeredGroups()[jid];
    if (!group) return null;

    const relativePath = containerPath.replace(/^\/workspace\/group\//, '');
    if (!relativePath || relativePath === containerPath) return null;

    try {
      const groupDir = resolveGroupFolderPath(group.folder);
      const hostPath = path.join(groupDir, relativePath);
      // Prevent path traversal
      if (!hostPath.startsWith(groupDir)) return null;
      if (!fs.existsSync(hostPath)) return null;
      return hostPath;
    } catch {
      return null;
    }
  }

  /**
   * Upload a local image file to DingTalk media server.
   * Uses the oapi.dingtalk.com/media/upload endpoint.
   * form-data is a transitive dependency of axios — no extra install needed.
   */
  private async uploadMediaToDingTalk(filePath: string): Promise<string> {
    const token = await getAccessToken(
      this.opts.clientId,
      this.opts.clientSecret,
    );

    const FormData = (await import('form-data')).default;
    const form = new FormData();
    form.append('media', fs.createReadStream(filePath), {
      filename: path.basename(filePath),
      contentType: 'image/jpeg',
    });

    const response = await axios.post(
      `${DINGTALK_OAPI}/media/upload?access_token=${token}&type=image`,
      form,
      {
        headers: form.getHeaders(),
        timeout: 60_000,
      },
    );

    const mediaId = response.data.media_id;
    if (!mediaId) {
      throw new Error(
        `DingTalk media upload failed: ${JSON.stringify(response.data)}`,
      );
    }

    logger.info(
      { filePath: path.basename(filePath), mediaId },
      'DingTalk: image uploaded',
    );
    return mediaId;
  }

  /**
   * Send an image message to a user via DingTalk robot API.
   */
  private async sendImageMessage(jid: string, mediaId: string): Promise<void> {
    const userId = jid.split('@')[0];
    const token = await getAccessToken(
      this.opts.clientId,
      this.opts.clientSecret,
    );

    await axios.post(
      `${DINGTALK_API}/v1.0/robot/oToMessages/batchSend`,
      {
        robotCode: this.opts.clientId,
        userIds: [userId],
        msgKey: 'sampleImageMsg',
        msgParam: JSON.stringify({ photoURL: mediaId }),
      },
      {
        headers: {
          'x-acs-dingtalk-access-token': token,
          'Content-Type': 'application/json',
        },
        timeout: 10_000,
      },
    );

    logger.info({ jid, mediaId }, 'DingTalk: image message sent');
  }

  /**
   * Detect image paths in text, upload to DingTalk, and send as image messages.
   * Errors are logged but do not block text message delivery.
   */
  private async processAndSendImages(jid: string, text: string): Promise<void> {
    const imagePaths = this.extractLocalImages(text);
    if (imagePaths.length === 0) return;

    for (const containerPath of imagePaths) {
      const hostPath = this.resolveContainerPath(jid, containerPath);
      if (!hostPath) continue;

      try {
        const mediaId = await this.uploadMediaToDingTalk(hostPath);
        await this.sendImageMessage(jid, mediaId);
      } catch (err) {
        logger.warn(
          { jid, path: containerPath, err },
          'DingTalk: failed to send image',
        );
      }
    }
  }

  private async handleMessage(res: DWClientDownStream): Promise<void> {
    let data: any;
    try {
      data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
    } catch {
      logger.warn('DingTalk: failed to parse message data');
      return;
    }

    // Extract text content
    const msgtype = data.msgtype || 'text';
    let content = '';
    if (msgtype === 'text') {
      content = data.text?.content?.trim() || '';
    } else {
      content = `[${msgtype}消息]`;
    }

    if (!content) return;

    const senderId = data.senderStaffId || data.senderId;
    if (!senderId) return;

    const senderName = data.senderNick || senderId;
    const chatJid = `${senderId}@dingtalk`;
    const timestamp = new Date(
      data.createAt ? Number(data.createAt) : Date.now(),
    ).toISOString();

    logger.info(
      { sender: senderName, chatJid, msgtype, contentLen: content.length },
      'DingTalk: message received',
    );

    // Notify chat metadata for discovery
    this.opts.onChatMetadata(chatJid, timestamp, senderName, 'dingtalk', false);

    // Only deliver full message for registered groups
    const groups = this.opts.registeredGroups();
    if (groups[chatJid]) {
      this.opts.onMessage(chatJid, {
        id: data.msgId || res.headers?.messageId || '',
        chat_jid: chatJid,
        sender: chatJid,
        sender_name: senderName,
        content,
        timestamp,
        is_from_me: false,
        is_bot_message: false,
      });
    }
  }

  private isMessageProcessed(messageId: string): boolean {
    return this.processedMessages.has(messageId);
  }

  private markMessageProcessed(messageId: string): void {
    this.processedMessages.set(messageId, Date.now());
    // Periodic cleanup
    if (this.processedMessages.size >= 100) {
      const now = Date.now();
      for (const [id, ts] of this.processedMessages.entries()) {
        if (now - ts > MESSAGE_DEDUP_TTL) {
          this.processedMessages.delete(id);
        }
      }
    }
  }

  private async flushOutgoingQueue(): Promise<void> {
    if (this.flushing || this.outgoingQueue.length === 0) return;
    this.flushing = true;
    try {
      logger.info(
        { count: this.outgoingQueue.length },
        'DingTalk: flushing outgoing message queue',
      );
      while (this.outgoingQueue.length > 0) {
        const item = this.outgoingQueue.shift()!;
        const userId = item.jid.split('@')[0];
        const token = await getAccessToken(
          this.opts.clientId,
          this.opts.clientSecret,
        );

        await axios.post(
          `${DINGTALK_API}/v1.0/robot/oToMessages/batchSend`,
          {
            robotCode: this.opts.clientId,
            userIds: [userId],
            msgKey: 'sampleMarkdown',
            msgParam: JSON.stringify({
              title: ASSISTANT_NAME,
              text: item.text,
            }),
          },
          {
            headers: {
              'x-acs-dingtalk-access-token': token,
              'Content-Type': 'application/json',
            },
            timeout: 10_000,
          },
        );

        logger.info(
          { jid: item.jid, length: item.text.length },
          'DingTalk: queued markdown message sent',
        );
      }
    } finally {
      this.flushing = false;
    }
  }
}

registerChannel('dingtalk', (opts: ChannelOpts) => {
  if (!DINGTALK_CLIENT_ID || !DINGTALK_CLIENT_SECRET) {
    return null;
  }

  return new DingTalkChannel({
    ...opts,
    clientId: DINGTALK_CLIENT_ID,
    clientSecret: DINGTALK_CLIENT_SECRET,
  });
});
