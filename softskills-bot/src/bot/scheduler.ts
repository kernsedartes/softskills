import cron from "node-cron";
import type { Bot } from "grammy";
import { prisma } from "./db";

const MAX_RETRIES = 3;

export function startScheduler(bot: Bot) {
  cron.schedule("*/1 * * * *", async () => {
    const now = new Date();
    const due = await prisma.reminder.findMany({
      where: { status: "planned", runAt: { lte: now } },
      take: 50,
    });

    for (const r of due) {
      const payload = (r.payload ?? {}) as Record<string, unknown>;
      const retries = Number(payload.retries ?? 0);

      // Превышен лимит попыток — отменяем
      if (retries >= MAX_RETRIES) {
        await prisma.reminder.update({
          where: { id: r.id },
          data: { status: "canceled" },
        });
        continue;
      }

      try {
        const user = await prisma.user.findUnique({ where: { id: r.userId } });
        if (!user) {
          await prisma.reminder.update({ where: { id: r.id }, data: { status: "canceled" } });
          continue;
        }

        if (r.type === "retest") {
          await bot.api.sendMessage(
            Number(user.telegramId),
            "⏱ Пора повторить тест!\n\nНажми 🧪 Пройти тест чтобы увидеть динамику твоего прогресса."
          );
        }

        await prisma.reminder.update({
          where: { id: r.id },
          data: { status: "sent" },
        });
      } catch {
        // Увеличиваем счётчик попыток
        await prisma.reminder.update({
          where: { id: r.id },
          data: { payload: { ...payload, retries: retries + 1 } },
        });
      }
    }
  });
}
