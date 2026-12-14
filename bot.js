import express from "express";
import {Bot, webhookCallback} from "grammy";
import {createClient} from "@supabase/supabase-js";
import crypto from "node:crypto";

const required = [
  "BOT_TOKEN",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "PUBLIC_URL",
  "TELEGRAM_WEBHOOK_SECRET"
];

for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing: ${key}`);
    process.exit(1);
  }
}

const {
  BOT_TOKEN,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
  CLOUDFLARE_ACCOUNT_ID,
  CLOUDFLARE_API_TOKEN,
  PUBLIC_URL,
  TELEGRAM_WEBHOOK_SECRET
} = process.env;

const ADMIN_ID = process.env.ADMIN_ID || "";

if (TELEGRAM_WEBHOOK_SECRET.length !== 64) {
  console.error("TELEGRAM_WEBHOOK_SECRET must be 64 characters.");
  process.exit(1);
}

const MODEL = process.env.CLOUDFLARE_AI_MODEL ||
  "@cf/meta/llama-3.1-8b-instruct";

const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const bot = new Bot(BOT_TOKEN);
const app = express();
const startedAt = Date.now();

app.use(express.json({limit: "1mb"}));

const SYSTEM_PROMPT =
  "Ты Niko AI, русскоязычный ИИ-ассистент. Отвечай ясно и по делу.";

const GIGA50_PROMPT =
  "Пиши в разговорном стиле пользователя: коротко, прямо, простыми словами, на русском. Допускай естественные сокращения и неформальные формулировки. Не используй официальный тон, длинные вступления и лишнюю пунктуацию. Не выдавай себя за пользователя.";

const giga50Chats = new Set();

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function isAdmin(ctx) {
  return Boolean(ADMIN_ID) && String(ctx.from?.id) === ADMIN_ID;
}

function formatUptime(seconds) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  return [
    days ? `${days}д` : "",
    hours ? `${hours}ч` : "",
    minutes ? `${minutes}м` : "",
    `${secs}с`
  ].filter(Boolean).join(" ");
}

async function saveMessage(userId, chatId, role, content) {
  const {error} = await db.from("niko_messages").insert({
    telegram_user_id: String(userId),
    telegram_chat_id: String(chatId),
    role,
    content
  });

  if (error) throw error;
}

async function getHistory(userId, chatId) {
  const {data, error} = await db
    .from("niko_messages")
    .select("role,content")
    .eq("telegram_user_id", String(userId))
    .eq("telegram_chat_id", String(chatId))
    .order("created_at", {ascending: false})
    .limit(16);

  if (error) throw error;
  return (data || []).reverse();
}

async function askAI(messages, giga50Style = false) {
  const url =
    `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${MODEL}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messages: [
          {
            role: "system",
            content: giga50Style
              ? `${SYSTEM_PROMPT} ${GIGA50_PROMPT}`
              : SYSTEM_PROMPT
          },
          ...messages
        ],
        max_tokens: 900
      }),
      signal: controller.signal
    });

    const result = await response.json();

    if (!response.ok || result.success === false) {
      console.error("Cloudflare error:", result);
      throw new Error("Cloudflare AI error");
    }

    const answer = result.result?.response;
    if (!answer) throw new Error("Empty AI response");

    return answer.trim();
  } finally {
    clearTimeout(timeout);
  }
}

bot.command("start", ctx =>
  ctx.reply("Привет! Я Niko AI. Напиши мне сообщение.\nКоманды: /help")
);

bot.command("help", ctx =>
  ctx.reply(
    "Команды Niko AI:\n" +
    "/start запуск бота\n" +
    "/help список команд\n" +
    "/models текущая модель\n" +
    "/giga50.2 стиль общения\n" +
    "/reset очистить историю этого чата"
  )
);

bot.command("models", ctx =>
  ctx.reply(
    "🟢 QWIN 2.1\n" +
    "Сейчас отвечает: QWIN 2.1"
  )
);

bot.command("giga50.2", ctx => {
  const chatId = String(ctx.chat.id);

  if (giga50Chats.has(chatId)) {
    giga50Chats.delete(chatId);
    return ctx.reply("Стиль GIGA50.2 выключен");
  }

  giga50Chats.add(chatId);
  return ctx.reply(
    "Стиль GIGA50.2 включён. Теперь отвечаю в твоей манере."
  );
});

bot.command("ping", async ctx => {
  if (!isAdmin(ctx)) {
    return ctx.reply("Команда доступна только администратору.");
  }

  const start = Date.now();
  const message = await ctx.reply("Проверяю...");
  const elapsed = Date.now() - start;

  await ctx.api.editMessageText(
    ctx.chat.id,
    message.message_id,
    `Pong! Бот отвечает.\nTelegram API: ${elapsed} мс\nАптайм: ${formatUptime(process.uptime())}`
  );
});

bot.command("health", ctx => {
  if (!isAdmin(ctx)) {
    return ctx.reply("Команда доступна только администратору.");
  }

  return ctx.reply(
    `Сервис работает.\nАптайм: ${formatUptime(process.uptime())}\nВремя сервера: ${new Date().toISOString()}`
  );
});

bot.command("id", ctx => {
  if (!isAdmin(ctx)) {
    return ctx.reply("Команда доступна только администратору.");
  }

  return ctx.reply(
    `Твой Telegram ID: ${ctx.from.id}\nID чата: ${ctx.chat.id}`
  );
});

bot.command("status", async ctx => {
  if (!isAdmin(ctx)) {
    return ctx.reply(
      ADMIN_ID
        ? "Нет доступа. Эта команда доступна владельцу."
        : "Диагностика отключена. Добавь ADMIN_ID в Environment на Render."
    );
  }

  const statusMessage = await ctx.reply(
    "Проверяю Supabase и Cloudflare AI..."
  );

  const checks = [];
  const dbStart = Date.now();

  try {
    const {error} = await db
      .from("niko_messages")
      .select("id")
      .limit(1);

    if (error) throw error;
    checks.push(`Supabase: OK (${Date.now() - dbStart} мс)`);
  } catch (error) {
    console.error("Status Supabase error:", error);
    checks.push("Supabase: ОШИБКА");
  }

  const aiStart = Date.now();

  try {
    await askAI([
      {role: "user", content: "Ответь одним словом: OK"}
    ]);

    checks.push(`Cloudflare AI: OK (${Date.now() - aiStart} мс)`);
  } catch (error) {
    console.error("Status Cloudflare error:", error);
    checks.push("Cloudflare AI: ОШИБКА, смотри Render Logs");
  }

  const report =
    "Диагностика Niko AI\n\n" +
    checks.join("\n") +
    `\nСервер: работает` +
    `\nАптайм: ${formatUptime(process.uptime())}` +
    `\nМодель: ${MODEL}` +
    `\nВремя: ${new Date().toISOString()}`;

  await ctx.api.editMessageText(
    ctx.chat.id,
    statusMessage.message_id,
    report
  );
});

bot.command("reset", async ctx => {
  try {
    const {error} = await db
      .from("niko_messages")
      .delete()
      .eq("telegram_user_id", String(ctx.from.id))
      .eq("telegram_chat_id", String(ctx.chat.id));

    if (error) {
      console.error("Reset error:", error);
      return ctx.reply("Ошибка очистки истории. Попробуйте позже.");
    }

    await ctx.reply("История очищена.");
  } catch (err) {
    console.error("Reset error:", err);
    await ctx.reply("Ошибка очистки истории. Попробуйте позже.");
  }
});

bot.on("message:text", async ctx => {
  const originalText = ctx.message.text.trim();
  if (!originalText || originalText.startsWith("/")) return;
  const text = originalText.replace(/^(?:ник(?:о)?|niko)\b[,.:!?;\s]+/iu, "").trim();
  if (!text) return ctx.reply("Я здесь. Что нужно сделать?");

  const userId = ctx.from.id;
  const chatId = ctx.chat.id;
  const status = await ctx.reply("Думаю...");

  try {
    await saveMessage(userId, chatId, "user", text);

    const history = await getHistory(userId, chatId);
    const answer = await askAI(
      history,
      giga50Chats.has(String(chatId))
    );

    await saveMessage(userId, chatId, "assistant", answer);

    await ctx.api.deleteMessage(
      ctx.chat.id,
      status.message_id
    ).catch(() => {});

    for (const chunk of answer.match(/[\s\S]{1,4000}/g) || []) {
      await ctx.reply(chunk);
    }
  } catch (error) {
    console.error(error);

    await ctx.api.deleteMessage(
      ctx.chat.id,
      status.message_id
    ).catch(() => {});

    await ctx.reply("Ошибка ИИ. Проверь настройки сервера.");
  }
});

app.get("/", (_req, res) =>
  res.send("Niko AI is running")
);

app.get("/health", (_req, res) =>
  res.json({
    ok: true,
    uptime: Math.floor(process.uptime())
  })
);

const webhookHandler = webhookCallback(bot, "express");

app.post("/telegram/webhook", (req, res, next) => {
  const secret =
    req.get("X-Telegram-Bot-Api-Secret-Token") || "";

  if (!safeEqual(secret, TELEGRAM_WEBHOOK_SECRET)) {
    return res.sendStatus(401);
  }

  return webhookHandler(req, res, next);
});

const PORT = Number(process.env.PORT || 3000);

app.listen(PORT, async () => {
  try {
    const commands = [
      {command: "start", description: "Запуск бота"},
      {command: "help", description: "Список команд"},
      {command: "models", description: "Текущая модель"},
      {command: "giga50.2", description: "Стиль общения GIGA50.2"},
      {command: "reset", description: "Очистить историю"}
    ];

    await bot.api.setMyCommands(commands);

    if (ADMIN_ID && /^\d+$/.test(ADMIN_ID)) {
      await bot.api.setMyCommands([
        ...commands,
        {command: "ping", description: "Проверка отклика"},
        {command: "health", description: "Проверка доступности"},
        {command: "id", description: "Показать Telegram ID"},
        {command: "status", description: "Диагностика"}
      ], {
        scope: {
          type: "chat",
          chat_id: Number(ADMIN_ID)
        }
      });
    }

    const url =
      `${PUBLIC_URL.replace(/\/+$/, "")}/telegram/webhook`;

    await bot.api.setWebhook(url, {
      secret_token: TELEGRAM_WEBHOOK_SECRET,
      allowed_updates: ["message"]
    });

    console.log("Niko AI started");
  } catch (error) {
    console.error("Webhook error:", error);
    process.exit(1);
  }
});

process.once("SIGINT", () => bot.stop());
process.once("SIGTERM", () => bot.stop());
