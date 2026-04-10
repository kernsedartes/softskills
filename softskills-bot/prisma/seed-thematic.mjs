import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

// 12 вопросов на каждый навык: 4 easy + 4 medium + 4 hard
const THEMATIC_QUESTIONS = {
  communication: [
    { text: "Я здороваюсь первым в новых ситуациях.", difficulty: "easy" },
    { text: "Когда меня просят что-то объяснить, я стараюсь говорить просто.", difficulty: "easy" },
    { text: "Я слежу за тем, понимает ли меня собеседник.", difficulty: "easy" },
    { text: "Я стараюсь не перебивать других в разговоре.", difficulty: "easy" },
    { text: "Я умею донести сложную идею простыми словами.", difficulty: "medium" },
    { text: "Я замечаю, когда разговор уходит не в ту сторону, и возвращаю его к теме.", difficulty: "medium" },
    { text: "Я адаптирую стиль общения в зависимости от собеседника.", difficulty: "medium" },
    { text: "После важного разговора я проверяю, правильно ли меня поняли.", difficulty: "medium" },
    { text: "Я могу убедить человека с противоположной позицией без давления.", difficulty: "hard" },
    { text: "В напряжённых переговорах я сохраняю конструктивный тон.", difficulty: "hard" },
    { text: "Я умею выявлять скрытые интересы собеседника и работать с ними.", difficulty: "hard" },
    { text: "Я могу одновременно вести разговор, отслеживать эмоции и управлять ходом диалога.", difficulty: "hard" },
  ],
  leadership: [
    { text: "Я готов взять на себя ответственность за результат задачи.", difficulty: "easy" },
    { text: "Я стараюсь помогать коллегам, когда они застряли на проблеме.", difficulty: "easy" },
    { text: "Я предлагаю идеи на общих встречах.", difficulty: "easy" },
    { text: "Я выполняю данные обещания.", difficulty: "easy" },
    { text: "Я умею мотивировать других, не прибегая к давлению.", difficulty: "medium" },
    { text: "Я замечаю сильные стороны людей и стараюсь их использовать.", difficulty: "medium" },
    { text: "Я принимаю решения и готов объяснить свой выбор.", difficulty: "medium" },
    { text: "Я помогаю команде сохранять фокус в сложных ситуациях.", difficulty: "medium" },
    { text: "Я умею вести команду через изменения, сохраняя её мотивацию.", difficulty: "hard" },
    { text: "Я создаю условия, в которых люди хотят работать лучше без внешнего контроля.", difficulty: "hard" },
    { text: "Я умею справляться с конфликтами внутри команды, не занимая чью-либо сторону.", difficulty: "hard" },
    { text: "Я умею делегировать задачи так, чтобы люди росли, а не просто выполняли поручения.", difficulty: "hard" },
  ],
  self_organization: [
    { text: "Я начинаю рабочий день с чёткого плана.", difficulty: "easy" },
    { text: "Я использую списки задач или инструменты для планирования.", difficulty: "easy" },
    { text: "Я стараюсь выполнять задачи в обозначенный срок.", difficulty: "easy" },
    { text: "Я убираю отвлекающие факторы, когда нужно сосредоточиться.", difficulty: "easy" },
    { text: "Я умею расставлять приоритеты при большом количестве задач.", difficulty: "medium" },
    { text: "Я регулярно пересматриваю свои планы и корректирую их.", difficulty: "medium" },
    { text: "Я умею реалистично оценивать сроки до начала работы.", difficulty: "medium" },
    { text: "Я справляюсь с несколькими проектами одновременно без потери качества.", difficulty: "medium" },
    { text: "Я сохраняю продуктивность в условиях постоянных изменений.", difficulty: "hard" },
    { text: "Я создаю системы, которые работают автономно без постоянного контроля.", difficulty: "hard" },
    { text: "Я умею восстанавливать эффективность после периодов высокой нагрузки.", difficulty: "hard" },
    { text: "Я точно оцениваю, сколько займёт сложная задача, и придерживаюсь оценки.", difficulty: "hard" },
  ],
  empathy: [
    { text: "Я замечаю, когда кому-то из окружения плохо.", difficulty: "easy" },
    { text: "Я стараюсь не осуждать людей за их чувства.", difficulty: "easy" },
    { text: "Я выражаю поддержку людям в трудных ситуациях.", difficulty: "easy" },
    { text: "Я интересуюсь, как дела у людей, с которыми работаю.", difficulty: "easy" },
    { text: "Я умею поставить себя на место другого в конфликтной ситуации.", difficulty: "medium" },
    { text: "Я замечаю невербальные сигналы — мимику, тон голоса, язык тела.", difficulty: "medium" },
    { text: "Я умею поддержать человека, не навязывая своё мнение.", difficulty: "medium" },
    { text: "Я реагирую на эмоции людей так, что они чувствуют себя услышанными.", difficulty: "medium" },
    { text: "Я умею работать с людьми, чьи ценности сильно отличаются от моих.", difficulty: "hard" },
    { text: "Я могу выявить эмоциональный подтекст в разговоре и работать с ним явно.", difficulty: "hard" },
    { text: "Я умею помочь человеку разобраться в своих чувствах, не проецируя своё.", difficulty: "hard" },
    { text: "Я сохраняю эмпатию в ситуациях, когда сам испытываю стресс или давление.", difficulty: "hard" },
  ],
  critical_thinking: [
    { text: "Я проверяю информацию перед тем, как поделиться ею.", difficulty: "easy" },
    { text: "Я задаю уточняющие вопросы, прежде чем принять чужое мнение.", difficulty: "easy" },
    { text: "Я стараюсь рассматривать несколько точек зрения на проблему.", difficulty: "easy" },
    { text: "Я отличаю факты от предположений в разговоре.", difficulty: "easy" },
    { text: "Я умею находить слабые места в аргументации — своей и чужой.", difficulty: "medium" },
    { text: "Я задаю вопрос «почему?» несколько раз, чтобы докопаться до причины.", difficulty: "medium" },
    { text: "Я умею структурировать сложную проблему, разбивая её на части.", difficulty: "medium" },
    { text: "Я замечаю, когда мои суждения могут быть предвзятыми.", difficulty: "medium" },
    { text: "Я умею выявлять системные причины проблем, а не только симптомы.", difficulty: "hard" },
    { text: "Я могу эффективно аргументировать как «за», так и «против» одной позиции.", difficulty: "hard" },
    { text: "Я умею принимать решения в условиях неполной информации, оценивая риски.", difficulty: "hard" },
    { text: "Я умею разрушать устойчивые паттерны мышления, когда они мешают найти решение.", difficulty: "hard" },
  ],
};

const SKILL_TITLES = {
  communication: "Коммуникация",
  leadership: "Лидерство",
  self_organization: "Самоорганизация",
  empathy: "Эмпатия",
  critical_thinking: "Критическое мышление",
};

async function main() {
  const skills = await prisma.skill.findMany();
  const skillMap = Object.fromEntries(skills.map((s) => [s.code, s]));

  let testCount = 0;
  let questionCount = 0;

  for (const [skillCode, questions] of Object.entries(THEMATIC_QUESTIONS)) {
    const skill = skillMap[skillCode];
    if (!skill) { console.log(`Навык ${skillCode} не найден, пропускаю`); continue; }

    // Проверяем, нет ли уже тематического теста для этого навыка
    const existing = await prisma.test.findFirst({
      where: { type: "thematic", skillId: skill.id, isActive: true },
    });
    if (existing) {
      console.log(`Тест для ${skillCode} уже существует (id: ${existing.id}), пропускаю`);
      continue;
    }

    const test = await prisma.test.create({
      data: {
        title: `Углублённый тест: ${SKILL_TITLES[skillCode]}`,
        type: "thematic",
        skillId: skill.id,
        isActive: true,
      },
    });

    for (let i = 0; i < questions.length; i++) {
      await prisma.question.create({
        data: {
          testId: test.id,
          skillId: skill.id,
          order: i + 1,
          text: questions[i].text,
          difficulty: questions[i].difficulty,
        },
      });
      questionCount++;
    }

    console.log(`✅ ${SKILL_TITLES[skillCode]}: тест id=${test.id}, ${questions.length} вопросов`);
    testCount++;
  }

  console.log(`\nГотово: ${testCount} тестов, ${questionCount} вопросов`);
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(async () => { await prisma.$disconnect(); await pool.end(); });
