import type { Context } from "grammy";

export function shouldCheckSubscription(): boolean {
  const ch = process.env.REQUIRED_CHANNEL_ID?.trim();
  return Boolean(ch);
}

export async function isSubscribed(ctx: Context): Promise<boolean> {
  const channelId = process.env.REQUIRED_CHANNEL_ID?.trim();
  if (!channelId) return true; // если не задано — не проверяем

  try {
    const m = await ctx.api.getChatMember(channelId, ctx.from!.id);
    return m.status === "creator" || m.status === "administrator" || m.status === "member";
  } catch {
    // если бот не админ в канале или канал не найден — считаем что не подписан
    return false;
  }
}