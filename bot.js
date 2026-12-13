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
console.error("TELEGRAM_WEBHOOK_SECRET must be a 64-character string.");
process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
const bot = new Bot(BOT_TOKEN);

// History tracking
const userHistory = new Map();

// Cloudflare AI endpoint
const CLOUDFLARE_AI_API = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/mistralai/mistral-7b-instruct-v0.1`;

// Helper function to get user history or initialize it
async function getUserHistory(userId) {
if (userHistory.has(userId)) {
return userHistory.get(userId);
}

// Fetch history from Supabase if available
const {data, error} = await supabase
.from('chat_history')
.select('history')
.eq('user_id', userId)
.single();

if (error && error.code !== 'PGRST116') { // PGRST116 means no rows found
console.error('Error fetching history from Supabase:', error);
return [];
}

const history = data ? JSON.parse(data.history) : [];
userHistory.set(userId, history);
return history;
}

// Helper function to save user history to Supabase
async function saveUserHistory(userId, history) {
userHistory.set(userId, history);
const historyString = JSON.stringify(history);
const {error} = await supabase
.from('chat_history')
.upsert({
user_id: userId,
history: historyString
}, {
onConflict: 'user_id'
});

if (error) {
console.error('Error saving history to Supabase:', error);
}
}

// /start command handler
bot.command("start", async (ctx) => {
const userId = ctx.from.id;
const history = await getUserHistory(userId);

if (history.length === 0) {
await ctx.reply("Welcome! Send me a message, and I'll do my best to respond.");
} else {
await ctx.reply("Welcome back! What can I help you with today?");
}
});

// /help command handler for regular users
bot.command("help", async (ctx) => {
await ctx.reply("/start — Start the bot\n/models — Show current active model\n/reset — Reset chat history\n/help — Show this help message");
});

// /models command handler
bot.command("models", async (ctx) => {
await ctx.reply(`Current active model: mistral-7b-instruct-v0.1\n\nThis command is informational only and does not allow switching models.`);
});

// /reset command handler
bot.command("reset", async (ctx) => {
const userId = ctx.from.id;
userHistory.delete(userId);
await saveUserHistory(userId, []);
await ctx.reply("Chat history has been reset.");
});

// /ping command handler (admin only)
bot.command("ping", async (ctx) => {
const userId = ctx.from.id.toString();
if (userId !== ADMIN_ID) return;
await ctx.reply("Pong!");
});

// /health command handler (admin only)
bot.command("health", async (ctx) => {
const userId = ctx.from.id.toString();
if (userId !== ADMIN_ID) return;
await ctx.reply("Health OK");
});

// /id command handler (admin only)
bot.command("id", async (ctx) => {
const userId = ctx.from.id.toString();
if (userId !== ADMIN_ID) return;
await ctx.reply(`Your Telegram ID: ${userId}`);
});

// /status command handler (admin only)
bot.command("status", async (ctx) => {
const userId = ctx.from.id.toString();
if (userId !== ADMIN_ID) return;
const history = await getUserHistory(userId);
const historyLength = history.length;
await ctx.reply(`Bot is running. User ID: ${userId}. Number of messages in history: ${historyLength}`);
});

// Message handler for regular chat
bot.on("message", async (ctx) => {
const userId = ctx.from.id;
const messageText = ctx.message.text;

// Ignore commands that are not handled
if (messageText.startsWith('/')) {
return;
}

const history = await getUserHistory(userId);

// Add user message to history
history.push({role: "user", content: messageText});

// Limit history to prevent excessive API calls and costs
const MAX_HISTORY_LENGTH = 10; // Adjust as needed
if (history.length > MAX_HISTORY_LENGTH) {
history.splice(0, history.length - MAX_HISTORY_LENGTH);
}

try {
// Send request to Cloudflare AI
const response = await fetch(CLOUDFLARE_AI_API, {
method: "POST",
headers: {
"Content-Type": "application/json",
"Authorization": `Bearer ${CLOUDFLARE_API_TOKEN}`
},
body: JSON.stringify({
// Use previous messages for context. Limit to last N messages.
messages: history.slice(-MAX_HISTORY_LENGTH)
})
});

if (!response.ok) {
throw new Error(`Cloudflare AI API error: ${response.statusText}`);
}

const data = await response.json();

// Extract the bot's reply
const botReply = data.result.content;

// Add bot reply to history
history.push({role: "assistant", content: botReply});

// Save updated history
await saveUserHistory(userId, history);

// Send reply to user
await ctx.reply(botReply);
} catch (error) {
console.error("Error processing message:", error);
await ctx.reply("Sorry, I encountered an error. Please try again later.");
}
});

// Set up webhook
const app = express();

// Middleware to verify Telegram webhook
// See https://core.telegram.org/bots/api#webhookinfo for more info

app.use(
`/telegram/webhook/${BOT_TOKEN}`,
express.json(),
webhookCallback(
bot,
"express",
{
secretToken: TELEGRAM_WEBHOOK_SECRET
}
)
);

// Set command menus on startup
async function setCommandMenus() {
// Regular users: only 4 commands
await bot.api.setMyCommands([
{command: "start", description: "Start the bot"},
{command: "help", description: "Show help message"},
{command: "models", description: "Show current active model"},
{command: "reset", description: "Reset chat history"}
]);

// Owner (8533114483): all 8 commands
await bot.api.setMyCommands(
[
{command: "start", description: "Start the bot"},
{command: "help", description: "Show help message"},
{command: "models", description: "Show current active model"},
{command: "reset", description: "Reset chat history"},
{command: "ping", description: "Ping test"},
{command: "health", description: "Health check"},
{command: "id", description: "Show Telegram ID"},
{command: "status", description: "Show bot status"}
],
{
for: {type: "individual_chat"}
}
);
}

setCommandMenus();

// Start the server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
console.log(`Server is running on port ${PORT}`);
console.log(`Telegram webhook is set up at ${PUBLIC_URL}/telegram/webhook/${BOT_TOKEN}`);
});
