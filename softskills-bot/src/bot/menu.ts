import { Keyboard, InlineKeyboard } from "grammy";

export function mainKeyboard(programStatus?: string) {
  const programLabel = programStatus ? `📋 ${programStatus}` : "📋 Моя программа";
  return new Keyboard()
    .text("🧪 Пройти тест")
    .text("📈 Мой прогресс")
    .row()
    .text(programLabel)
    .text("🎯 Настройки")
    .row()
    .text("ℹ О боте")
    .resized();
}

export const backKeyboard = new Keyboard()
  .text("🏠 В главное меню")
  .resized();

export const settingsKeyboard = new Keyboard()
  .text("⏱ Период ретеста")
  .row()
  .text("🏠 В главное меню")
  .resized();

export function scaleInlineKeyboard(index: number) {
  const kb = new InlineKeyboard();
  kb.text("1", "ans:1")
    .text("2", "ans:2")
    .text("3", "ans:3")
    .text("4", "ans:4")
    .text("5", "ans:5");
  if (index > 0) {
    kb.row().text("⬅ Предыдущий вопрос", "ans:back");
  }
  return kb;
}

export function subscribeKeyboard(channelId: string) {
  const kb = new InlineKeyboard();
  if (channelId?.startsWith("@")) kb.url("📢 Открыть канал", `https://t.me/${channelId.slice(1)}`);
  kb.text("✅ Я подписался", "sub:check");
  return kb;
}
