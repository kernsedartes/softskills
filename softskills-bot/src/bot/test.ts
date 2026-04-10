import { InputFile } from "grammy";
import type { Context } from "grammy";
import { prisma } from "./db";
import { scaleInlineKeyboard, mainKeyboard, backKeyboard } from "./menu";
import { generateRadarChart } from "./chart";
import { send, trackMsg } from "./tracking";

type ActiveAttemptState = {
  attemptId: number;
  index: number;
  messageId?: number;
  answeredIds?: number[]; // для адаптивных тематических тестов
};

const SCALE_INFO =
  "Оцени каждое утверждение по шкале 1–5:\n1 — совсем не про меня\n5 — полностью про меня";

export async function startTest(ctx: Context, testId?: number) {
  const user = await upsertUser(ctx);

  // Закрываем незавершённую попытку, если есть
  await prisma.attempt.updateMany({
    where: { userId: user.id, finishedAt: null },
    data: { finishedAt: new Date() },
  });
  await prisma.setting.deleteMany({ where: { userId: user.id, key: "active_attempt" } });

  const test = await prisma.test.findFirst({
    where: testId ? { id: testId } : { isActive: true, type: "general" },
    include: { questions: { orderBy: { order: "asc" } } },
  });

  if (!test) {
    await send(ctx, "Тест не найден. Обратись к администратору.");
    return;
  }

  const attempt = await prisma.attempt.create({
    data: { userId: user.id, testId: test.id },
  });

  const isThematic = test.type === "thematic";
  const intro = isThematic
    ? `🎯 ${test.title}\n\n${SCALE_INFO}\n\nВсего вопросов: ${test.questions.length}\n\nВопросы подбираются адаптивно по мере прохождения.`
    : `🧪 ${test.title}\n\n${SCALE_INFO}\n\nВсего вопросов: ${test.questions.length}`;

  await send(ctx, intro);
  await askQuestion(ctx, attempt.id, 0);
}

export async function handleAnswerCallback(ctx: Context, value: number) {
  const user = await prisma.user.findUnique({
    where: { telegramId: String(ctx.from!.id) },
  });
  if (!user) return;

  const state = await getActiveAttempt(user.id);
  if (!state) {
    await ctx.answerCallbackQuery({ text: "Нет активного теста." });
    return;
  }

  const attempt = await prisma.attempt.findUnique({
    where: { id: state.attemptId },
    include: { test: { include: { questions: { orderBy: { order: "asc" } } } } },
  });
  if (!attempt) return;

  // Определяем текущий вопрос
  const isThematic = attempt.test.type === "thematic";
  let currentQuestion;

  if (isThematic) {
    const answeredIds = state.answeredIds ?? [];
    const unanswered = attempt.test.questions.filter((q) => !answeredIds.includes(q.id));
    currentQuestion = unanswered[0]; // первый из неотвеченных (выбранный в askQuestion)
  } else {
    currentQuestion = attempt.test.questions[state.index];
  }

  if (!currentQuestion) {
    await ctx.answerCallbackQuery({ text: "Вопрос не найден." });
    return;
  }

  await prisma.answer.upsert({
    where: { attemptId_questionId: { attemptId: attempt.id, questionId: currentQuestion.id } },
    update: { value },
    create: { attemptId: attempt.id, questionId: currentQuestion.id, value },
  });

  await ctx.answerCallbackQuery({ text: `Ответ сохранён: ${value}` });

  const nextIndex = state.index + 1;
  const nextAnsweredIds = isThematic
    ? [...(state.answeredIds ?? []), currentQuestion.id]
    : undefined;

  const msgId = ctx.callbackQuery?.message?.message_id;
  await askQuestion(ctx, attempt.id, nextIndex, msgId, nextAnsweredIds);
}

export async function handleBackCallback(ctx: Context) {
  const user = await prisma.user.findUnique({
    where: { telegramId: String(ctx.from!.id) },
  });
  if (!user) return;

  const state = await getActiveAttempt(user.id);
  if (!state || state.index === 0) {
    await ctx.answerCallbackQuery({ text: "Это первый вопрос." });
    return;
  }

  const attempt = await prisma.attempt.findUnique({
    where: { id: state.attemptId },
    include: { test: true },
  });

  if (attempt?.test.type === "thematic") {
    await ctx.answerCallbackQuery({ text: "В адаптивном тесте нельзя вернуться назад." });
    return;
  }

  const prevIndex = state.index - 1;
  await ctx.answerCallbackQuery({ text: "Вернулись к предыдущему вопросу." });
  const msgId = ctx.callbackQuery?.message?.message_id;
  await askQuestion(ctx, state.attemptId, prevIndex, msgId);
}

export async function resumeTest(ctx: Context) {
  const user = await prisma.user.findUnique({ where: { telegramId: String(ctx.from!.id) } });
  if (!user) return;
  const state = await getActiveAttempt(user.id);
  if (!state) { await startTest(ctx); return; }
  await askQuestion(ctx, state.attemptId, state.index, state.messageId, state.answeredIds);
}

// ─── Выбор следующего вопроса (адаптивный алгоритм) ───────────────────────
function pickAdaptiveQuestion(
  questions: { id: number; text: string; difficulty: string; order: number; testId: number; skillId: number }[],
  answeredIds: number[],
  answers: { value: number }[]
) {
  const unanswered = questions.filter((q) => !answeredIds.includes(q.id));
  if (!unanswered.length) return null;

  // Определяем целевую сложность по текущему среднему баллу
  let targetDifficulty = "medium";
  if (answers.length >= 2) {
    const avg = answers.reduce((s, a) => s + a.value, 0) / answers.length;
    const pct = (avg - 1) / 4; // нормируем 1–5 в 0–1
    if (pct >= 0.7) targetDifficulty = "hard";
    else if (pct <= 0.4) targetDifficulty = "easy";
  }

  // Ищем вопрос нужной сложности
  const preferred = unanswered.filter((q) => q.difficulty === targetDifficulty);
  const pool = preferred.length ? preferred : unanswered;

  // Случайный из подходящих
  return pool[Math.floor(Math.random() * pool.length)];
}

// ─── Задать вопрос ─────────────────────────────────────────────────────────
async function askQuestion(
  ctx: Context,
  attemptId: number,
  index: number,
  editMessageId?: number,
  answeredIds?: number[]
) {
  const attempt = await prisma.attempt.findUnique({
    where: { id: attemptId },
    include: {
      test: { include: { questions: { orderBy: { order: "asc" } } } },
      answers: true,
    },
  });
  if (!attempt) return;

  const questions = attempt.test.questions;
  const isThematic = attempt.test.type === "thematic";
  const total = questions.length;

  // Проверяем завершение
  const doneCount = isThematic ? (answeredIds?.length ?? 0) : index;
  if (doneCount >= total) {
    if (editMessageId && ctx.chat) {
      try {
        await ctx.api.editMessageReplyMarkup(ctx.chat.id, editMessageId, { reply_markup: undefined });
      } catch { /* ignore */ }
    }
    await finishAttempt(ctx, attemptId);
    return;
  }

  // Выбираем вопрос
  let q;
  if (isThematic) {
    q = pickAdaptiveQuestion(questions, answeredIds ?? [], attempt.answers);
    if (!q) {
      await finishAttempt(ctx, attemptId);
      return;
    }
  } else {
    q = questions[index];
  }

  const diffLabel: Record<string, string> = { easy: "🟢", medium: "🟡", hard: "🔴" };
  const diffIcon = isThematic ? ` ${diffLabel[q.difficulty] ?? ""}` : "";
  const text = `Вопрос ${doneCount + 1}/${total}${diffIcon}:\n\n${q.text}`;
  const reply_markup = scaleInlineKeyboard(isThematic ? 0 : index); // в тематическом нет кнопки "назад"

  let messageId: number | undefined;
  if (editMessageId && ctx.chat) {
    try {
      await ctx.api.editMessageText(ctx.chat.id, editMessageId, text, { reply_markup });
      messageId = editMessageId;
    } catch {
      const sent = await send(ctx, text, { reply_markup });
      messageId = sent.message_id;
    }
  } else {
    const sent = await send(ctx, text, { reply_markup });
    messageId = sent.message_id;
  }

  await setActiveAttempt(attempt.userId, { attemptId, index, messageId, answeredIds });
}

// ─── Завершение теста ──────────────────────────────────────────────────────
async function finishAttempt(ctx: Context, attemptId: number) {
  const attempt = await prisma.attempt.findUnique({
    where: { id: attemptId },
    include: {
      answers: { include: { question: true } },
      test: true,
      user: true,
    },
  });
  if (!attempt) return;

  const isThematic = attempt.test.type === "thematic";

  const totalScore = attempt.answers.reduce((s, a) => s + a.value, 0);
  const max = attempt.answers.length * 5;
  const level =
    totalScore <= Math.round(max * 0.45) ? "low"
    : totalScore <= Math.round(max * 0.75) ? "medium"
    : "high";

  await prisma.attempt.update({
    where: { id: attemptId },
    data: { score: totalScore, level, finishedAt: new Date() },
  });

  // Баллы по навыкам
  const bySkill: Record<number, number> = {};
  for (const a of attempt.answers) {
    bySkill[a.question.skillId] = (bySkill[a.question.skillId] ?? 0) + a.value;
  }
  for (const [skillIdStr, score] of Object.entries(bySkill)) {
    await prisma.skillScore.create({
      data: { attemptId, skillId: Number(skillIdStr), score },
    });
  }

  await clearActiveAttempt(attempt.userId);

  const skills = await prisma.skill.findMany();
  const skillMap = Object.fromEntries(skills.map((s) => [s.id, s]));

  const questionCountBySkill: Record<number, number> = {};
  for (const a of attempt.answers) {
    questionCountBySkill[a.question.skillId] = (questionCountBySkill[a.question.skillId] ?? 0) + 1;
  }

  const skillScores = Object.entries(bySkill).map(([id, score]) => {
    const skillId = Number(id);
    const qCount = questionCountBySkill[skillId] ?? 5;
    const maxForSkill = qCount * 5;
    const pct = score / maxForSkill;
    const skillLevel = pct <= 0.45 ? "low" : pct <= 0.75 ? "medium" : "high";
    return { skill: skillMap[skillId], score, maxForSkill, skillLevel };
  });

  const skillScoresSorted = [...skillScores].sort((a, b) => b.score - a.score);

  // ─── Результаты ───────────────────────────────────────────────────────────
  if (isThematic) {
    // Тематический тест — короткий результат
    let resultMsg = `✅ Углублённый тест завершён!\n\n`;
    resultMsg += `Результат: ${totalScore}/${max} — ${levelLabel(level)}\n\n`;
    for (const { skill, score, maxForSkill, skillLevel } of skillScoresSorted) {
      const pct = Math.round((score / maxForSkill) * 100);
      resultMsg += `${skill.title}: ${levelLabel(skillLevel)}\n${progressBar(pct)} ${pct}%\n`;
    }
    await send(ctx, resultMsg, { reply_markup: backKeyboard });
    return;
  }

  // ─── Общий тест — полный результат ────────────────────────────────────────
  let resultMsg = `✅ Тест завершён!\n\nОбщий результат: ${totalScore}/${max} — ${levelLabel(level)}\n\n📊 Результаты по навыкам:\n`;
  for (const { skill, score, maxForSkill, skillLevel } of skillScoresSorted) {
    const pct = Math.round((score / maxForSkill) * 100);
    resultMsg += `\n${skill.title} — ${levelLabel(skillLevel)}\n${progressBar(pct)} ${score}/${maxForSkill}\n`;
  }
  await send(ctx, resultMsg);

  // Диаграмма
  try {
    const chartData = skillScores.map(({ skill, score }) => ({ title: skill.title, score }));
    const chartBuffer = await generateRadarChart(chartData);
    const photoMsg = await ctx.replyWithPhoto(new InputFile(chartBuffer, "skills.png"), {
      caption: "📊 Диаграмма твоих soft skills",
    });
    if (ctx.chat) trackMsg(ctx.chat.id, photoMsg.message_id);
  } catch { /* не критично */ }

  // Программа развития
  const weakest = [...skillScores].sort((a, b) => a.score - b.score).slice(0, 3);
  const programItems: { exerciseId: number }[] = [];
  for (const { skill } of weakest) {
    const exercises = await prisma.exercise.findMany({
      where: { skillId: skill.id, isFree: true },
      take: 2,
    });
    programItems.push(...exercises.map((e) => ({ exerciseId: e.id })));
  }

  await prisma.developmentProgram.create({
    data: {
      userId: attempt.userId,
      attemptId,
      exercises: { create: programItems },
    },
  });

  let programMsg = `📋 Программа развития сформирована!\n\nФокус на навыках:\n`;
  for (const { skill, score, maxForSkill, skillLevel } of weakest) {
    const pct = Math.round((score / maxForSkill) * 100);
    programMsg += `• ${skill.title} — ${pct}% (${levelLabel(skillLevel)})\n`;
  }
  programMsg += `\nНажми "📋 Моя программа" чтобы увидеть упражнения.`;
  await send(ctx, programMsg, { reply_markup: backKeyboard });

  // Рекомендации
  const recs = await prisma.recommendation.findMany({
    where: { OR: weakest.map((w) => ({ skillId: w.skill.id, level: w.skillLevel })) },
    include: { skill: true },
  });
  if (recs.length > 0) {
    let recMsg = `💡 Рекомендации для тебя:\n`;
    for (const { skill, skillLevel } of weakest) {
      const rec = recs.find((r) => r.skillId === skill.id && r.level === skillLevel);
      if (rec) recMsg += `\n${skill.title} (${levelLabel(skillLevel)}):\n${rec.text}\n`;
    }
    await send(ctx, recMsg);
  }

  // Предлагаем тематические тесты по слабым навыкам
  const thematicTests = await prisma.test.findMany({
    where: {
      type: "thematic",
      isActive: true,
      skillId: { in: weakest.map((w) => w.skill.id) },
    },
    include: { skill: true },
  });

  if (thematicTests.length > 0) {
    const { InlineKeyboard } = await import("grammy");
    const kb = new InlineKeyboard();
    for (const t of thematicTests) {
      kb.row().text(`🎯 Углублённый тест: ${t.skill!.title}`, `thematic:start:${t.id}`);
    }
    await send(ctx,
      `🎯 Хочешь разобраться глубже?\n\nПо твоим слабым навыкам доступны углублённые адаптивные тесты — вопросы подбираются под твой уровень в процессе прохождения.`,
      { reply_markup: kb }
    );
  }

  // Ретест
  const days = await getRetestDays(attempt.userId);
  const runAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  await prisma.reminder.create({
    data: {
      userId: attempt.userId,
      type: "retest",
      runAt,
      payload: { testId: attempt.testId },
    },
  });
  await send(ctx, `⏱ Напомню повторить тест через ${days} дн.`);
}

// ─── Helpers ───────────────────────────────────────────────────────────────
function progressBar(pct: number): string {
  const filled = Math.round(pct / 10);
  return "█".repeat(filled) + "░".repeat(10 - filled);
}

function levelLabel(level: string | null) {
  if (level === "low") return "Низкий";
  if (level === "medium") return "Средний";
  return "Высокий";
}

async function getRetestDays(userId: number): Promise<number> {
  const s = await prisma.setting.findUnique({
    where: { userId_key: { userId, key: "retest_days" } },
  });
  const n = s ? Number(s.value) : 14;
  return Number.isFinite(n) && n >= 3 && n <= 90 ? n : 14;
}

async function setActiveAttempt(userId: number, state: ActiveAttemptState) {
  await prisma.setting.upsert({
    where: { userId_key: { userId, key: "active_attempt" } },
    update: { value: JSON.stringify(state) },
    create: { userId, key: "active_attempt", value: JSON.stringify(state) },
  });
}

async function getActiveAttempt(userId: number): Promise<ActiveAttemptState | null> {
  const s = await prisma.setting.findUnique({
    where: { userId_key: { userId, key: "active_attempt" } },
  });
  if (!s) return null;
  try { return JSON.parse(s.value); } catch { return null; }
}

async function clearActiveAttempt(userId: number) {
  await prisma.setting.deleteMany({ where: { userId, key: "active_attempt" } });
}

async function upsertUser(ctx: Context) {
  return prisma.user.upsert({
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
}
