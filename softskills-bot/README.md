# softskills-bot

Telegram-бот для диагностики soft skills. Пользователь проходит тест на коммуникативные навыки, получает персонализированные рекомендации по результату и напоминания о повторном тестировании.

## Стек

- TypeScript + ESM
- [grammY](https://grammy.dev/) — Telegram Bot framework
- Prisma ORM + PostgreSQL
- node-cron — планировщик напоминаний

## Запуск

```bash
# Установить зависимости
npm install

# Создать .env (см. .env.example)

# Применить миграции и заполнить БД
npm run prisma:migrate
npm run prisma:seed

# Запустить бота
npm run dev
```

## Переменные окружения

| Переменная | Описание |
|---|---|
| `BOT_TOKEN` | Токен бота от @BotFather |
| `DATABASE_URL` | Строка подключения PostgreSQL |
| `REQUIRED_CHANNEL_ID` | (опционально) @канал для проверки подписки |
| `ADMIN_TELEGRAM_IDS` | ID администраторов через запятую |
| `ADMIN_API_KEY` | Секретный ключ для REST API |
