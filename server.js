// TESHE SOCIAL CONNECT - BACKEND (server.js)
// package.json needs "type": "module"
// npm install express cors dotenv @supabase/supabase-js
// Files: public/index.html and followRoutes.cjs
// .env: PORT, SUPABASE_URL, SUPABASE_SERVICE_KEY, SUPABASE_ANON_KEY, APP_URL

import "dotenv/config";
import express from "express";
import cors from "cors";
import path from "path";
import { fileURLToPath } from "url";
import { createClient } from "@supabase/supabase-js";
import mountFollowRoutes from "./followRoutes.cjs";
import ytCampaignRoutes from "./youtube-campaigns.cjs";

const PORT = Number(process.env.PORT || 5000);
const APP_URL = process.env.APP_URL || `http://localhost:${PORT}`;
const { SUPABASE_URL, SUPABASE_SERVICE_KEY, SUPABASE_ANON_KEY } = process.env;

const MIN_DEPOSIT = 50;
const MIN_WITHDRAWAL = 100;
const PAYMENT_METHODS = ["CBE", "BOA"];
const ACCOUNT_TYPES = ["viewer", "creator"];
const ROLES = ["viewer", "creator", "admin"];
const CLICK_WINDOW_MS = 60_000;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY || !SUPABASE_ANON_KEY) {
    console.error("Missing SUPABASE_URL, SUPABASE_SERVICE_KEY or SUPABASE_ANON_KEY in .env");
    process.exit(1);
}

const clientOptions = { auth: { autoRefreshToken: false, persistSession: false } };
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, clientOptions);   // database only
const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, clientOptions);    // sign-in only

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");

// ---------- helpers ----------
const ok = (res, data = {}, status = 200) => res.status(status).json({ success: true, ...data });
const fail = (res, message, status = 400) => res.status(status).json({ success: false, message });
const clean = (v, max = 300) => (v === undefined || v === null ? "" : String(v).trim().slice(0, max));
const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const validAmount = n => Number.isFinite(n) && n > 0;
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);

function safeHttpUrl(value) {
    try {
        const u = new URL(String(value));
        return ["http:", "https:"].includes(u.protocol) ? u.toString() : null;
    } catch { return null; }
}

function dbFail(res, error) {
    if (error?.code === "P0001") return fail(res, error.message, 400);
    if (error?.code === "23505") return fail(res, "This record already exists.", 409);
    if (error?.code === "23503") return fail(res, "A related record was not found.", 400);
    console.error("Database error:", error);
    const detail = process.env.NODE_ENV === "production" ? "" : ` (${error?.message || "unknown"})`;
    return fail(res, "Database operation failed." + detail, 500);
}

async function ensureProfile(user, fullName) {
    await supabase.from("profiles").upsert(
        { id: user.id, full_name: fullName || user.user_metadata?.full_name || user.email, role: "viewer" },
        { onConflict: "id", ignoreDuplicates: true }
    );
    await supabase.from("wallets").upsert({ user_id: user.id, balance: 0 }, { onConflict: "user_id", ignoreDuplicates: true });
    const { data } = await supabase.from("profiles").select("id, full_name, role").eq("id", user.id).maybeSingle();
    return data || { id: user.id, full_name: user.email, role: "viewer" };
}

async function notify(userId, title, message) {
    const { error } = await supabase.from("notifications").insert({ user_id: userId, title, message });
    if (error) console.error("Notification error:", error.message);
}

// adds user_name to rows that have user_id (for admin screens)
async function withNames(rows) {
    const ids = [...new Set((rows || []).map(r => r.user_id).filter(Boolean))];
    if (!ids.length) return rows || [];
    const { data } = await supabase.from("profiles").select("id, full_name").in("id", ids);
    const map = Object.fromEntries((data || []).map(p => [p.id, p.full_name]));
    return rows.map(r => ({ ...r, user_name: map[r.user_id] || null }));
}

// ---------- middleware ----------
app.use(cors({ origin: APP_URL }));
app.use(express.json({ limit: "1mb" }));
app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "SAMEORIGIN");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    next();
});
app.use(express.static(PUBLIC_DIR));

function limit(max, windowMs) {
    const hits = new Map();
    setInterval(() => {
        const now = Date.now();
        for (const [k, v] of hits) if (now - v.t > windowMs) hits.delete(k);
    }, windowMs).unref();
    return (req, res, next) => {
        const key = req.ip || "unknown";
        const now = Date.now();
        const rec = hits.get(key);
        if (!rec || now - rec.t > windowMs) hits.set(key, { t: now, n: 1 });
        else if (++rec.n > max) return fail(res, "Too many requests. Please try again shortly.", 429);
        next();
    };
}
app.use("/api", limit(240, 60_000));
app.use("/api/yt", ytCampaignRoutes);
const authLimit = limit(15, 15 * 60_000);

async function requireAuth(req, res, next) {
    try {
        const header = req.headers.authorization || "";
        if (!header.startsWith("Bearer ")) return fail(res, "Please log in to continue.", 401);
        const { data, error } = await supabase.auth.getUser(header.slice(7).trim());
        if (error || !data?.user) return fail(res, "Your session has expired. Please log in again.", 401);

        req.user = data.user;
        const { data: profile } = await supabase.from("profiles")
            .select("id, full_name, role").eq("id", data.user.id).maybeSingle();
        req.profile = profile || await ensureProfile(data.user);
        req.role = req.profile.role || "viewer";
        next();
    } catch (e) {
        console.error("Auth error:", e.message);
        return fail(res, "Authentication failed.", 401);
    }
}
const requireAdmin = (req, res, next) =>
    req.role === "admin" ? next() : fail(res, "Admin access required.", 403);

// ---------- health ----------
app.get("/api/health", async (req, res) => {
    const { error } = await supabase.from("profiles").select("id").limit(1);
    if (error) return res.status(503).json({ success: false, message: "Database connection failed." });
    return ok(res, { server: "Teshe Social Connect", database: "connected" });
});

// ---------- auth ----------
app.post("/api/auth/register", authLimit, async (req, res) => {
    try {
        const fullName = clean(req.body.full_name, 100);
        const email = clean(req.body.email, 200).toLowerCase();
        const password = String(req.body.password || "");
        const accountType = clean(req.body.account_type, 20).toLowerCase() || "viewer";

        if (!fullName) return fail(res, "Please enter your full name.");
        if (!validEmail(email)) return fail(res, "Enter a valid email address.");
        if (password.length < 8) return fail(res, "Password must contain at least 8 characters.");
        if (!ACCOUNT_TYPES.includes(accountType)) return fail(res, "Choose viewer or creator.");

        let application = null;
        if (accountType === "creator") {
            const platform = clean(req.body.platform, 40);
            const profileUrl = safeHttpUrl(clean(req.body.profile_url, 300));
            if (!platform) return fail(res, "Creators must choose a platform.");
            if (!profileUrl) return fail(res, "Creators must give a valid profile link.");
            application = {
                platform,
                profile_url: profileUrl,
                audience_size: Math.max(0, Math.min(Number(req.body.audience_size) || 0, 2_000_000_000)),
                message: clean(req.body.message, 800)
            };
        }

        const { data, error } = await authClient.auth.signUp({
            email, password,
            options: { data: { full_name: fullName }, emailRedirectTo: APP_URL }
        });
        if (error) return fail(res, error.message, 400);
        if (!data.user) return fail(res, "Registration failed. Please try again.", 400);
        if (data.user.identities?.length === 0) return fail(res, "This email is already registered.", 409);

        const profile = await ensureProfile(data.user, fullName);   // role is always "viewer" here

        let creatorPending = false;
        if (application) {
            const { error: appErr } = await supabase.from("creator_applications")
                .insert({ user_id: data.user.id, ...application, status: "pending" });
            if (appErr) console.error("Creator application error:", appErr.message);
            else creatorPending = true;
        }

        return ok(res, {
            user: { id: data.user.id, email: data.user.email },
            profile,
            creator_pending: creatorPending,
            message: creatorPending
                ? "Account created. You are a viewer until an admin approves your creator application."
                : "Account created.",
            session: data.session ? { access_token: data.session.access_token } : null
        }, 201);
    } catch (e) {
        console.error("Register error:", e);
        return fail(res, "Registration failed. Please try again.", 500);
    }
});

app.post("/api/auth/login", authLimit, async (req, res) => {
    try {
        const email = clean(req.body.email, 200).toLowerCase();
        const password = String(req.body.password || "");
        if (!validEmail(email) || !password) return fail(res, "Enter your email and password.");

        const { data, error } = await authClient.auth.signInWithPassword({ email, password });
        if (error || !data?.session) {
            if (/not confirmed/i.test(error?.message || "")) return fail(res, "Please confirm your email first, then sign in.", 403);
            return fail(res, "Incorrect email or password.", 401);
        }
        const profile = await ensureProfile(data.user);
        return ok(res, {
            session: { access_token: data.session.access_token },
            user: { id: data.user.id, email: data.user.email, user_metadata: data.user.user_metadata },
            profile
        });
    } catch (e) {
        console.error("Login error:", e);
        return fail(res, "Login failed. Please try again.", 500);
    }
});

app.post("/api/auth/forgot-password", authLimit, async (req, res) => {
    try {
        const email = clean(req.body.email, 200).toLowerCase();
        if (validEmail(email)) await authClient.auth.resetPasswordForEmail(email, { redirectTo: APP_URL });
    } catch (e) { console.error("Forgot password error:", e.message); }
    return ok(res, { message: "If the email is registered, a reset link will be sent." });
});

// the page sends the recovery token from the email link plus the new password
app.post("/api/auth/reset-password", authLimit, async (req, res) => {
    try {
        const token = clean(req.body.access_token, 4000);
        const password = String(req.body.password || "");
        if (password.length < 8) return fail(res, "Password must contain at least 8 characters.");
        const { data, error } = await supabase.auth.getUser(token);
        if (error || !data?.user) return fail(res, "This reset link is invalid or has expired.", 400);
        const { error: upErr } = await supabase.auth.admin.updateUserById(data.user.id, { password });
        if (upErr) return fail(res, upErr.message, 400);
        return ok(res, { message: "Password updated. You can sign in now." });
    } catch (e) {
        console.error("Reset password error:", e.message);
        return fail(res, "Could not reset the password.", 500);
    }
});

app.get("/api/auth/me", requireAuth, (req, res) =>
    ok(res, {
        user: { id: req.user.id, email: req.user.email, user_metadata: req.user.user_metadata },
        profile: req.profile
    })
);

app.post("/api/auth/logout", requireAuth, async (req, res) => {
    try { await supabase.auth.admin.signOut(req.headers.authorization.slice(7).trim()); } catch { /* ignore */ }
    return ok(res);
});

// ---------- dashboard, wallet, notifications ----------
async function getBalance(userId) {
    const { data, error } = await supabase.from("wallets").select("balance").eq("user_id", userId).maybeSingle();
    if (error) throw error;
    return Number(data?.balance || 0);
}

app.get("/api/wallet", requireAuth, async (req, res) => {
    try { return ok(res, { wallet: { balance: await getBalance(req.user.id) } }); }
    catch (e) { return dbFail(res, e); }
});

app.get("/api/dashboard", requireAuth, async (req, res) => {
    try {
        const [balance, campaigns, notes] = await Promise.all([
            getBalance(req.user.id),
            supabase.from("campaigns").select("id").eq("status", "active"),
            supabase.from("notifications").select("*").eq("user_id", req.user.id)
                .order("created_at", { ascending: false }).limit(5)
        ]);
        if (campaigns.error) throw campaigns.error;
        if (notes.error) throw notes.error;
        return ok(res, { wallet: { balance }, campaigns: campaigns.data || [], notifications: notes.data || [] });
    } catch (e) { return dbFail(res, e); }
});

app.get("/api/notifications", requireAuth, async (req, res) => {
    const { data, error } = await supabase.from("notifications").select("*")
        .eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(50);
    if (error) return dbFail(res, error);
    return ok(res, { notifications: data || [] });
});

// ---------- deposits and withdrawals ----------
app.post("/api/deposits", requireAuth, async (req, res) => {
    if (!["creator", "admin"].includes(req.role)) return fail(res, "Only creators can make deposits.", 403);
    const amount = round2(req.body.amount);
    const method = clean(req.body.payment_method, 20).toUpperCase();
    const reference = clean(req.body.transaction_id, 120);

    if (!validAmount(amount) || amount < MIN_DEPOSIT) return fail(res, `Minimum deposit is ${MIN_DEPOSIT} ETB.`);
    if (!PAYMENT_METHODS.includes(method)) return fail(res, "Choose a bank.");
    if (reference.length < 4) return fail(res, "Enter the transaction reference from your bank receipt.");

    const { data, error } = await supabase.from("deposits")
        .insert({ user_id: req.user.id, amount, payment_method: method, transaction_id: reference, status: "pending" })
        .select("*").single();
    if (error) {
        return error.code === "23505" ? fail(res, "This transaction reference was already submitted.", 409) : dbFail(res, error);
    }
    return ok(res, { deposit: data }, 201);
});

app.post("/api/withdrawals", requireAuth, async (req, res) => {
    const amount = round2(req.body.amount);
    const method = clean(req.body.payment_method, 20).toUpperCase();
    const holder = clean(req.body.account_holder, 120);
    const account = clean(req.body.account_number, 60);

    if (!validAmount(amount) || amount < MIN_WITHDRAWAL) return fail(res, `Minimum withdrawal is ${MIN_WITHDRAWAL} ETB.`);
    if (!PAYMENT_METHODS.includes(method)) return fail(res, "Choose a payment method.");
    if (!holder || !/^[0-9A-Za-z\-]{5,40}$/.test(account)) return fail(res, "Enter the account holder name and a valid account number.");

    const { data, error } = await supabase.rpc("request_withdrawal_atomic", {
        p_user: req.user.id, p_amount: amount, p_method: method, p_holder: holder, p_account: account
    });
    if (error) return dbFail(res, error);
    return ok(res, { withdrawal: data }, 201);
});

app.get("/api/my/deposits", requireAuth, async (req, res) => {
    const { data, error } = await supabase.from("deposits").select("*")
        .eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return dbFail(res, error);
    return ok(res, { deposits: data || [] });
});

app.get("/api/my/withdrawals", requireAuth, async (req, res) => {
    const { data, error } = await supabase.from("withdrawals").select("*")
        .eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return dbFail(res, error);
    return ok(res, { withdrawals: data || [] });
});

// ---------- campaigns ----------
app.get("/api/campaigns", requireAuth, async (req, res) => {
    let query = supabase.from("campaigns").select("*").order("created_at", { ascending: false });
    if (req.role !== "admin") query = query.eq("status", "active");
    const { data, error } = await query;
    if (error) return dbFail(res, error);
    return ok(res, { campaigns: data || [] });
});

app.post("/api/admin/campaigns", requireAuth, requireAdmin, async (req, res) => {
    const title = clean(req.body.title, 150);
    const description = clean(req.body.description, 1500);
    const reward = round2(req.body.reward);
    if (!title || !description) return fail(res, "Enter a title and description.");
    if (!Number.isFinite(reward) || reward < 0) return fail(res, "Enter a valid reward.");

    const { data, error } = await supabase.from("campaigns")
        .insert({ title, description, reward, status: "active", created_by: req.user.id })
        .select("*").single();
    if (error) return dbFail(res, error);
    return ok(res, { campaign: data }, 201);
});

app.patch("/api/admin/campaigns/:id", requireAuth, requireAdmin, async (req, res) => {
    const status = clean(req.body.status, 20);
    if (!["active", "closed"].includes(status)) return fail(res, "Status must be active or closed.");
    const { data, error } = await supabase.from("campaigns").update({ status })
        .eq("id", clean(req.params.id, 60)).select("*").maybeSingle();
    if (error) return dbFail(res, error);
    if (!data) return fail(res, "Campaign not found.", 404);
    return ok(res, { campaign: data });
});

app.post("/api/campaign-requests", requireAuth, async (req, res) => {
    if (!["creator", "admin"].includes(req.role)) return fail(res, "Only approved creators can request campaigns.", 403);
    const campaignId = clean(req.body.campaign_id, 60);
    const message = clean(req.body.message, 500);
    if (!campaignId) return fail(res, "Choose a campaign.");

    const { data: campaign } = await supabase.from("campaigns")
        .select("id").eq("id", campaignId).eq("status", "active").maybeSingle();
    if (!campaign) return fail(res, "This campaign is not available.", 404);

    const { data, error } = await supabase.from("campaign_requests")
        .insert({ campaign_id: campaignId, user_id: req.user.id, message, status: "pending" })
        .select("*").single();
    if (error) return error.code === "23505" ? fail(res, "You already requested this campaign.", 409) : dbFail(res, error);
    return ok(res, { request: data }, 201);
});

app.get("/api/my/campaign-requests", requireAuth, async (req, res) => {
    const { data, error } = await supabase.from("campaign_requests").select("*")
        .eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return dbFail(res, error);
    return ok(res, { requests: data || [] });
});

// ---------- social links and analytics ----------
// Links may have NO campaign yet (campaign_id = null). Admins can attach one later.
// Needs in Supabase:  alter table social_links alter column campaign_id drop not null;
app.get("/api/social-links", requireAuth, async (req, res) => {
    let query = supabase.from("social_links").select("*").order("created_at", { ascending: false });
    if (req.role !== "admin") {
        const { data: active } = await supabase.from("campaigns").select("id").eq("status", "active");
        const ids = (active || []).map(c => c.id);
        query = ids.length
            ? query.or(`campaign_id.is.null,campaign_id.in.(${ids.join(",")})`)
            : query.is("campaign_id", null);
    }
    const { data, error } = await query;
    if (error) return dbFail(res, error);
    return ok(res, { links: data || [] });
});

app.post("/api/admin/social-links", requireAuth, requireAdmin, async (req, res) => {
    const title = clean(req.body.title, 150);
    const platform = clean(req.body.platform, 40);
    const campaignId = clean(req.body.campaign_id, 60);
    const url = safeHttpUrl(clean(req.body.url, 500));
    if (!title || !platform) return fail(res, "Enter a title and platform.");
    if (!url) return fail(res, "Enter a valid http or https link.");

    const { data, error } = await supabase.from("social_links")
        .insert({ title, platform, campaign_id: campaignId || null, url, created_by: req.user.id })
        .select("*").single();
    if (error) return dbFail(res, error);
    return ok(res, { link: data }, 201);
});

// attach a link to a campaign later (or detach with an empty campaign_id)
app.patch("/api/admin/social-links/:id", requireAuth, requireAdmin, async (req, res) => {
    const campaignId = clean(req.body.campaign_id, 60) || null;
    const { data, error } = await supabase.from("social_links").update({ campaign_id: campaignId })
        .eq("id", clean(req.params.id, 60)).select("*").maybeSingle();
    if (error) return dbFail(res, error);
    if (!data) return fail(res, "Link not found.", 404);
    return ok(res, { link: data });
});

app.post("/api/social-links/:id/actions", requireAuth, async (req, res) => {
    const linkId = clean(req.params.id, 60);
    const actionType = clean(req.body.action_type, 20) || "click";
    if (!["click", "open"].includes(actionType)) return fail(res, "Unknown action.");

    const { data: link } = await supabase.from("social_links").select("id").eq("id", linkId).maybeSingle();
    if (!link) return fail(res, "Link not found.", 404);

    // one counted action per user, link and type per minute
    const since = new Date(Date.now() - CLICK_WINDOW_MS).toISOString();
    const { data: recent } = await supabase.from("social_link_actions").select("id")
        .eq("social_link_id", linkId).eq("user_id", req.user.id).eq("action_type", actionType)
        .gte("created_at", since).limit(1);
    if (recent?.length) return ok(res, { counted: false });

    const { error } = await supabase.from("social_link_actions")
        .insert({ social_link_id: linkId, user_id: req.user.id, action_type: actionType });
    if (error) return dbFail(res, error);
    return ok(res, { counted: true }, 201);
});

app.get("/api/analytics", requireAuth, async (req, res) => {
    let actionsQuery = supabase.from("social_link_actions").select("*")
        .order("created_at", { ascending: false }).limit(req.role === "admin" ? 2000 : 500);
    if (req.role !== "admin") actionsQuery = actionsQuery.eq("user_id", req.user.id);

    const [actions, links] = await Promise.all([
        actionsQuery,
        supabase.from("social_links").select("id, title, platform, campaign_id")
    ]);
    if (actions.error) return dbFail(res, actions.error);
    if (links.error) return dbFail(res, links.error);
    const list = req.role === "admin" ? await withNames(actions.data || []) : (actions.data || []);
    return ok(res, { actions: list, links: links.data || [] });
});

// ---------- YouTube public statistics (views, likes, subscribers) ----------
// Needs YOUTUBE_API_KEY in .env (Google Cloud > enable "YouTube Data API v3" > API key).
const YT_KEY = process.env.YOUTUBE_API_KEY || "";
const ytCache = new Map();

function parseYouTube(raw) {
    try {
        const u = new URL(raw);
        const host = u.hostname.replace(/^(www|m)\./, "");
        if (host === "youtu.be") return { videoId: u.pathname.slice(1) };
        if (host !== "youtube.com") return null;
        const v = u.searchParams.get("v");
        if (v) return { videoId: v };
        const s = u.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{6,})/);
        if (s) return { videoId: s[1] };
        const c = u.pathname.match(/^\/channel\/(UC[\w-]+)/);
        if (c) return { channelId: c[1] };
        const h = u.pathname.match(/^\/(@[\w.\-]+)/);
        if (h) return { handle: h[1] };
    } catch { /* not a URL */ }
    return null;
}

async function ytGet(query) {
    const r = await fetch(`https://www.googleapis.com/youtube/v3/${query}&key=${YT_KEY}`);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error?.message || "YouTube request failed");
    return j;
}

async function youtubeStats(url) {
    const hit = ytCache.get(url);
    if (hit && Date.now() - hit.t < 10 * 60_000) return hit.v;
    const p = parseYouTube(url);
    if (!p) return null;

    let video = null, channelId = p.channelId;
    if (p.videoId) {
        const j = await ytGet(`videos?part=statistics,snippet&id=${encodeURIComponent(p.videoId)}`);
        video = j.items?.[0];
        if (!video) return null;
        channelId = video.snippet.channelId;
    }
    let channel = null;
    if (channelId) channel = (await ytGet(`channels?part=statistics,snippet&id=${encodeURIComponent(channelId)}`)).items?.[0];
    else if (p.handle) channel = (await ytGet(`channels?part=statistics,snippet&forHandle=${encodeURIComponent(p.handle)}`)).items?.[0];

    const v = {
        views: video ? Number(video.statistics.viewCount ?? 0) : null,
        likes: video && video.statistics.likeCount !== undefined ? Number(video.statistics.likeCount) : null,
        comments: video && video.statistics.commentCount !== undefined ? Number(video.statistics.commentCount) : null,
        channel: channel?.snippet?.title || video?.snippet?.channelTitle || null,
        subscribers: channel && !channel.statistics.hiddenSubscriberCount ? Number(channel.statistics.subscriberCount) : null
    };
    ytCache.set(url, { t: Date.now(), v });
    return v;
}

app.get("/api/admin/link-stats", requireAuth, requireAdmin, async (req, res) => {
    if (!YT_KEY) return ok(res, { configured: false, stats: {} });
    const { data: links, error } = await supabase.from("social_links")
        .select("id, url, platform").ilike("platform", "youtube").limit(50);
    if (error) return dbFail(res, error);
    const stats = {};
    await Promise.all((links || []).map(async l => {
        try { const s = await youtubeStats(l.url); if (s) stats[l.id] = s; }
        catch (e) { stats[l.id] = { error: e.message }; }
    }));
    return ok(res, { configured: true, stats });
});

// ---------- creator applications ----------
app.post("/api/creator-applications", requireAuth, async (req, res) => {
    if (req.role !== "viewer") return fail(res, "Your account is already a creator or admin account.");

    const platform = clean(req.body.platform, 40);
    const profileUrl = safeHttpUrl(clean(req.body.profile_url, 300));
    const audience = Math.max(0, Math.min(Number(req.body.audience_size) || 0, 2_000_000_000));
    const message = clean(req.body.message, 800);
    if (!platform) return fail(res, "Choose a platform.");
    if (!profileUrl) return fail(res, "Enter a valid profile link.");

    const { data: pending } = await supabase.from("creator_applications").select("id")
        .eq("user_id", req.user.id).eq("status", "pending").maybeSingle();
    if (pending) return fail(res, "You already have an application waiting for review.", 409);

    const { data, error } = await supabase.from("creator_applications")
        .insert({ user_id: req.user.id, platform, profile_url: profileUrl, audience_size: audience, message, status: "pending" })
        .select("*").single();
    if (error) return dbFail(res, error);
    return ok(res, { application: data }, 201);
});

app.get("/api/my/creator-application", requireAuth, async (req, res) => {
    const { data, error } = await supabase.from("creator_applications").select("*")
        .eq("user_id", req.user.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
    if (error) return dbFail(res, error);
    return ok(res, { application: data });
});

app.get("/api/admin/creator-applications", requireAuth, requireAdmin, async (req, res) => {
    const { data, error } = await supabase.from("creator_applications").select("*")
        .order("created_at", { ascending: false }).limit(300);
    if (error) return dbFail(res, error);
    return ok(res, { applications: await withNames(data) });
});

async function reviewApplication(req, res, approved) {
    const id = clean(req.params.id, 60);
    const { data: appRow, error } = await supabase.from("creator_applications")
        .update({ status: approved ? "approved" : "rejected", reviewed_at: new Date().toISOString() })
        .eq("id", id).eq("status", "pending").select("*").maybeSingle();
    if (error) return dbFail(res, error);
    if (!appRow) return fail(res, "Application not found or already reviewed.", 404);

    if (approved) {
        const { error: roleErr } = await supabase.from("profiles").update({ role: "creator" })
            .eq("id", appRow.user_id).eq("role", "viewer");
        if (roleErr) {   // undo, so the application and the role never disagree
            await supabase.from("creator_applications").update({ status: "pending", reviewed_at: null }).eq("id", id);
            return dbFail(res, roleErr);
        }
    }
    await notify(appRow.user_id,
        approved ? "Creator application approved" : "Creator application rejected",
        approved ? "You are now a creator." : "Your creator application was not approved.");
    return ok(res, { application: appRow });
}
app.post("/api/admin/creator-applications/:id/approve", requireAuth, requireAdmin, (req, res) => reviewApplication(req, res, true));
app.post("/api/admin/creator-applications/:id/reject", requireAuth, requireAdmin, (req, res) => reviewApplication(req, res, false));

// ---------- admin: users ----------
app.get("/api/admin/users", requireAuth, requireAdmin, async (req, res) => {
    const { data, error } = await supabase.from("profiles").select("id, full_name, role").limit(500);
    if (error) return dbFail(res, error);
    return ok(res, { users: data || [] });
});

app.patch("/api/admin/users/:id/role", requireAuth, requireAdmin, async (req, res) => {
    const id = clean(req.params.id, 60);
    const role = clean(req.body.role, 20);
    if (!ROLES.includes(role)) return fail(res, "Role must be viewer, creator or admin.");
    if (id === req.user.id) return fail(res, "You cannot change your own role.");
    const { data, error } = await supabase.from("profiles").update({ role }).eq("id", id)
        .select("id, full_name, role").maybeSingle();
    if (error) return dbFail(res, error);
    if (!data) return fail(res, "User not found.", 404);
    console.log(`[admin ${req.user.email}] role ${id} -> ${role}`);
    return ok(res, { user: data });
});

// ---------- admin: deposits and withdrawals ----------
app.get("/api/admin/deposits", requireAuth, requireAdmin, async (req, res) => {
    const { data, error } = await supabase.from("deposits").select("*")
        .order("created_at", { ascending: false }).limit(300);
    if (error) return dbFail(res, error);
    return ok(res, { deposits: await withNames(data) });
});

app.get("/api/admin/withdrawals", requireAuth, requireAdmin, async (req, res) => {
    const { data, error } = await supabase.from("withdrawals").select("*")
        .order("created_at", { ascending: false }).limit(300);
    if (error) return dbFail(res, error);
    return ok(res, { withdrawals: await withNames(data) });
});

function reviewHandler(rpcName, idParam) {
    return async (req, res) => {
        const status = clean(req.body.status, 20);
        if (!["approved", "rejected"].includes(status)) return fail(res, "Status must be approved or rejected.");
        const { data, error } = await supabase.rpc(rpcName, {
            [idParam]: clean(req.params.id, 60),
            p_approved: status === "approved",
            p_note: clean(req.body.note, 500) || null
        });
        if (error) return dbFail(res, error);
        console.log(`[admin ${req.user.email}] ${rpcName} ${req.params.id} -> ${status}`);
        return ok(res, { result: data });
    };
}
app.patch("/api/admin/deposits/:id", requireAuth, requireAdmin, reviewHandler("review_deposit_atomic", "p_deposit"));
app.patch("/api/admin/withdrawals/:id", requireAuth, requireAdmin, reviewHandler("review_withdrawal_atomic", "p_withdrawal"));

// ---------- paid follow campaigns ----------
mountFollowRoutes(app, { supabase, authClient });

// ---------- fallbacks ----------
app.use("/api", (req, res) => fail(res, "API endpoint not found.", 404));

app.use((req, res, next) => {
    if (req.method !== "GET") return next();
    res.sendFile(path.join(PUBLIC_DIR, "index.html"), err => {
        if (err && !res.headersSent) res.status(404).send("Frontend not found. Check public/index.html.");
    });
});

app.use((error, req, res, next) => {
    console.error("Unhandled server error:", error);
    if (res.headersSent) return next(error);
    return fail(res, "An unexpected server error occurred.", 500);
});
// ---------- start ----------
if (!process.env.VERCEL) {
    const { error: startError } = await supabase.from("profiles").select("id").limit(1);
    if (startError) {
        console.error("Supabase connection test failed:", startError.message);
        process.exit(1);
    }

    app.listen(PORT, () => {
        console.log("--------------------------------------");
        console.log("TESHE SOCIAL CONNECT");
        console.log(`Server: http://localhost:${PORT}`);
        console.log("--------------------------------------");
    });
}

export default app;
