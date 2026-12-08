// The part of the Bot API objects the bots read, as zod schemas (Bot API 10.5). An update is input from outside: it is parsed
// here, unknown fields are dropped, and anything that does not fit is ignored by the caller instead of trusted.
import { z } from 'zod';

/** A Telegram id: the documentation says at most 52 significant bits, so a JavaScript number holds it exactly. */
const telegramId = z.number().int().safe();

/** A Telegram user. */
export const userSchema = z.object({
  id: telegramId,
  is_bot: z.boolean(),
  first_name: z.string().max(256).optional(),
  username: z.string().max(64).optional(),
  language_code: z.string().max(35).optional(),
});
export type TelegramUser = z.infer<typeof userSchema>;

/** A chat: `private` is the only kind the bots serve. */
export const chatSchema = z.object({
  id: telegramId,
  type: z.enum(['private', 'group', 'supergroup', 'channel']),
});
export type TelegramChat = z.infer<typeof chatSchema>;

/**
 * A voice note: what Telegram says about it before anything is downloaded. `duration` and `file_size` are the sender's client's
 * figures, so they decide whether a download is tried, never how many bytes are accepted (`TelegramApi.downloadFile` counts those).
 */
export const voiceSchema = z.object({
  file_id: z.string().min(1).max(512),
  /** Seconds. */
  duration: z.number().int().min(0),
  mime_type: z.string().max(128).optional(),
  /** Bytes. */
  file_size: z.number().int().min(0).optional(),
});
export type TelegramVoice = z.infer<typeof voiceSchema>;

/** A message: its text, and a voice note when it is one (a photo or a document is noticed, never downloaded here). */
export const messageSchema = z.object({
  message_id: z.number().int(),
  from: userSchema.optional(),
  chat: chatSchema,
  date: z.number().int(),
  // Telegram allows 4096 characters; anything longer is not a message of a person.
  text: z.string().max(4096).optional(),
  voice: voiceSchema.optional(),
});
export type TelegramMessage = z.infer<typeof messageSchema>;

/** A press of an inline button. */
export const callbackQuerySchema = z.object({
  id: z.string().min(1).max(128),
  from: userSchema,
  message: z.object({ message_id: z.number().int(), chat: chatSchema }).optional(),
  // 1 to 64 bytes by the Bot API.
  data: z.string().min(1).max(64).optional(),
});
export type TelegramCallbackQuery = z.infer<typeof callbackQuerySchema>;

/** The bot's own membership in a chat changed: in a private chat, the person blocked or unblocked the bot. */
export const myChatMemberSchema = z.object({
  chat: chatSchema,
  from: userSchema,
  new_chat_member: z.object({ status: z.string().max(32) }),
});
export type TelegramMyChatMember = z.infer<typeof myChatMemberSchema>;

/** One update: at most one of the optional fields is present. */
export const updateSchema = z.object({
  update_id: z.number().int(),
  message: messageSchema.optional(),
  callback_query: callbackQuerySchema.optional(),
  my_chat_member: myChatMemberSchema.optional(),
});
export type TelegramUpdate = z.infer<typeof updateSchema>;

/** The update kinds the bots ask Telegram for; everything else is never delivered. */
export const ALLOWED_UPDATES = ['message', 'callback_query', 'my_chat_member'] as const;

/** One inline button: it either sends `callback_data` back to the bot or opens a link. */
export type InlineButton =
  { readonly text: string; readonly callback_data: string } | { readonly text: string; readonly url: string };

/** The rows of buttons under a message. */
export type InlineKeyboard = ReadonlyArray<ReadonlyArray<InlineButton>>;

/** One entry of the command menu. */
export interface BotCommand {
  /** 1 to 32 lowercase letters, digits and underscores. */
  readonly command: string;
  /** 1 to 256 characters. */
  readonly description: string;
}
