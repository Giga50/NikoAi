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

if (TELEGRAM_WEBHOOK_SECRET.length !== 64) {
  console.error("TELEGRAM_WEBHOOK_SECRET must be a 64-character string.");
  process.exit(1);
}

const MODEL = process.env.CLOUDFLARE_AI_MODEL ||
  "@cf/meta/llama-3.1-8b-instruct";

const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const bot = new Bot(BOT_TOKEN);
const app = express();

app.use(express.json({ limit: "1mb" }));

const SYSTEM_PROMPT =
  "Ты Niko AI, русскоязычный ИИ-ассистент. Отвечай ясно и по делу.";

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function saveMessage(userId, chatId, role, content) {
  const { error } = await db.from("niko_messages").insert({
    telegram_user_id: String(userId),
    telegram_chat_id: String(chatId),
    role,
    content
  });
  if (error) throw error;
}

async function getHistory(userId, chatId) {
  const { data, error } = await db
    .from("niko_messages")
    .select("role,content")
    .eq("telegram_user_id", String(userId))
    .eq("telegram_chat_id", String(chatId))
    .order("created_at", { ascending: false })
    .limit(16);

  if (error) throw error;
  return (data || []).reverse();
}

async function askAI(messages) {
  const url =
    `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${encodeURIComponent(MODEL)}`;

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
          { role: "system", content: SYSTEM_PROMPT },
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
  ctx.reply("Привет! Я Niko AI. Напиши мне сообщение.")
);

bot.command("help", ctx =>
  ctx.reply("/start запуск\n/help помощь\n/reset очистить историю")
);

bot.command("reset", async ctx => {
  try {
    const { error } = await db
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
  const text = ctx.message.text.trim();
  if (!text || text.startsWith("/")) return;

  const userId = ctx.from.id;
  const chatId = ctx.chat.id;
  const status = await ctx.reply("Думаю...");

  try {
    await saveMessage(userId, chatId, "user", text);
    const history = await getHistory(userId, chatId);
    const answer = await askAI(history);
    await saveMessage(userId, chatId, "assistant", answer);

    await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});

    for (const chunk of answer.match(/[\s\S]{1,4000}/g) || []) {
      await ctx.reply(chunk);
    }
  } catch (error) {
    console.error(error);
    await ctx.api.deleteMessage(ctx.chat.id, status.message_id).catch(() => {});
    await ctx.reply("Ошибка ИИ. Проверь настройки сервера.");
  }
});

app.get("/", (_req, res) => res.send("Niko AI is running"));
app.get("/health", (_req, res) => res.json({ ok: true }));

const webhookHandler = webhookCallback(bot, "express");

app.post("/telegram/webhook", (req, res, next) => {
  const secret = req.get("X-Telegram-Bot-Api-Secret-Token") || "";
  if (!safeEqual(secret, TELEGRAM_WEBHOOK_SECRET)) {
    return res.sendStatus(401);
  }
  return webhookHandler(req, res, next);
});

const PORT = Number(process.env.PORT || 3000);

app.listen(PORT, async () => {
  try {
    const url = `${PUBLIC_URL.replace(/\/+$/, "")}/telegram/webhook`;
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
