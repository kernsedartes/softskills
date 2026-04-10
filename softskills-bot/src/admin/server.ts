import "dotenv/config";
import express from "express";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { verifyYooMoneySignature, verifyDonationAlertsSignature, confirmPaymentByLabel } from "../bot/payment.js";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const PORT = Number(process.env.ADMIN_PORT ?? 3000);
const ADMIN_KEY = process.env.ADMIN_TOKEN ?? process.env.ADMIN_API_KEY ?? "";
const YOOMONEY_SECRET = process.env.YOOMONEY_SECRET ?? "";
const DONATIONALERTS_SECRET = process.env.DONATIONALERTS_SECRET ?? "";
const BOT_TOKEN = process.env.BOT_TOKEN!;

// ─── Middleware: проверка ключа для /admin/* ────────────────────────────────
function requireAdminKey(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const key = req.headers["x-admin-key"] ?? req.query.key;
  if (!ADMIN_KEY || key !== ADMIN_KEY) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}

// ─── Webhook: ЮMoney ────────────────────────────────────────────────────────
app.post("/webhook/yoomoney", async (req, res) => {
  const body = req.body as Record<string, string>;

  if (YOOMONEY_SECRET && !verifyYooMoneySignature(body, YOOMONEY_SECRET)) {
    res.status(400).send("Bad signature");
    return;
  }

  const label = body.label;
  if (!label) {
    res.status(400).send("No label");
    return;
  }

  const payment = await confirmPaymentByLabel(label);
  if (!payment) {
    // Возможно дублирующий webhook — отвечаем 200 чтобы ЮMoney не повторял
    res.sendStatus(200);
    return;
  }

  // Уведомляем пользователя через Telegram Bot API
  await notifyUser(payment.user.telegramId,
    "✅ Оплата подтверждена! Полная программа развития теперь доступна.\n\nНажми 📋 Моя программа чтобы увидеть все упражнения."
  );

  res.sendStatus(200);
});

// ─── Webhook: DonationAlerts ─────────────────────────────────────────────
app.post("/webhook/donationalerts", async (req, res) => {
  const body = req.body as Record<string, string>;

  if (DONATIONALERTS_SECRET && !verifyDonationAlertsSignature(body, DONATIONALERTS_SECRET)) {
    res.status(400).send("Bad signature");
    return;
  }

  // DonationAlerts передаёт comment как label
  const label = body.comment ?? body.message;
  if (!label) {
    res.sendStatus(400);
    return;
  }

  const payment = await confirmPaymentByLabel(label);
  if (payment) {
    await notifyUser(payment.user.telegramId,
      "✅ Оплата подтверждена! Полная программа развития теперь доступна.\n\nНажми 📋 Моя программа чтобы увидеть все упражнения."
    );
  }

  res.sendStatus(200);
});

// ─── Admin: статистика ───────────────────────────────────────────────────────
app.get("/admin/stats", requireAdminKey, async (_req, res) => {
  const [totalUsers, paidUsers, totalAttempts, payments, skillScores] =
    await Promise.all([
      prisma.user.count(),
      prisma.user.count({ where: { hasPaid: true } }),
      prisma.attempt.count({ where: { finishedAt: { not: null } } }),
      prisma.payment.groupBy({
        by: ["status"],
        _count: { id: true },
        _sum: { amount: true },
      }),
      prisma.skillScore.groupBy({
        by: ["skillId"],
        _avg: { score: true },
      }),
    ]);

  const skills = await prisma.skill.findMany();
  const skillMap = Object.fromEntries(skills.map((s) => [s.id, s.title]));

  const avgBySkill = skillScores.map((ss) => ({
    skill: skillMap[ss.skillId],
    avgScore: Number(ss._avg.score?.toFixed(1) ?? 0),
  }));

  res.json({
    users: { total: totalUsers, paid: paidUsers },
    tests: { completions: totalAttempts },
    payments,
    avgSkillScores: avgBySkill,
  });
});

// ─── Admin: пользователи ────────────────────────────────────────────────────
app.get("/admin/users", requireAdminKey, async (req, res) => {
  const take = Math.min(Number(req.query.limit ?? 50), 200);
  const skip = Number(req.query.offset ?? 0);

  const users = await prisma.user.findMany({
    orderBy: { createdAt: "desc" },
    take,
    skip,
    select: {
      id: true,
      telegramId: true,
      username: true,
      firstName: true,
      hasPaid: true,
      createdAt: true,
      _count: { select: { attempts: true } },
    },
  });

  res.json(users);
});

// ─── Admin: упражнения ──────────────────────────────────────────────────────
app.get("/admin/exercises", requireAdminKey, async (_req, res) => {
  const exercises = await prisma.exercise.findMany({
    include: { skill: true },
    orderBy: [{ skillId: "asc" }, { difficulty: "asc" }],
  });
  res.json(exercises);
});

app.post("/admin/exercises", requireAdminKey, async (req, res) => {
  const { skillCode, title, description, difficulty, type, isFree } = req.body as {
    skillCode: string;
    title: string;
    description: string;
    difficulty: "beginner" | "advanced";
    type?: string;
    isFree?: boolean;
  };

  if (!skillCode || !title || !description || !difficulty) {
    res.status(400).json({ error: "skillCode, title, description, difficulty are required" });
    return;
  }

  const skill = await prisma.skill.findUnique({ where: { code: skillCode } });
  if (!skill) {
    res.status(404).json({ error: `Skill '${skillCode}' not found` });
    return;
  }

  const exercise = await prisma.exercise.create({
    data: {
      skillId: skill.id,
      title,
      description,
      difficulty,
      type: type ?? "text",
      isFree: isFree ?? true,
    },
    include: { skill: true },
  });

  res.status(201).json(exercise);
});

app.delete("/admin/exercises/:id", requireAdminKey, async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }

  await prisma.exercise.delete({ where: { id } }).catch(() => null);
  res.sendStatus(204);
});

// ─── Admin: вопросы ─────────────────────────────────────────────────────────
app.get("/admin/questions", requireAdminKey, async (_req, res) => {
  const questions = await prisma.question.findMany({
    include: { skill: true, test: true },
    orderBy: { order: "asc" },
  });
  res.json(questions);
});

app.post("/admin/questions", requireAdminKey, async (req, res) => {
  const { testId, skillCode, text } = req.body as {
    testId: number;
    skillCode: string;
    text: string;
  };

  if (!testId || !skillCode || !text) {
    res.status(400).json({ error: "testId, skillCode, text are required" });
    return;
  }

  const skill = await prisma.skill.findUnique({ where: { code: skillCode } });
  if (!skill) {
    res.status(404).json({ error: `Skill '${skillCode}' not found` });
    return;
  }

  const last = await prisma.question.findFirst({
    where: { testId },
    orderBy: { order: "desc" },
  });

  const question = await prisma.question.create({
    data: {
      testId,
      skillId: skill.id,
      order: (last?.order ?? 0) + 1,
      text,
    },
    include: { skill: true },
  });

  res.status(201).json(question);
});

app.delete("/admin/questions/:id", requireAdminKey, async (req, res) => {
  const id = Number(req.params.id);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }

  await prisma.question.delete({ where: { id } }).catch(() => null);
  res.sendStatus(204);
});

// ─── Admin: платежи ─────────────────────────────────────────────────────────
app.get("/admin/payments", requireAdminKey, async (req, res) => {
  const take = Math.min(Number(req.query.limit ?? 50), 200);
  const payments = await prisma.payment.findMany({
    orderBy: { createdAt: "desc" },
    take,
    include: {
      user: { select: { telegramId: true, username: true } },
    },
  });
  res.json(payments);
});

// ─── Helpers ────────────────────────────────────────────────────────────────
async function notifyUser(telegramId: string, text: string) {
  try {
    await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: telegramId, text }),
    });
  } catch {
    // не критично — платёж уже зафиксирован
  }
}

// ─── Старт ──────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`Admin server running on port ${PORT}`);
});

process.on("SIGINT", async () => { await prisma.$disconnect(); await pool.end(); process.exit(0); });
process.on("SIGTERM", async () => { await prisma.$disconnect(); await pool.end(); process.exit(0); });
