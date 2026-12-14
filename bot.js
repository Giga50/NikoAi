import express from "express";
import { Bot } from "grammy";
import { createClient } from "@supabase/supabase-js";

const required = [
  "BOT_TOKEN",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_API_TOKEN",
  "PUBLIC_URL"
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
  PUBLIC_URL
} = process.env;

const PORT = Number(process.env.PORT || 10000);
const MODEL =
  process.env.CLOUDFLARE_AI_MODEL ||
  "@cf/meta/llama-3.1-8b-instruct";
const ADMIN_ID = process.env.ADMIN_ID || "";
const SYSTEM_PROMPT =
  "You are Niko, a helpful AI assistant. You are designed to be a Telegram bot that interacts with users, stores and retrieves data from a Supabase database, and utilizes Cloudflare AI models for advanced text generation and analysis. You need to process user messages, manage conversations, and potentially perform actions based on user requests. Always be polite and helpful.";

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const app = express();
app.use(express.json());
const bot = new Bot(BOT_TOKEN);

bot.command("start", async (ctx) => {
  const userId = ctx.message.from.id;
  const { data, error } = await supabase.from("users").select("*").eq("id", userId);

  if (error) {
    console.error("Supabase select error:", error);
    return ctx.reply("An error occurred while fetching user data.");
  }

  if (data.length === 0) {
    const { error: insertError } = await supabase.from("users").insert([{ id: userId }]);
    if (insertError) {
      console.error("Supabase insert error:", insertError);
      return ctx.reply("An error occurred while creating user data.");
    }
    ctx.reply(
      "Welcome to NikoAi! I am your AI assistant. How can I help you today? You can ask me anything, and I'll do my best to assist you. I can also store and retrieve information for you."
    );
  } else {
    ctx.reply("Welcome back! How can I assist you today?");
  }
});

async function askAI(messageText) {
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/${MODEL}`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${CLOUDFLARE_API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        prompt: `${SYSTEM_PROMPT}\nUser: ${messageText}\nNiko:`,
        stream: false,
      }),
    }
  );

  if (!response.ok) {
    throw new Error(`Cloudflare AI API error: ${response.statusText}`);
  }

  const result = await response.json();
  const raw = result.result?.response || result.result?.output || result.result?.text;
  const answer = typeof raw === "string" ? raw.trim() : "";

  if (typeof raw !== "string" || answer === "") {
    console.error("Cloudflare AI returned empty response. Model:", MODEL, "Keys:", Object.keys(result.result || {}));
    throw new Error("Cloudflare AI returned an empty response");
  }

  return answer;
}

async function sendLongMessage(ctx, text) {
  if (typeof text !== "string" || text.trim() === "") return;

  const maxLength = 4096;
  let remaining = text;
  while (remaining.length > 0) {
    const chunk = remaining.slice(0, maxLength);
    await ctx.reply(chunk);
    remaining = remaining.slice(maxLength);
  }
}

bot.on("message", async (ctx) => {
  const userId = ctx.message.from.id;
  const messageText = ctx.message.text;
  const user = ctx.message.from;
  console.log(`Received message from ${user.username} (${userId}): ${messageText}`);

  // Store message in Supabase
  const { error: supabaseError } = await supabase.from("messages").insert([
    {
      user_id: userId,
      username: user.username,
      message: messageText,
    }
  ]);

  if (supabaseError) {
    console.error("Supabase insert error:", supabaseError);
  }

  // Interact with Cloudflare AI
  try {
    const answer = await askAI(messageText);
    await sendLongMessage(ctx, answer);
  } catch (error) {
    console.error("Error interacting with Cloudflare AI:", error);
    ctx.reply("An error occurred while processing your request.");
  }
});

app.post(`/webhooks/${BOT_TOKEN}`, (req, res) => {
  bot.handleUpdate(req.body);
  res.sendStatus(200);
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

export default app;
