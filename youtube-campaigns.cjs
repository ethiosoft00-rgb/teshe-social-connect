// Teshe Social Connect: YouTube subscribe campaigns (server side)
// Needs: npm install @supabase/supabase-js   (Node 18+ for built-in fetch)
// Mount in your server:  app.use("/api/yt", require("./youtube-campaigns"));

const express = require("express");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const router = express.Router();
router.use(express.json());

const sb = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_KEY,
  { auth: { persistSession: false } }
);
const YT_KEY = process.env.YOUTUBE_API_KEY;
const FEE_RATE = Number(process.env.PLATFORM_FEE_RATE ?? 0.2); // platform keeps 20%
const HOLD_DAYS = Number(process.env.CLAIM_HOLD_DAYS ?? 3);     // re-check after 3 days
const ADMINS = (process.env.ADMIN_EMAILS || "")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

// ---------- helpers ----------
const wrap = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch((e) => {
    console.error(e);
    res.status(500).json({ error: "Server error" });
  });

// Reads the Supabase login token. If your app uses its own login/session,
// replace this function so it sets req.user = { id, email }.
const authenticate = wrap(async (req, res, next) => {
  const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token) return res.status(401).json({ error: "Not signed in" });
  const { data, error } = await sb.auth.getUser(token);
  if (error || !data?.user) return res.status(401).json({ error: "Not signed in" });
  req.user = { id: data.user.id, email: (data.user.email || "").toLowerCase() };
  next();
});

const adminOnly = (req, res, next) =>
  ADMINS.includes(req.user.email) ? next() : res.status(403).json({ error: "Admins only" });

async function yt(path, params) {
  const url = new URL("https://www.googleapis.com/youtube/v3/" + path);
  Object.entries({ ...params, key: YT_KEY }).forEach(([k, v]) => url.searchParams.set(k, v));
  const r = await fetch(url);
  const body = await r.json().catch(() => ({}));
  return { ok: r.ok, body };
}

// Accepts a channel link, an @handle, or a UC... channel id.
async function resolveChannel(input) {
  const s = String(input || "").trim();
  const params = { part: "snippet" };
  const id = s.match(/(UC[\w-]{22})/);
  if (id) params.id = id[1];
  else {
    const h = s.match(/@([\w.\-]+)/);
    if (!h) return null;
    params.forHandle = "@" + h[1];
  }
  const r = await yt("channels", params);
  const c = r.body.items?.[0];
  return c ? { id: c.id, title: c.snippet.title, description: c.snippet.description || "" } : null;
}

// Is channel A subscribed to channel B? (works only if A's subscriptions are public)
async function isSubscribed(subscriberChannelId, targetChannelId) {
  const r = await yt("subscriptions", {
    part: "id",
    channelId: subscriberChannelId,
    forChannelId: targetChannelId,
  });
  if (r.ok) return { ok: true, subscribed: (r.body.items || []).length > 0 };
  const reason = r.body?.error?.errors?.[0]?.reason;
  return { ok: false, reason: reason === "subscriptionForbidden" ? "private" : "api_error" };
}

const userAmount = (reward) => Math.round(reward * (1 - FEE_RATE) * 100) / 100;

// ---------- 1. Prove channel ownership ----------
router.post("/channel/start", authenticate, wrap(async (req, res) => {
  const ch = await resolveChannel(req.body.channel);
  if (!ch) return res.status(404).json({ error: "Channel not found. Paste your channel link or @handle." });

  const { data: taken } = await sb.from("user_channels").select("user_id")
    .eq("channel_id", ch.id).eq("verified", true).neq("user_id", req.user.id).maybeSingle();
  if (taken) return res.status(409).json({ error: "This channel is already linked to another account." });

  const { data: mine } = await sb.from("user_channels").select("*")
    .eq("user_id", req.user.id).maybeSingle();
  if (mine?.verified && mine.channel_id === ch.id) return res.json({ channel: mine, verified: true });

  const code = "teshe-" + crypto.randomInt(1000, 10000);
  const { data, error } = await sb.from("user_channels").upsert({
    user_id: req.user.id, channel_id: ch.id, channel_title: ch.title, code, verified: false,
  }).select().single();
  if (error) throw error;
  res.json({
    channel: data, verified: false,
    instructions: `Add this code to your channel description: ${code}. Then press Verify.`,
  });
}));

router.post("/channel/verify", authenticate, wrap(async (req, res) => {
  const { data: uc } = await sb.from("user_channels").select("*").eq("user_id", req.user.id).maybeSingle();
  if (!uc) return res.status(400).json({ error: "Start channel linking first." });
  if (uc.verified) return res.json({ verified: true });

  const ch = await resolveChannel(uc.channel_id);
  if (!ch || !ch.description.includes(uc.code))
    return res.status(400).json({ error: "Code not found in the channel description yet. It can take a few minutes to show." });

  const { error } = await sb.from("user_channels").update({ verified: true }).eq("user_id", req.user.id);
  if (error) return res.status(409).json({ error: "This channel is already linked to another account." });
  res.json({ verified: true });
}));

router.get("/channel", authenticate, wrap(async (req, res) => {
  const { data } = await sb.from("user_channels")
    .select("channel_id, channel_title, verified").eq("user_id", req.user.id).maybeSingle();
  res.json({ channel: data || null });
}));

// ---------- 2. Creator makes a campaign ----------
router.post("/campaigns", authenticate, wrap(async (req, res) => {
  const reward = Number(req.body.reward);
  const budget = Number(req.body.budget);
  if (!Number.isFinite(reward) || !Number.isFinite(budget) || reward <= 0 || budget < reward)
    return res.status(400).json({ error: "Enter a reward and a budget (budget must cover at least one reward)." });

  const { data: uc } = await sb.from("user_channels").select("*").eq("user_id", req.user.id).maybeSingle();
  if (!uc?.verified) return res.status(400).json({ error: "Verify your channel first." });

  const { data: camp, error } = await sb.from("campaigns").insert({
    creator_id: req.user.id, channel_id: uc.channel_id, channel_title: uc.channel_title, reward, budget,
  }).select().single();
  if (error) throw error;

  const reference = "DEP-" + crypto.randomBytes(3).toString("hex").toUpperCase();
  const { error: e2 } = await sb.from("deposits").insert({
    creator_id: req.user.id, campaign_id: camp.id, amount: budget, reference,
  });
  if (e2) throw e2;

  res.json({
    campaign: camp, deposit_reference: reference,
    instructions: `Pay ${budget} and write the reference ${reference}. The campaign goes live after we confirm your payment.`,
  });
}));

router.get("/campaigns/mine", authenticate, wrap(async (req, res) => {
  const { data } = await sb.from("campaigns").select("*")
    .eq("creator_id", req.user.id).order("created_at", { ascending: false });
  res.json({ campaigns: data || [] });
}));

// ---------- 3. Users see campaigns and claim ----------
router.get("/campaigns", authenticate, wrap(async (req, res) => {
  const { data: camps } = await sb.from("campaigns")
    .select("id, channel_id, channel_title, reward, remaining")
    .eq("status", "active").neq("creator_id", req.user.id)
    .order("created_at", { ascending: false });
  const { data: mine } = await sb.from("claims").select("campaign_id, status").eq("user_id", req.user.id);
  const claimed = new Map((mine || []).map((c) => [c.campaign_id, c.status]));
  res.json({
    campaigns: (camps || []).map((c) => ({
      id: c.id, channel_id: c.channel_id, channel_title: c.channel_title,
      you_earn: userAmount(Number(c.reward)), claim_status: claimed.get(c.id) || null,
    })),
  });
}));

router.post("/campaigns/:id/claim", authenticate, wrap(async (req, res) => {
  const { data: uc } = await sb.from("user_channels").select("*").eq("user_id", req.user.id).maybeSingle();
  if (!uc?.verified) return res.status(400).json({ error: "Verify your YouTube channel first." });

  const { data: camp } = await sb.from("campaigns").select("*").eq("id", req.params.id).maybeSingle();
  if (!camp || camp.status !== "active") return res.status(404).json({ error: "Campaign is not active." });
  if (camp.creator_id === req.user.id || camp.channel_id === uc.channel_id)
    return res.status(400).json({ error: "You cannot claim your own campaign." });

  const sub = await isSubscribed(uc.channel_id, camp.channel_id);
  if (!sub.ok) {
    return res.status(400).json({
      error: sub.reason === "private"
        ? "Your subscriptions are private. In YouTube go to Settings > Privacy, turn off 'Keep all my subscriptions private', then try again."
        : "Could not check YouTube right now. Try again later.",
    });
  }
  if (!sub.subscribed) return res.status(400).json({ error: "Subscribe to the channel first, then press Verify." });

  const { error } = await sb.rpc("reserve_claim", {
    p_campaign: camp.id, p_user: req.user.id, p_channel: uc.channel_id,
    p_hold_days: HOLD_DAYS, p_fee_rate: FEE_RATE,
  });
  if (error) {
    const m = error.message || "";
    if (m.includes("already_claimed")) return res.status(409).json({ error: "You already claimed this campaign." });
    if (m.includes("campaign_empty")) return res.status(409).json({ error: "This campaign has no budget left." });
    throw error;
  }
  res.json({ ok: true, message: `Reward added as pending. It becomes available after ${HOLD_DAYS} days if you stay subscribed.` });
}));

// ---------- 4. Wallet ----------
router.get("/wallet", authenticate, wrap(async (req, res) => {
  const { data: w } = await sb.from("wallets").select("balance, pending").eq("user_id", req.user.id).maybeSingle();
  const { data: tx } = await sb.from("wallet_tx").select("amount, type, created_at")
    .eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(20);
  res.json({ balance: w?.balance ?? 0, pending: w?.pending ?? 0, history: tx || [] });
}));

// ---------- 5. Admin: confirm a payment ----------
router.get("/admin/deposits", authenticate, adminOnly, wrap(async (req, res) => {
  const { data } = await sb.from("deposits").select("*").eq("status", "pending").order("created_at");
  res.json({ deposits: data || [] });
}));

router.post("/admin/deposits/:id/approve", authenticate, adminOnly, wrap(async (req, res) => {
  const { error } = await sb.rpc("activate_deposit", { p_deposit: req.params.id });
  if (error) return res.status(400).json({ error: error.message });
  res.json({ ok: true });
}));

// ---------- 6. Scheduled job: re-check subscriptions after the hold ----------
// Call daily with header  x-cron-secret: <CRON_SECRET>  (or Vercel Cron's Authorization: Bearer <CRON_SECRET>)
router.all("/jobs/release", wrap(async (req, res) => {
  const given = req.headers["x-cron-secret"] || (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!process.env.CRON_SECRET || given !== process.env.CRON_SECRET)
    return res.status(401).json({ error: "Unauthorized" });

  const { data: due } = await sb.from("claims").select("id, campaign_id, user_channel_id")
    .eq("status", "pending_hold").lte("release_at", new Date().toISOString()).limit(200);

  let approved = 0, rejected = 0, skipped = 0;
  for (const c of due || []) {
    const { data: camp } = await sb.from("campaigns").select("channel_id").eq("id", c.campaign_id).maybeSingle();
    if (!camp) { skipped++; continue; }
    const sub = await isSubscribed(c.user_channel_id, camp.channel_id);
    // Private subscriptions or API errors: try again on the next run.
    if (!sub.ok) { skipped++; continue; }
    await sb.rpc("release_claim", { p_claim: c.id, p_ok: sub.subscribed });
    sub.subscribed ? approved++ : rejected++;
  }
  res.json({ checked: (due || []).length, approved, rejected, skipped });
}));

module.exports = router;

