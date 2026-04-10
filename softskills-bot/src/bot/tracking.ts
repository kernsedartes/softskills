import type { Context, Api } from "grammy";

export const trackedMessages = new Map<number, number[]>(); // chatId → messageIds

export function trackMsg(chatId: number, messageId: number) {
  const list = trackedMessages.get(chatId) ?? [];
  list.push(messageId);
  trackedMessages.set(chatId, list);
}

export async function deleteTracked(api: Api, chatId: number) {
  const ids = trackedMessages.get(chatId) ?? [];
  trackedMessages.set(chatId, []);
  await Promise.all(ids.map((id) => api.deleteMessage(chatId, id).catch(() => {})));
}

export async function send(ctx: Context, text: string, extra?: Parameters<typeof ctx.reply>[1]) {
  const msg = await ctx.reply(text, extra);
  if (ctx.chat) trackMsg(ctx.chat.id, msg.message_id);
  return msg;
}
