import { createHash } from "crypto";
import { prisma } from "./db";

export const PAYMENT_AMOUNT = 299;

// ─── ЮMoney ────────────────────────────────────────────────────────────────

/** Формирует URL формы быстрой оплаты ЮMoney */
export function buildYooMoneyUrl(label: string): string {
  const receiver = process.env.YOOMONEY_WALLET!;
  const p = new URLSearchParams({
    receiver,
    "quickpay-form": "button",
    targets: "Полная программа развития soft skills",
    paymentType: "AC",
    sum: String(PAYMENT_AMOUNT),
    label,
  });
  return `https://yoomoney.ru/quickpay/form?${p.toString()}`;
}

/** Проверяет подпись webhook-уведомления ЮMoney */
export function verifyYooMoneySignature(
  body: Record<string, string>,
  secret: string
): boolean {
  const fields = [
    body.notification_type ?? "",
    body.operation_id ?? "",
    body.amount ?? "",
    body.currency ?? "",
    body.datetime ?? "",
    body.sender ?? "",
    body.codepro ?? "",
    secret,
    body.label ?? "",
  ];
  const expected = createHash("sha1").update(fields.join("&")).digest("hex");
  return expected === body.sha1_hash;
}

// ─── DonationAlerts ─────────────────────────────────────────────────────────

/**
 * Проверяет подпись webhook-уведомления DonationAlerts.
 * DonationAlerts подписывает по полям: id + name + username + amount + currency + created_at + secret_key
 * Подпись передаётся в поле `secret` как MD5-хэш конкатенации.
 */
export function verifyDonationAlertsSignature(
  body: Record<string, string>,
  secretKey: string
): boolean {
  const fields = [
    body.id ?? "",
    body.name ?? "",
    body.username ?? "",
    body.amount ?? "",
    body.currency ?? "",
    body.created_at ?? "",
    secretKey,
  ];
  const expected = createHash("md5").update(fields.join("")).digest("hex");
  return expected === body.secret;
}

/** Формирует URL донации DonationAlerts */
export function buildDonationAlertsUrl(label: string): string {
  const token = process.env.DONATIONALERTS_TOKEN!;
  const p = new URLSearchParams({
    token,
    sum: String(PAYMENT_AMOUNT),
    currency: "RUB",
    comment: label,
  });
  return `https://www.donationalerts.com/r/${process.env.DONATIONALERTS_USERNAME}?${p.toString()}`;
}

// ─── DB helpers ─────────────────────────────────────────────────────────────

/**
 * Создаёт запись ожидающего платежа и возвращает label (внешний id).
 * Если уже есть актуальный pending-платёж (не старше 30 мин) — возвращает его label.
 */
export async function createPendingPayment(
  userId: number,
  provider: "yoomoney" | "donationalerts"
): Promise<string> {
  const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000);
  const existing = await prisma.payment.findFirst({
    where: {
      userId,
      status: "pending",
      createdAt: { gte: thirtyMinAgo },
    },
    orderBy: { createdAt: "desc" },
  });

  if (existing?.providerPaymentId) return existing.providerPaymentId;

  const label = `tg_${userId}_${Date.now()}`;
  await prisma.payment.create({
    data: {
      userId,
      amount: PAYMENT_AMOUNT,
      currency: "RUB",
      status: "pending",
      provider,
      providerPaymentId: label,
    },
  });
  return label;
}

/**
 * Подтверждает платёж по label:
 * 1. Обновляет Payment.status → success
 * 2. Ставит User.hasPaid = true
 * 3. Добавляет платные упражнения в программу
 * Возвращает объект payment с user или null если не найден
 */
export async function confirmPaymentByLabel(label: string) {
  const payment = await prisma.payment.findFirst({
    where: { providerPaymentId: label, status: "pending" },
    include: { user: true },
  });
  if (!payment) return null;

  await prisma.$transaction([
    prisma.payment.update({
      where: { id: payment.id },
      data: { status: "success" },
    }),
    prisma.user.update({
      where: { id: payment.userId },
      data: { hasPaid: true },
    }),
  ]);

  await addPaidExercisesToProgram(payment.userId);

  return payment;
}

/** Добавляет по 2 платных упражнения на каждый из 3 слабых навыков */
async function addPaidExercisesToProgram(userId: number) {
  const program = await prisma.developmentProgram.findFirst({
    where: { userId },
    orderBy: { generatedAt: "desc" },
    include: {
      attempt: { include: { skillScores: true } },
    },
  });
  if (!program) return;

  const weakest = [...program.attempt.skillScores]
    .sort((a, b) => a.score - b.score)
    .slice(0, 3);

  for (const ss of weakest) {
    const paidExercises = await prisma.exercise.findMany({
      where: { skillId: ss.skillId, isFree: false },
      take: 2,
    });

    for (const ex of paidExercises) {
      await prisma.programExercise
        .create({ data: { programId: program.id, exerciseId: ex.id } })
        .catch(() => {/* ignore duplicate */});
    }
  }
}
