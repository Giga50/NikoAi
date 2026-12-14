
import express from "express";
import { Bot, webhookCallback } from "grammy";
import { createClient } from "@supabase/supabase-js";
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
    throw new Error(`Missing environment variable: ${key}`);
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

const PORT = Number(process.env.PORT || 10000);
const MODEL =
  process.env.CLOUDFLARE_AI_MODEL ||
  "@cf/meta/llama-3.1-8b-instruct";

const ADMIN_ID = process.env.ADMIN_ID || "";

const SYSTEM_PROMPT =
  process.env.SYSTEM_PROMPT ||
  `Ты QWIN, искусственный интеллект Telegram-бота Niko AI.
Отвечай на русском языке, если пользователь пишет по-русски.
Общайся просто, понятно и по делу.
Помогай с программированием, Python, JavaScript,
разработкой приложений, GitHub и другими задачами.
Если просят написать программу, предоставляй полный код.
Не выдумывай результаты выполнения кода.
Не утверждай, что выполнил действия, которые не выполнял.`;

const supabase = createClient(
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY
);

const bot = new Bot(BOT_TOKEN);
const app = express();

app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

function safeEqual(a, b) {
  const first = Buffer.from(String(a));
  const second = Buffer.from(String(b));

  if (first.length !== second.length) {
    return false;
  }

  return crypto.timingSafeEqual(first, second);
}

function isAdmin(ctx) {
  return Boolean(
    ADMIN_ID &&
    ctx.from &&
    String(ctx.from.id) === String(ADMIN_ID)
  );
}

async function saveMessage(ctx, role, content) {
  const { error } = await supabase
    .from("niko_messages")
    .insert({
      telegram_user_id: String(ctx.from.id),
      telegram_chat_id: String(ctx.chat.id),
      role,
      content
    });

  if (error) {
    console.error("Supabase save error:", error);
    throw error;
  }
}

async function getHistory(ctx) {
  const { data, error } = await supabase
    .from("niko_messages")
    .select("role, content")
    .eq("telegram_user_id", String(ctx.from.id))
    .eq("telegram_chat_id", String(ctx.chat.id))
    .order("created_at", { ascending: false })
    .limit(16);

  if (error) {
    console.error("Supabase history error:", error);
    throw error;
  }

  return (data || [])
    .reverse()
    .map(message => ({
      role: message.role,
      content: message.content
    }));
}

async function askAI(ctx, userText) {
  const history = await getHistory(ctx);

  const messages = [
    {
      role: "system",
      content: SYSTEM_PROMPT
    },
    ...history,
    {
      role: "user",
      content: userText
    }
  ];

  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    60000
  );

  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${MODEL}`,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${CLOUDFLARE_API_TOKEN}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messages,
          max_tokens: 2048,
          temperature: 0.7
        }),
        signal: controller.signal
      }
    );

    const result = await response.json();

    if (!response.ok || !result.success) {
      console.error("Cloudflare error:", result);
      throw new Error("Cloudflare AI request failed");
    }

    const answer =
      result.result?.response ||
      result.result?.output ||
      result.result?.text;

    if (!answer || typeof answer !== "string") {
      throw new Error("Empty AI response");
    }

    return answer.trim();
  } finally {
    clearTimeout(timeout);
  }
}

async function sendLongMessage(ctx, text) {
  const limit = 4000;

  for (let i = 0; i < text.length; i += limit) {
    await ctx.reply(text.slice(i, i + limit));
  }
}

// Основные команды

bot.command("start", async ctx => {
  await ctx.reply(
    "Привет! Я Niko AI.\n\n" +
    "Моя модель называется QWIN.\n\n" +
    "Напиши мне сообщение или обратись по имени:\n" +
    "Нико, сделай калькулятор на Python\n\n" +
    "Команды:\n" +
    "/help\n" +
    "/models\n" +
    "/reset"
  );
});

bot.command("help", async ctx => {
  await ctx.reply(
    "Niko AI, твой ИИ-помощник.\n\n" +
    "Я умею:\n" +
    "• Отвечать на вопросы\n" +
    "• Помогать с Python\n" +
    "• Писать JavaScript\n" +
    "• Помогать с GitHub\n" +
    "• Объяснять программирование\n\n" +
    "Можешь обращаться ко мне по имени Нико."
  );
});

bot.command("models", async ctx => {
  await ctx.reply(
    "Активная модель: QWIN\n" +
    "Провайдер: Cloudflare Workers AI\n" +
    "Команда показывает используемую модель."
  );
});

bot.command("reset", async ctx => {
  const { error } = await supabase
    .from("niko_messages")
    .delete()
    .eq("telegram_user_id", String(ctx.from.id))
    .eq("telegram_chat_id", String(ctx.chat.id));

  if (error) {
    console.error("Reset error:", error);
    return ctx.reply("Не удалось очистить историю.");
  }

  await ctx.reply("История этого чата очищена.");
});

// Сервисные команды администратора

bot.command("ping", async ctx => {
  if (!isAdmin(ctx)) return;

  await ctx.reply("Pong! Niko AI работает.");
});

bot.command("id", async ctx => {
  if (!isAdmin(ctx)) return;

  await ctx.reply(
    `User ID: ${ctx.from.id}\nChat ID: ${ctx.chat.id}`
  );
});

bot.command("health", async ctx => {
  if (!isAdmin(ctx)) return;

  await ctx.reply("Niko AI: ONLINE");
});

bot.command("status", async ctx => {
  if (!isAdmin(ctx)) return;

  let database = "ERROR";
  let cloudflare = "ERROR";

  try {
    const { error } = await supabase
      .from("niko_messages")
      .select("id")
      .limit(1);

    if (!error) database = "OK";
  } catch (error) {
    console.error("Database status error:", error);
  }

  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/models/search`,
      {
        headers: {
          Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`
        },
        signal: AbortSignal.timeout(10000)
      }
    );

    if (response.ok) cloudflare = "OK";
  } catch (error) {
    console.error("Cloudflare status error:", error);
  }

  await ctx.reply(
    "NIKO AI STATUS\n\n" +
    `Bot: ONLINE\n` +
    `Supabase: ${database}\n` +
    `Cloudflare: ${cloudflare}\n` +
    `Model: QWIN\n` +
    `Engine: ${MODEL}`
  );
});

// Меню команд Telegram

async function setupCommands() {
  const userCommands = [
    { command: "start", description: "Запустить Niko AI" },
    { command: "help", description: "Помощь" },
    { command: "models", description: "Активная модель" },
    { command: "reset", description: "Очистить историю" }
  ];

  await bot.api.setMyCommands(userCommands);

  if (ADMIN_ID) {
    await bot.api.setMyCommands(
      [
        ...userCommands,
        { command: "ping", description: "Проверка бота" },
        { command: "health", description: "Состояние бота" },
        { command: "id", description: "ID пользователя" },
        { command: "status", description: "Проверка сервисов" }
      ],
      {
        scope: {
          type: "chat",
          chat_id: Number(ADMIN_ID)
        }
      }
    );
  }
}

// Обработка обычных сообщений

bot.on("message:text", async ctx => {
  const originalText = ctx.message.text.trim();

  if (!originalText || originalText.startsWith("/")) {
    return;
  }

  const text = originalText
    .replace(/^(?:ник(?:о)?|niko)\b[,.:!?;\s]*/iu, "")
    .trim();

  if (!text) {
    return ctx.reply("Я здесь. Что нужно сделать?");
  }

  try {
    await ctx.api.sendChatAction(
      ctx.chat.id,
      "typing"
    );

    await saveMessage(ctx, "user", text);

    const answer = await askAI(ctx, text);

    await saveMessage(ctx, "assistant", answer);

    await sendLongMessage(ctx, answer);
  } catch (error) {
    console.error("Message handler error:", error);

    await ctx.reply(
      "Ошибка ИИ. Проверь настройки сервера и попробуй ещё раз."
    );
  }
});

// Обработка ошибок

bot.catch(error => {
  console.error("Telegram bot error:", error);
});

// HTTP маршруты

app.get("/", (req, res) => {
  res.json({
    name: "Niko AI",
    model: "QWIN",
    status: "online"
  });
});

app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "Niko AI"
  });
});

app.post(
  "/telegram/webhook",
  (req, res, next) => {
    const secret =
      req.headers["x-telegram-bot-api-secret-token"];

    if (!safeEqual(secret || "", TELEGRAM_WEBHOOK_SECRET)) {
      return res.status(401).send("Unauthorized");
    }

    next();
  },
  webhookCallback(bot, "express")
);

// Запуск сервера

async function start() {
  await setupCommands();

  const webhookUrl =
    `${PUBLIC_URL.replace(/\/+$/, "")}/telegram/webhook`;

  await bot.api.setWebhook(webhookUrl, {
    secret_token: TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message"]
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Niko AI started on port ${PORT}`);
    console.log("Model: QWIN");
    console.log("Webhook:", webhookUrl);
  });
}

start().catch(error => {
  console.error("Startup error:", error);
  process.exit(1);
});

process.on("unhandledRejection", error => {
  console.error("Unhandled rejection:", error);
});

process.on("uncaughtException", error => {
  console.error("Uncaught exception:", error);
  process.exit(1);
});
        
