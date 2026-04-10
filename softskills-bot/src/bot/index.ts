import "dotenv/config";
import { Bot, InputFile, InlineKeyboard, type Context } from "grammy";
import { HttpsProxyAgent } from "https-proxy-agent";
import nodeFetch from "node-fetch";
import { mainKeyboard, backKeyboard, settingsKeyboard, subscribeKeyboard } from "./menu";
import { isSubscribed, shouldCheckSubscription } from "./subscription";
import { startTest, handleAnswerCallback, handleBackCallback, resumeTest } from "./test";
import { prisma, shutdownDb } from "./db";
import { trackMsg, deleteTracked, send } from "./tracking";
import { startScheduler } from "./scheduler";
import { generateRadarChart } from "./chart";
import {
  buildYooMoneyUrl,
  buildDonationAlertsUrl,
  createPendingPayment,
  PAYMENT_AMOUNT,
} from "./payment";

const proxyUrl = process.env.HTTPS_PROXY;
const proxyAgent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
// @ts-ignore
const customFetch = proxyAgent
  ? (url: string, init?: RequestInit) => nodeFetch(url, { ...init, agent: proxyAgent } as Parameters<typeof nodeFetch>[1])
  : undefined;

if (proxyUrl) console.log("Прокси настроен:", proxyUrl);

const bot = new Bot(process.env.BOT_TOKEN!, {
  client: customFetch ? { fetch: customFetch as never } : undefined,
});

bot.use(async (ctx, next) => {
  console.log(`[${new Date().toISOString()}] update от:`, ctx.from?.id, ctx.message?.text ?? "");
  await next();
});

// Удаляем ВСЕ предыдущие сообщения + сообщение пользователя на каждый текст
bot.on("message:text", async (ctx, next) => {
  const chatId = ctx.chat!.id;
  ctx.deleteMessage().catch(() => {});
  await deleteTracked(ctx.api, chatId);
  await next();
});

const ADMIN_IDS = new Set(
  (process.env.ADMIN_TELEGRAM_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean)
);

// ─── Онбординг ─────────────────────────────────────────────────────────────
const ONBOARD_STEPS = [
  {
    text:
      "👋 Привет! Я бот для диагностики и развития soft skills.\n\n" +
      "Soft skills — это навыки, которые определяют, как ты работаешь с людьми и собой:\n\n" +
      "• Коммуникация\n" +
      "• Лидерство\n" +
      "• Самоорганизация\n" +
      "• Эмпатия\n" +
      "• Критическое мышление\n\n" +
      "Я помогу разобраться, где ты сейчас, и составлю персональную программу развития.",
    button: ["Как это работает? →", "onboard:2"],
  },
  {
    text:
      "🧪 Как устроен тест\n\n" +
      "25 утверждений — по 5 на каждый навык.\n" +
      "Оцени каждое по шкале от 1 до 5:\n" +
      "1 — совсем не про меня, 5 — полностью про меня.\n\n" +
      "⏱ Занимает около 5–7 минут.\n" +
      "💾 Можно прерваться и продолжить позже — прогресс сохраняется.",
    button: ["Что получу после теста? →", "onboard:3"],
  },
  {
    text:
      "📋 Что ты получишь\n\n" +
      "После прохождения теста:\n\n" +
      "✅ Результаты по каждому навыку с уровнем (низкий / средний / высокий)\n" +
      "📊 Диаграмма сравнения навыков\n" +
      "📋 Персональная программа упражнений на основе твоих слабых мест\n" +
      "💡 Рекомендации по развитию\n" +
      "⏱ Напоминание пройти тест повторно через 14 дней",
    button: ["Начать →", "onboard:done"],
  },
] as const;

async function showOnboardStep(ctx: Context, step: 0 | 1 | 2, edit = false) {
  const { text, button } = ONBOARD_STEPS[step];
  const kb = new InlineKeyboard().text(button[0], button[1]);
  if (edit) {
    await ctx.editMessageText(text, { reply_markup: kb });
  } else {
    await send(ctx, text, { reply_markup: kb });
  }
}

bot.callbackQuery("onboard:2", async (ctx) => {
  await ctx.answerCallbackQuery();
  await showOnboardStep(ctx, 1, true);
});

bot.callbackQuery("onboard:3", async (ctx) => {
  await ctx.answerCallbackQuery();
  await showOnboardStep(ctx, 2, true);
});

bot.callbackQuery("onboard:done", async (ctx) => {
  await ctx.answerCallbackQuery();
  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (user) {
    await prisma.setting.upsert({
      where: { userId_key: { userId: user.id, key: "onboarding_done" } },
      update: {},
      create: { userId: user.id, key: "onboarding_done", value: "1" },
    });
  }
  if (ctx.chat) await deleteTracked(ctx.api, ctx.chat.id);
  const kb = user ? await getMainKeyboard(user.id) : mainKeyboard();
  await send(ctx, "Выберите действие:", { reply_markup: kb });
});

// ─── /start ────────────────────────────────────────────────────────────────
bot.command("start", async (ctx) => {
  const user = await prisma.user.upsert({
    where: { telegramId: String(ctx.from!.id) },
    update: {
      username: ctx.from?.username ?? null,
      firstName: ctx.from?.first_name ?? null,
      lastSeenAt: new Date(),
    },
    create: {
      telegramId: String(ctx.from!.id),
      username: ctx.from?.username ?? null,
      firstName: ctx.from?.first_name ?? null,
    },
  });

  if (shouldCheckSubscription()) {
    const ok = await isSubscribed(ctx);
    if (!ok) {
      const ch = process.env.REQUIRED_CHANNEL_ID!.trim();
      await send(ctx,
        `Чтобы пользоваться ботом, подпишись на канал ${ch}, затем нажми кнопку "Я подписался".`,
        { reply_markup: subscribeKeyboard(ch) }
      );
      return;
    }
  }

  const onboarded = await prisma.setting.findUnique({
    where: { userId_key: { userId: user.id, key: "onboarding_done" } },
  });

  if (!onboarded) {
    await showOnboardStep(ctx, 0);
    return;
  }

  const name = ctx.from?.first_name ?? "Привет";

  const [lastAttempt, program, reminder] = await Promise.all([
    prisma.attempt.findFirst({
      where: { userId: user.id, finishedAt: { not: null } },
      orderBy: { startedAt: "desc" },
    }),
    prisma.developmentProgram.findFirst({
      where: { userId: user.id },
      orderBy: { generatedAt: "desc" },
      include: { exercises: true },
    }),
    prisma.reminder.findFirst({
      where: { userId: user.id, status: "planned", type: "retest" },
      orderBy: { runAt: "asc" },
    }),
  ]);

  let dashboard = `С возвращением, ${name}!\n\n`;

  if (lastAttempt) {
    const date = lastAttempt.startedAt.toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
    dashboard += `📊 Последний тест: ${date} — ${levelLabel(lastAttempt.level)}\n`;
  } else {
    dashboard += `📊 Тест ещё не пройден\n`;
  }

  if (program) {
    const total = program.exercises.length;
    const done = program.exercises.filter((e) => e.completed).length;
    dashboard += `📋 Программа: ${done}/${total} упражнений выполнено\n`;
  } else {
    dashboard += `📋 Программа не сформирована\n`;
  }

  if (reminder) {
    const daysLeft = Math.ceil((reminder.runAt.getTime() - Date.now()) / (1000 * 60 * 60 * 24));
    dashboard += daysLeft > 0
      ? `⏱ Следующий ретест: через ${daysLeft} дн.\n`
      : `⏱ Пора пройти повторный тест!\n`;
  }

  dashboard += "\nВыбирай действие:";
  await send(ctx, dashboard, { reply_markup: await getMainKeyboard(user.id) });
});

// ─── Проверка подписки ─────────────────────────────────────────────────────
bot.callbackQuery("sub:check", async (ctx) => {
  if (!shouldCheckSubscription()) {
    await ctx.answerCallbackQuery({ text: "Проверка подписки отключена." });
    if (ctx.chat) await deleteTracked(ctx.api, ctx.chat.id);
    await send(ctx, "Выберите действие:", { reply_markup: mainKeyboard() });
    return;
  }

  const ok = await isSubscribed(ctx);
  if (!ok) {
    await ctx.answerCallbackQuery({ text: "Подписка не найдена. Проверь ещё раз." });
    return;
  }

  await ctx.answerCallbackQuery({ text: "Отлично! Доступ открыт ✅" });
  if (ctx.chat) await deleteTracked(ctx.api, ctx.chat.id);
  await send(ctx, "Выберите действие:", { reply_markup: mainKeyboard() });
});

// ─── Ответы на вопросы теста (1–5 и назад) ────────────────────────────────
bot.callbackQuery(/^ans:([1-5])$/, async (ctx) => {
  const value = Number(ctx.match[1]);
  await handleAnswerCallback(ctx, value);
});

bot.callbackQuery("ans:back", async (ctx) => {
  await handleBackCallback(ctx);
});

// ─── Программа: навигация и выполнение ────────────────────────────────────
function buildExerciseCard(
  exercises: { id: number; completed: boolean; exercise: { id: number; title: string; description: string; details?: string | null; difficulty: string; skill: { title: string } } }[],
  index: number,
  totalDone: number
) {
  const pe = exercises[index];
  const ex = pe.exercise;
  const status = pe.completed ? "✅" : "⬜";
  const diffLabel = ex.difficulty === "beginner" ? "Начальный" : "Продвинутый";

  const text =
    `📋 Программа развития — ${totalDone}/${exercises.length} выполнено\n\n` +
    `${status} ${index + 1}/${exercises.length}: ${ex.skill.title}\n\n` +
    `📌 ${ex.title}\n${ex.description}\n\n` +
    `🎯 Уровень: ${diffLabel}`;

  const kb = new InlineKeyboard();
  if (index > 0) kb.text("⬅", `prog:nav:${index - 1}`);
  kb.text(`${index + 1}/${exercises.length}`, "prog:noop");
  if (index < exercises.length - 1) kb.text("➡", `prog:nav:${index + 1}`);
  if (ex.details) kb.row().text("📖 Подробнее", `prog:detail:${ex.id}:${index}`);
  if (!pe.completed) kb.row().text("✅ Выполнено", `prog:done:${pe.id}:${index}`);

  return { text, kb };
}

async function getMainKeyboard(userId: number) {
  const program = await prisma.developmentProgram.findFirst({
    where: { userId },
    orderBy: { generatedAt: "desc" },
    include: { exercises: { select: { completed: true } } },
  });
  if (!program) return mainKeyboard();
  const done = program.exercises.filter((e) => e.completed).length;
  const total = program.exercises.length;
  return mainKeyboard(`Программа (${done}/${total})`);
}

// ─── Управление активными карточками ───────────────────────────────────────
async function pauseTestCard(ctx: Context, userId: number) {
  const s = await prisma.setting.findUnique({
    where: { userId_key: { userId, key: "active_attempt" } },
  });
  if (!s) return;
  try {
    const state = JSON.parse(s.value);
    if (state.messageId && ctx.chat) {
      await ctx.api.editMessageText(
        ctx.chat.id,
        state.messageId,
        "⏸ Тест приостановлен.\n\nНажми «🧪 Пройти тест», чтобы продолжить с того же места."
      );
    }
  } catch { /* сообщение уже удалено или изменено */ }
}

async function dismissCard(ctx: Context, userId: number) {
  const s = await prisma.setting.findUnique({
    where: { userId_key: { userId, key: "last_card_message" } },
  });
  if (!s) return;
  try {
    const { chatId, messageId } = JSON.parse(s.value);
    await ctx.api.deleteMessage(chatId, messageId);
  } catch { /* сообщение устарело или уже удалено */ }
  await prisma.setting.deleteMany({ where: { userId, key: "last_card_message" } });
}

async function saveCard(userId: number, chatId: number, messageId: number) {
  await prisma.setting.upsert({
    where: { userId_key: { userId, key: "last_card_message" } },
    update: { value: JSON.stringify({ chatId, messageId }) },
    create: { userId, key: "last_card_message", value: JSON.stringify({ chatId, messageId }) },
  });
}

async function cleanupOnNavigation(ctx: Context, userId: number) {
  await Promise.all([
    pauseTestCard(ctx, userId),
    dismissCard(ctx, userId),
  ]);
}

async function loadProgram(userId: number) {
  return prisma.developmentProgram.findFirst({
    where: { userId },
    orderBy: { generatedAt: "desc" },
    include: {
      exercises: {
        include: { exercise: { include: { skill: true } } },
        orderBy: { id: "asc" },
      },
    },
  });
}

bot.callbackQuery(/^prog:detail:(\d+):(\d+)$/, async (ctx) => {
  const exerciseId = Number(ctx.match[1]);
  const index = Number(ctx.match[2]);

  const exercise = await prisma.exercise.findUnique({
    where: { id: exerciseId },
    include: { skill: true },
  });

  if (!exercise?.details) {
    await ctx.answerCallbackQuery({ text: "Подробное описание недоступно." });
    return;
  }

  const text = `📖 ${exercise.title}\n\n${exercise.details}`;
  const kb = new InlineKeyboard().text("← К упражнению", `prog:nav:${index}`);
  await ctx.editMessageText(text, { reply_markup: kb });
  await ctx.answerCallbackQuery();
});

bot.callbackQuery("prog:noop", async (ctx) => {
  await ctx.answerCallbackQuery();
});

bot.callbackQuery(/^prog:nav:(\d+)$/, async (ctx) => {
  const index = Number(ctx.match[1]);
  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (!user) { await ctx.answerCallbackQuery(); return; }

  const program = await loadProgram(user.id);
  if (!program || index < 0 || index >= program.exercises.length) {
    await ctx.answerCallbackQuery();
    return;
  }

  const done = program.exercises.filter((e) => e.completed).length;
  const { text, kb } = buildExerciseCard(program.exercises, index, done);
  await ctx.editMessageText(text, { reply_markup: kb });
  await ctx.answerCallbackQuery();
});

bot.callbackQuery(/^prog:done:(\d+):(\d+)$/, async (ctx) => {
  const peId = Number(ctx.match[1]);
  const index = Number(ctx.match[2]);

  const pe = await prisma.programExercise.findUnique({ where: { id: peId } });
  if (!pe) {
    await ctx.answerCallbackQuery({ text: "Упражнение не найдено." });
    return;
  }

  if (pe.completed) {
    await ctx.answerCallbackQuery({ text: "Уже отмечено как выполненное ✅" });
    return;
  }

  await prisma.programExercise.update({ where: { id: peId }, data: { completed: true } });
  await ctx.answerCallbackQuery({ text: "Отмечено как выполненное ✅" });

  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (!user) return;

  const program = await loadProgram(user.id);
  if (!program) return;

  const done = program.exercises.filter((e) => e.completed).length;
  const total = program.exercises.length;

  if (done === total) {
    await ctx.editMessageText(
      `🎉 Программа завершена!\n\nТы выполнил все ${total} упражнения. Отличная работа!\n\n` +
      `Пройди тест повторно, чтобы увидеть свой прогресс и получить новую программу.`,
      { reply_markup: new InlineKeyboard().text("🧪 Пройти тест снова", "retest:start") }
    );
    return;
  }

  const { text, kb } = buildExerciseCard(program.exercises, index, done);
  await ctx.editMessageText(text, { reply_markup: kb });
});

bot.callbackQuery("retest:start", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.chat) await deleteTracked(ctx.api, ctx.chat.id);
  await startTest(ctx);
});

bot.callbackQuery(/^thematic:start:(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.chat) await deleteTracked(ctx.api, ctx.chat.id);
  const testId = Number(ctx.match[1]);
  await startTest(ctx, testId);
});

// ─── 🧪 Пройти тест ────────────────────────────────────────────────────────
bot.hears("🧪 Пройти тест", async (ctx) => {
  if (shouldCheckSubscription()) {
    const ok = await isSubscribed(ctx);
    if (!ok) {
      const ch = process.env.REQUIRED_CHANNEL_ID!.trim();
      await send(ctx,
        `Нужна подписка на ${ch}. Подпишись и нажми "Я подписался".`,
        { reply_markup: subscribeKeyboard(ch) }
      );
      return;
    }
  }

  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (user) await dismissCard(ctx, user.id);

  // Предупреждаем если тест уже в процессе
  if (user) {
    const active = await prisma.setting.findUnique({
      where: { userId_key: { userId: user.id, key: "active_attempt" } },
    });
    if (active) {
      const kb = new InlineKeyboard()
        .text("▶️ Продолжить", "test:resume")
        .text("🔄 Начать заново", "test:restart");
      await send(ctx, "У тебя есть незавершённый тест. Продолжить или начать заново?", { reply_markup: kb });
      return;
    }
  }
  await startTest(ctx);
});

bot.callbackQuery("test:resume", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.chat) await deleteTracked(ctx.api, ctx.chat.id);
  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (!user) return;
  const active = await prisma.setting.findUnique({
    where: { userId_key: { userId: user.id, key: "active_attempt" } },
  });
  if (!active) {
    await startTest(ctx);
    return;
  }
  const state = JSON.parse(active.value) as { attemptId: number; index: number };
  await send(ctx, `Продолжаем с вопроса ${state.index + 1}.`);
  await resumeTest(ctx);
});

bot.callbackQuery("test:restart", async (ctx) => {
  await ctx.answerCallbackQuery();
  if (ctx.chat) await deleteTracked(ctx.api, ctx.chat.id);
  await startTest(ctx);
});

// ─── /cancel — отмена теста ─────────────────────────────────────────────────
bot.command("cancel", async (ctx) => {
  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (!user) return;

  const active = await prisma.setting.findUnique({
    where: { userId_key: { userId: user.id, key: "active_attempt" } },
  });
  if (!active) {
    await send(ctx, "Нет активного теста. Выберите действие:", { reply_markup: mainKeyboard() });
    return;
  }

  const state = JSON.parse(active.value) as { attemptId: number };
  await prisma.attempt.update({
    where: { id: state.attemptId },
    data: { finishedAt: new Date() },
  });
  await prisma.setting.delete({ where: { userId_key: { userId: user.id, key: "active_attempt" } } });
  await send(ctx, "Тест отменён. Результат не сохранён.", { reply_markup: mainKeyboard() });
});

// ─── 📈 Мой прогресс ───────────────────────────────────────────────────────
bot.hears("📈 Мой прогресс", async (ctx) => {
  const user = await prisma.user.findUnique({
    where: { telegramId: String(ctx.from!.id) },
  });
  if (!user) return;
  await cleanupOnNavigation(ctx, user.id);

  const attempts = await prisma.attempt.findMany({
    where: { userId: user.id, finishedAt: { not: null } },
    orderBy: { startedAt: "desc" },
    take: 5,
    include: {
      skillScores: { include: { skill: true } },
    },
  });

  if (!attempts.length) {
    await send(ctx, "Пока нет результатов. Нажми 🧪 Пройти тест.", { reply_markup: backKeyboard });
    return;
  }

  const latest = attempts[0];
  const date = latest.startedAt.toISOString().slice(0, 10);

  const maxPerSkill = 25;
  const sorted = [...latest.skillScores].sort((a, b) => b.score - a.score);

  // Строим карту предыдущих баллов для сравнения
  const prevScoreMap = new Map<number, number>();
  if (attempts.length > 1) {
    for (const ss of attempts[1].skillScores) prevScoreMap.set(ss.skillId, ss.score);
  }

  let msg = `📈 Последний результат (${date}):\n\nОбщий уровень: ${levelLabel(latest.level)}\n\n📊 По навыкам:\n`;
  for (const ss of sorted) {
    const pct = Math.round((ss.score / maxPerSkill) * 100);
    const bar = "█".repeat(Math.round(pct / 10)) + "░".repeat(10 - Math.round(pct / 10));
    const prev = prevScoreMap.get(ss.skillId);
    const delta = prev !== undefined
      ? ss.score > prev ? ` ▲${ss.score - prev}`
      : ss.score < prev ? ` ▼${prev - ss.score}`
      : " ▬"
      : "";
    msg += `\n${ss.skill.title}${delta}\n${bar} ${ss.score}/${maxPerSkill}\n`;
  }

  if (attempts.length > 1) {
    msg += `\n📅 История (последние ${attempts.length}):\n`;
    for (const a of attempts) {
      const d = a.startedAt.toISOString().slice(0, 10);
      msg += `• ${d} — ${a.score} баллов — ${levelLabel(a.level)}\n`;
    }
  }

  const progressMsg = await send(ctx, msg, { reply_markup: backKeyboard });
  if (ctx.chat) await saveCard(user.id, ctx.chat.id, progressMsg.message_id);

  // Диаграмма последнего результата
  if (latest.skillScores.length > 0) {
    try {
      const chartData = latest.skillScores.map((ss) => ({ title: ss.skill.title, score: ss.score }));
      const buf = await generateRadarChart(chartData);
      const photoMsg = await ctx.replyWithPhoto(new InputFile(buf, "skills.png"), {
        caption: `📊 Диаграмма навыков (${date})`,
      });
      if (ctx.chat) trackMsg(ctx.chat.id, photoMsg.message_id);
    } catch {
      // не критично
    }
  }
});

// ─── 📋 Моя программа ──────────────────────────────────────────────────────
bot.hears(/^📋/, async (ctx) => {
  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (!user) return;
  await cleanupOnNavigation(ctx, user.id);

  const program = await loadProgram(user.id);

  if (!program) {
    await send(ctx, "Программа пока не сформирована. Пройди тест 🧪", { reply_markup: backKeyboard });
    return;
  }

  const done = program.exercises.filter((e) => e.completed).length;
  const { text, kb } = buildExerciseCard(program.exercises, 0, done);
  const cardMsg = await send(ctx, text, { reply_markup: kb });
  if (ctx.chat) await saveCard(user.id, ctx.chat.id, cardMsg.message_id);
  await send(ctx, "Используй ⬅ ➡ для навигации по упражнениям:", { reply_markup: backKeyboard });

  if (!user.hasPaid) {
    const payKb = new InlineKeyboard().text(`💳 Купить полную программу — ${PAYMENT_AMOUNT} ₽`, "pay:start");
    await send(ctx,
      `🔒 Расширенная программа\n\n+6 дополнительных упражнений по твоим слабым навыкам.\n\nСтоимость: ${PAYMENT_AMOUNT} ₽`,
      { reply_markup: payKb }
    );
  }
});

// ─── 🎯 Настройки ──────────────────────────────────────────────────────────
bot.hears("🎯 Настройки", async (ctx) => {
  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (user) await cleanupOnNavigation(ctx, user.id);
  await send(ctx, "🎯 Настройки:", { reply_markup: settingsKeyboard });
});

bot.hears("⏱ Период ретеста", async (ctx) => {
  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (!user) return;
  await prisma.setting.upsert({
    where: { userId_key: { userId: user.id, key: "awaiting_retest_days" } },
    update: { value: "1" },
    create: { userId: user.id, key: "awaiting_retest_days", value: "1" },
  });
  await send(ctx, "⏱ Отправь число дней для ретеста (3–90). Например: 14");
});

bot.hears("🏠 В главное меню", async (ctx) => {
  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  const kb = user ? await getMainKeyboard(user.id) : mainKeyboard();
  await send(ctx, "Выберите действие:", { reply_markup: kb });
});

// ─── ℹ О боте ──────────────────────────────────────────────────────────────
bot.hears("ℹ О боте", async (ctx) => {
  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (user) await cleanupOnNavigation(ctx, user.id);
  await send(ctx,
    "🤖 Бот для диагностики и развития soft skills.\n\n" +
    "Оценивает 5 ключевых навыков:\n" +
    "• Коммуникация\n• Лидерство\n• Самоорганизация\n• Эмпатия\n• Критическое мышление\n\n" +
    "По результатам теста формирует персонализированную программу упражнений.",
    { reply_markup: backKeyboard }
  );
});

// ─── 👑 Admin: управление упражнениями ────────────────────────────────────
/**
 * /addexercise skill_code|Название|Описание|beginner|true
 * Пример: /addexercise leadership|Делегирование|Передай задачу коллеге|beginner|true
 */
bot.command("addexercise", async (ctx) => {
  if (!isAdmin(String(ctx.from!.id))) return;

  const text = ctx.match?.trim();
  if (!text) {
    await send(ctx,
      "Формат:\n/addexercise skill_code|Название|Описание|difficulty|isFree\n\n" +
      "skill_code: communication, leadership, self_organization, empathy, critical_thinking\n" +
      "difficulty: beginner | advanced\n" +
      "isFree: true | false\n\n" +
      "Пример:\n/addexercise communication|Активное слушание|Задавай 2 вопроса за разговор|beginner|true"
    );
    return;
  }

  const parts = text.split("|").map((s) => s.trim());
  if (parts.length < 5) {
    await send(ctx, "Нужно 5 полей через |: skill_code|Название|Описание|difficulty|isFree");
    return;
  }

  const [skillCode, title, description, difficulty, isFreeStr] = parts;
  const skill = await prisma.skill.findUnique({ where: { code: skillCode } });
  if (!skill) {
    await send(ctx, `Навык '${skillCode}' не найден. Доступные: communication, leadership, self_organization, empathy, critical_thinking`);
    return;
  }

  if (!["beginner", "advanced"].includes(difficulty)) {
    await send(ctx, "difficulty должно быть: beginner или advanced");
    return;
  }

  const exercise = await prisma.exercise.create({
    data: {
      skillId: skill.id,
      title,
      description,
      difficulty,
      isFree: isFreeStr.toLowerCase() === "true",
    },
  });

  await send(ctx, `✅ Упражнение добавлено (id: ${exercise.id})\n\n📌 ${title}\nНавык: ${skill.title}\nСложность: ${difficulty}\nБесплатное: ${exercise.isFree}`);
});

bot.command("listexercises", async (ctx) => {
  if (!isAdmin(String(ctx.from!.id))) return;

  const skillCode = ctx.match?.trim();
  const where = skillCode ? { skill: { code: skillCode } } : {};

  const exercises = await prisma.exercise.findMany({
    where,
    include: { skill: true },
    orderBy: [{ skillId: "asc" }, { id: "asc" }],
  });

  if (!exercises.length) {
    await send(ctx, "Упражнений не найдено.");
    return;
  }

  let msg = `📋 Упражнения (${exercises.length}):\n\n`;
  let currentSkill = "";
  for (const ex of exercises) {
    if (ex.skill.title !== currentSkill) {
      currentSkill = ex.skill.title;
      msg += `\n▪️ ${currentSkill}\n`;
    }
    const tag = ex.isFree ? "🆓" : "💳";
    msg += `  ${tag} #${ex.id} [${ex.difficulty}] ${ex.title}\n`;
  }
  msg += "\nДля удаления: /delexercise <id>";

  await send(ctx, msg);
});

bot.command("delexercise", async (ctx) => {
  if (!isAdmin(String(ctx.from!.id))) return;

  const id = Number(ctx.match?.trim());
  if (isNaN(id) || id <= 0) {
    await send(ctx, "Укажи id: /delexercise 5");
    return;
  }

  const ex = await prisma.exercise.findUnique({ where: { id }, include: { skill: true } });
  if (!ex) {
    await send(ctx, `Упражнение #${id} не найдено.`);
    return;
  }

  await prisma.exercise.delete({ where: { id } });
  await send(ctx, `🗑 Удалено: #${id} — ${ex.title} (${ex.skill.title})`);
});

bot.command("listquestions", async (ctx) => {
  if (!isAdmin(String(ctx.from!.id))) return;

  const questions = await prisma.question.findMany({
    include: { skill: true },
    orderBy: { order: "asc" },
  });

  let msg = `❓ Вопросы (${questions.length}):\n`;
  let currentSkill = "";
  for (const q of questions) {
    if (q.skill.title !== currentSkill) {
      currentSkill = q.skill.title;
      msg += `\n▪️ ${currentSkill}\n`;
    }
    msg += `  #${q.id} [${q.order}] ${q.text.slice(0, 60)}...\n`;
  }

  await send(ctx, msg);
});

bot.command("addquestion", async (ctx) => {
  if (!isAdmin(String(ctx.from!.id))) return;

  const text = ctx.match?.trim();
  if (!text) {
    await send(ctx,
      "Формат:\n/addquestion skill_code|Текст вопроса\n\n" +
      "skill_code: communication, leadership, self_organization, empathy, critical_thinking\n\n" +
      "Пример:\n/addquestion communication|Я стараюсь завершать разговор с чётким итогом."
    );
    return;
  }

  const sep = text.indexOf("|");
  if (sep === -1) {
    await send(ctx, "Нужно 2 поля через |: skill_code|Текст вопроса");
    return;
  }

  const skillCode = text.slice(0, sep).trim();
  const questionText = text.slice(sep + 1).trim();

  if (!questionText) {
    await send(ctx, "Текст вопроса не может быть пустым.");
    return;
  }

  const skill = await prisma.skill.findUnique({ where: { code: skillCode } });
  if (!skill) {
    await send(ctx, `Навык '${skillCode}' не найден. Доступные: communication, leadership, self_organization, empathy, critical_thinking`);
    return;
  }

  const activeTest = await prisma.test.findFirst({ where: { isActive: true } });
  if (!activeTest) {
    await send(ctx, "Активный тест не найден.");
    return;
  }

  const last = await prisma.question.findFirst({
    where: { testId: activeTest.id },
    orderBy: { order: "desc" },
  });

  const question = await prisma.question.create({
    data: {
      testId: activeTest.id,
      skillId: skill.id,
      order: (last?.order ?? 0) + 1,
      text: questionText,
    },
  });

  await send(ctx, `✅ Вопрос добавлен (id: ${question.id}, порядок: ${question.order})\n\nНавык: ${skill.title}\nТекст: ${questionText}`);
});

// ─── /help ─────────────────────────────────────────────────────────────────
bot.command("help", async (ctx) => {
  const isAdminUser = isAdmin(String(ctx.from!.id));
  let msg =
    "🤖 Команды бота:\n\n" +
    "/start — запустить бота\n" +
    "/cancel — отменить текущий тест\n" +
    "/help — показать эту справку\n";

  if (isAdminUser) {
    msg +=
      "\n👑 Команды администратора:\n\n" +
      "/stats — статистика пользователей и платежей\n" +
      "/users — последние 20 пользователей\n" +
      "/listquestions — список всех вопросов\n" +
      "/addquestion skill_code|Текст — добавить вопрос\n" +
      "/listexercises [skill_code] — список упражнений\n" +
      "/addexercise skill_code|Название|Описание|difficulty|isFree — добавить упражнение\n" +
      "/delexercise <id> — удалить упражнение\n";
  }

  await send(ctx, msg);
});

// ─── Обычный текст (ожидаем ввод настроек) ────────────────────────────────
bot.on("message:text", async (ctx) => {
  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (!user) return;

  const awaiting = await prisma.setting.findUnique({
    where: { userId_key: { userId: user.id, key: "awaiting_retest_days" } },
  });
  if (!awaiting) return;

  const n = Number(ctx.message.text.trim());
  if (!Number.isFinite(n) || n < 3 || n > 90) {
    await send(ctx, "Нужно число от 3 до 90. Например: 14");
    return;
  }

  await prisma.setting.upsert({
    where: { userId_key: { userId: user.id, key: "retest_days" } },
    update: { value: String(n) },
    create: { userId: user.id, key: "retest_days", value: String(n) },
  });

  await prisma.setting.delete({
    where: { userId_key: { userId: user.id, key: "awaiting_retest_days" } },
  });

  await send(ctx, `Ок. Период ретеста: ${n} дн. Выберите действие:`, { reply_markup: mainKeyboard() });
});

// ─── 💳 Оплата ─────────────────────────────────────────────────────────────
bot.callbackQuery("pay:start", async (ctx) => {
  const user = await prisma.user.findUnique({
    where: { telegramId: String(ctx.from!.id) },
  });
  if (!user) return;

  if (user.hasPaid) {
    await ctx.answerCallbackQuery({ text: "У тебя уже есть полный доступ ✅" });
    return;
  }

  await ctx.answerCallbackQuery();

  const provider = process.env.PAYMENT_PROVIDER ?? "yoomoney"; // yoomoney | donationalerts
  const label = await createPendingPayment(user.id, provider as "yoomoney" | "donationalerts");

  let payUrl: string;
  let providerName: string;
  if (provider === "donationalerts") {
    payUrl = buildDonationAlertsUrl(label);
    providerName = "DonationAlerts";
  } else {
    payUrl = buildYooMoneyUrl(label);
    providerName = "ЮMoney";
  }

  const kb = new InlineKeyboard().url(`💳 Оплатить ${PAYMENT_AMOUNT} ₽ через ${providerName}`, payUrl);
  await send(ctx,
    `💳 Оплата полной программы\n\nСтоимость: ${PAYMENT_AMOUNT} ₽\nПровайдер: ${providerName}\n\nПосле оплаты доступ откроется автоматически в течение 1 минуты.`,
    { reply_markup: kb }
  );
});

// ─── 👑 Команды администратора ─────────────────────────────────────────────
function isAdmin(telegramId: string) {
  return ADMIN_IDS.has(telegramId);
}

bot.command("stats", async (ctx) => {
  if (!isAdmin(String(ctx.from!.id))) return;

  const [totalUsers, paidUsers, totalAttempts, skillScores] = await Promise.all([
    prisma.user.count(),
    prisma.user.count({ where: { hasPaid: true } }),
    prisma.attempt.count({ where: { finishedAt: { not: null } } }),
    prisma.skillScore.groupBy({ by: ["skillId"], _avg: { score: true } }),
  ]);

  const payments = await prisma.payment.groupBy({
    by: ["status"],
    _count: { id: true },
    _sum: { amount: true },
  });

  const skills = await prisma.skill.findMany();
  const skillMap = Object.fromEntries(skills.map((s) => [s.id, s.title]));

  let msg = `📊 Статистика\n\n👤 Пользователей: ${totalUsers}\n💳 Оплативших: ${paidUsers}\n🧪 Завершённых тестов: ${totalAttempts}\n`;

  const success = payments.find((p) => p.status === "success");
  if (success) {
    msg += `\n💰 Успешных платежей: ${success._count.id} на сумму ${success._sum.amount} ₽`;
  }

  msg += `\n\n📈 Средние баллы по навыкам (из 25):\n`;
  for (const ss of skillScores) {
    msg += `• ${skillMap[ss.skillId]}: ${ss._avg.score?.toFixed(1) ?? "—"}\n`;
  }

  await send(ctx, msg);
});

bot.command("users", async (ctx) => {
  if (!isAdmin(String(ctx.from!.id))) return;

  const users = await prisma.user.findMany({
    orderBy: { createdAt: "desc" },
    take: 20,
    include: { _count: { select: { attempts: true } } },
  });

  let msg = `👥 Последние 20 пользователей:\n\n`;
  for (const u of users) {
    const name = u.username ? `@${u.username}` : (u.firstName ?? u.telegramId);
    msg += `${name} — тестов: ${u._count.attempts}${u.hasPaid ? " 💳" : ""}\n`;
  }

  await send(ctx, msg);
});

// ─── Helpers ───────────────────────────────────────────────────────────────
function levelLabel(level: string | null) {
  if (level === "low") return "Низкий";
  if (level === "medium") return "Средний";
  if (level === "high") return "Высокий";
  return "—";
}

// ─── Глобальный обработчик ошибок ──────────────────────────────────────────
bot.catch((err) => {
  const ctx = err.ctx;
  const e = err.error;
  console.error(`[${new Date().toISOString()}] Ошибка у пользователя ${ctx.from?.id}:`, e instanceof Error ? e.message : e);
});

// ─── Старт ─────────────────────────────────────────────────────────────────
startScheduler(bot);

process.on("SIGINT", async () => { await shutdownDb(); process.exit(0); });
process.on("SIGTERM", async () => { await shutdownDb(); process.exit(0); });

console.log("Подключаемся к Telegram...");
const publicCommands = [
  { command: "start", description: "Главное меню / личный дашборд" },
  { command: "cancel", description: "Отменить текущий тест" },
  { command: "help", description: "Список команд и справка" },
];

const adminCommands = [
  ...publicCommands,
  { command: "stats", description: "Статистика пользователей и платежей" },
  { command: "users", description: "Последние 20 пользователей" },
  { command: "listquestions", description: "Список всех вопросов" },
  { command: "listexercises", description: "Список упражнений" },
  { command: "addquestion", description: "Добавить вопрос: skill_code|Текст" },
  { command: "addexercise", description: "Добавить упражнение" },
  { command: "delexercise", description: "Удалить упражнение: <id>" },
];

bot.api.setMyCommands(publicCommands).catch(() => {});

for (const adminId of ADMIN_IDS) {
  bot.api.setMyCommands(adminCommands, {
    scope: { type: "chat", chat_id: Number(adminId) },
  }).catch(() => {});
}

bot.api.getMe()
  .then((me) => {
    console.log(`getMe OK: @${me.username}`);
    return bot.start({
      onStart: (info) => console.log(`Бот запущен: @${info.username}`),
    });
  })
  .catch((err) => {
    console.error("Ошибка:", err.message ?? err);
    console.error("Причина:", err.cause?.message ?? err.cause ?? "нет");
    console.error("Стек:", err.stack?.split("\n").slice(0,5).join("\n"));
    process.exit(1);
  });
