/* ======================================================
   TESHE SOCIAL CONNECT - SERVER.JS (FULL & FINAL)
====================================================== */

require("dotenv").config({
    path: require("path").resolve(__dirname, "../.env")
});

const express = require("express");
const cors = require("cors");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const PORT = process.env.PORT || 5000;

// CORS Configuration (Fixes "Failed to fetch")
app.use(cors({
    origin: "*",
    allowedHeaders: ["Content-Type", "Authorization"],
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"]
}));
app.options("*", cors());

app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.resolve(__dirname, "../public")));

// Supabase Config
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Missing Supabase environment variables.");
}

const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false }
});

const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false }
});

// ---------------- HELPERS ----------------

function sendError(res, status, message) {
    return res.status(status).json({ error: message, message: message });
}

function isValidString(value, maxLength = 5000) {
    return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength;
}

function safeNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

async function getProfile(userId) {
    const { data, error } = await db.from("profiles").select("*").eq("id", userId).single();
    if (error) throw error;
    return data;
}

async function getWallet(userId) {
    const { data, error } = await db.from("wallets").select("*").eq("user_id", userId).single();
    if (error && error.code !== 'PGRST116') throw error;
    return data || { balance: 0 };
}

async function updateWallet(userId, amount) {
    const wallet = await getWallet(userId);
    const newBalance = Number(wallet.balance) + Number(amount);
    
    if (newBalance < 0) throw new Error("Insufficient wallet balance.");

    const { data, error } = await db.from("wallets")
        .upsert({ user_id: userId, balance: newBalance }, { onConflict: 'user_id' })
        .select().single();
    if (error) throw error;
    return data;
}

async function createNotification(userId, message) {
    const { data, error } = await db
        .from("notifications")
        .insert({ user_id: userId, message, is_read: false })
        .select().single();
    if (error) throw error;
    return data;
}

// ---------------- MIDDLEWARE ----------------

async function requireAuth(req, res, next) {
    try {
        const header = req.headers.authorization;
        if (!header || !header.startsWith("Bearer ")) return sendError(res, 401, "Authentication required.");
        const token = header.slice(7).trim();
        const { data, error } = await authClient.auth.getUser(token);
        if (error || !data.user) return sendError(res, 401, "Invalid or expired token.");
        
        req.user = data.user;
        req.profile = await getProfile(data.user.id);
        next();
    } catch (error) {
        return sendError(res, 401, "Authentication failed.");
    }
}

async function requireAdmin(req, res, next) {
    if (req.profile.role !== "admin") return sendError(res, 403, "Admin access required.");
    if (req.profile.status === "suspended" || req.profile.status === "banned") return sendError(res, 403, "Account suspended.");
    next();
}

async function requireApprovedCreator(req, res, next) {
    if (req.profile.role !== "creator") return sendError(res, 403, "Creator access required.");
    if (req.profile.status === "suspended" || req.profile.status === "banned") return sendError(res, 403, "Account suspended.");
    next();
}

// ---------------- AUTH ROUTES ----------------

app.get("/api/public-config", (req, res) => {
    res.json({ supabaseUrl: SUPABASE_URL, supabaseAnonKey: SUPABASE_ANON_KEY });
});

app.post("/api/auth/register", async (req, res) => {
    try {
        const { email, password, full_name, role } = req.body;
        if (!isValidString(email, 254) || !isValidString(password, 128) || !isValidString(full_name, 150)) {
            return sendError(res, 400, "Invalid registration data.");
        }
        if (password.length < 8) return sendError(res, 400, "Password must be at least 8 characters.");

        const { data, error } = await authClient.auth.signUp({
            email: email.trim().toLowerCase(), password,
            options: { data: { full_name: full_name.trim(), role: role || "participant" } }
        });
        if (error) return sendError(res, 400, error.message);
        
        if (data.user) {
            await db.from("wallets").upsert({ user_id: data.user.id, balance: 0 }, { onConflict: 'user_id' });
        }
        res.status(201).json({ message: "Registration successful.", user: data.user, session: data.session });
    } catch (error) {
        sendError(res, 500, "Registration failed.");
    }
});

app.get("/api/auth/me", requireAuth, async (req, res) => {
    res.json({ user: req.user, profile: req.profile });
});

// ---------------- WALLET & PAYMENTS ----------------

app.get("/api/wallet", requireAuth, async (req, res) => {
    try {
        const wallet = await getWallet(req.user.id);
        res.json({ wallet });
    } catch (error) { sendError(res, 500, error.message); }
});

app.post("/api/deposits", requireAuth, async (req, res) => {
    try {
        const { amount, payment_method, transaction_id, screenshot_url } = req.body;
        if (!amount || amount <= 0) return sendError(res, 400, "Invalid amount.");
        
        const { data, error } = await db.from("deposit_requests").insert({
            user_id: req.user.id, amount: safeNumber(amount), payment_method,
            transaction_id, screenshot_url: screenshot_url || "", status: "pending"
        }).select().single();
        if (error) throw error;
        
        res.json({ message: "Deposit submitted.", request: data });
    } catch (error) { sendError(res, 500, error.message); }
});

app.get("/api/deposits", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { data, error } = await db.from("deposit_requests").select("*, profiles(full_name, id)").order("created_at", { ascending: false });
        if (error) throw error;
        res.json({ deposits: data });
    } catch (error) { sendError(res, 500, error.message); }
});

app.put("/api/deposits/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { status } = req.body;
        if (!["approved", "rejected"].includes(status)) return sendError(res, 400, "Invalid status.");

        const { data: deposit } = await db.from("deposit_requests").select("*").eq("id", req.params.id).single();
        if (deposit.status !== "pending") return sendError(res, 400, "Already processed.");

        const { data, error } = await db.from("deposit_requests").update({ status }).eq("id", req.params.id).select().single();
        if (error) throw error;

        if (status === "approved") await updateWallet(deposit.user_id, deposit.amount);
        res.json({ message: `Deposit ${status}.`, request: data });
    } catch (error) { sendError(res, 500, error.message); }
});

app.post("/api/withdrawals", requireAuth, async (req, res) => {
    try {
        const { amount, payment_method, account_number } = req.body;
        if (!amount || amount <= 0) return sendError(res, 400, "Invalid amount.");

        const wallet = await getWallet(req.user.id);
        if (Number(wallet.balance) < Number(amount)) return sendError(res, 400, "Insufficient balance.");

        await updateWallet(req.user.id, -amount); // Lock funds

        const { data, error } = await db.from("withdrawal_requests").insert({
            user_id: req.user.id, amount: safeNumber(amount), payment_method, account_number, status: "pending"
        }).select().single();

        if (error) {
            await updateWallet(req.user.id, amount); // Refund on error
            throw error;
        }
        res.json({ message: "Withdrawal requested.", request: data });
    } catch (error) { sendError(res, 500, error.message); }
});

app.get("/api/withdrawals", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { data, error } = await db.from("withdrawal_requests").select("*, profiles(full_name, id)").order("created_at", { ascending: false });
        if (error) throw error;
        res.json({ withdrawals: data });
    } catch (error) { sendError(res, 500, error.message); }
});

app.put("/api/withdrawals/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { status } = req.body;
        if (!["approved", "rejected"].includes(status)) return sendError(res, 400, "Invalid status.");

        const { data: wd } = await db.from("withdrawal_requests").select("*").eq("id", req.params.id).single();
        if (wd.status !== "pending") return sendError(res, 400, "Already processed.");

        const { data, error } = await db.from("withdrawal_requests").update({ status }).eq("id", req.params.id).select().single();
        if (error) throw error;

        if (status === "rejected") await updateWallet(wd.user_id, wd.amount); // Refund if rejected
        res.json({ message: `Withdrawal ${status}.`, request: data });
    } catch (error) { sendError(res, 500, error.message); }
});

// ---------------- CAMPAIGNS ----------------

app.get("/api/campaigns", requireAuth, async (req, res) => {
    const { data, error } = await db.from("campaigns_v2").select("*").order("created_at", { ascending: false });
    if (error) return sendError(res, 500, error.message);
    res.json({ campaigns: data || [] });
});

app.post("/api/campaigns", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { title, description, platform, reward, target, status } = req.body;
        if (!isValidString(title)) return sendError(res, 400, "Campaign title is required.");
        
        const totalCost = safeNumber(reward) * safeNumber(target);
        const wallet = await getWallet(req.user.id);
        
        if (Number(wallet.balance) < totalCost) return sendError(res, 400, `Insufficient balance. Need ${totalCost} Birr.`);

        await updateWallet(req.user.id, -totalCost); // Deduct Escrow

        const { data, error } = await db.from("campaigns_v2").insert({
            title: title.trim(), description: description || "", platform: platform || "Other",
            reward: safeNumber(reward), target: safeNumber(target), status: status || "active", created_by: req.user.id,
            completed_actions: 0 // Initialize progress
        }).select().single();
        if (error) throw error;
        res.json({ campaign: data });
    } catch (error) { sendError(res, 500, error.message); }
});

app.delete("/api/campaigns/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { data: campaign } = await db.from("campaigns_v2").select("*").eq("id", req.params.id).single();
        if (campaign) {
            // Refund remaining escrow balance
            const remainingTarget = Math.max(0, Number(campaign.target) - Number(campaign.completed_actions || 0));
            const refundAmount = Number(campaign.reward) * remainingTarget;
            await updateWallet(campaign.created_by, refundAmount); 
        }
        await db.from("campaigns_v2").delete().eq("id", req.params.id);
        res.json({ message: "Campaign deleted." });
    } catch (error) { sendError(res, 500, error.message); }
});

app.post("/api/campaigns/:id/join", requireAuth, async (req, res) => {
    try {
        const { data: campaign } = await db.from("campaigns_v2").select("*").eq("id", req.params.id).single();
        if (campaign.status !== "active") return sendError(res, 400, "Campaign not active.");

        const { data, error } = await db.from("campaign_requests").insert({
            campaign_id: campaign.id, user_id: req.user.id, status: "pending"
        }).select().single();
        if (error) throw error;
        res.json({ request: data });
    } catch (error) { sendError(res, 500, error.message); }
});

// ---------------- SOCIAL LINKS ----------------

app.get("/api/social-links", requireAuth, async (req, res) => {
    try {
        let query = db.from("social_links").select("*").order("created_at", { ascending: false });
        if (req.profile.role !== "admin") query = query.eq("status", "active");
        const { data, error } = await query;
        if (error) throw error;
        res.json({ links: data || [] });
    } catch (error) { sendError(res, 500, error.message); }
});

app.post("/api/social-links", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { title, url, platform, target_audience, campaign_id, description } = req.body;
        if (!isValidString(title) || !isValidString(url)) return sendError(res, 400, "Title and URL required.");

        const payload = { title, url, platform, target_audience, description, status: "active", created_by: req.user.id };
        if (campaign_id) payload.campaign_id = campaign_id;

        const { data, error } = await db.from("social_links").insert(payload).select().single();
        if (error) throw error;
        res.json({ link: data });
    } catch (error) { sendError(res, 500, error.message); }
});

app.delete("/api/social-links/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
        await db.from("social_links").delete().eq("id", req.params.id);
        res.json({ message: "Deleted." });
    } catch (error) { sendError(res, 500, error.message); }
});

// ---------------- CREATOR APPLICATIONS ----------------

app.post("/api/creator-applications", requireAuth, async (req, res) => {
    try {
        const { full_name, description, platforms, social_urls } = req.body;

        const { data: existing } = await db.from("creator_applications")
            .select("id").eq("user_id", req.user.id).eq("status", "pending");
            
        if (existing && existing.length > 0) {
            return sendError(res, 400, "You already have a pending application.");
        }

        const { data, error } = await db.from("creator_applications").insert({
            user_id: req.user.id,
            full_name: full_name || req.profile.full_name || "",
            description: description || "",
            platforms: platforms || [],
            social_urls: social_urls || {},
            status: "pending"
        }).select().single();

        if (error) throw error;
        res.json({ message: "Application submitted.", application: data });
    } catch (error) { 
        sendError(res, 500, error.message); 
    }
});

app.get("/api/creator-applications", requireAuth, requireAdmin, async (req, res) => {
    const { data, error } = await db.from("creator_applications").select("*").order("created_at", { ascending: false });
    if (error) return sendError(res, 500, error.message);
    res.json({ applications: data || [] });
});

app.put("/api/creator-applications/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { status } = req.body;
        const { data: app } = await db.from("creator_applications").select("user_id").eq("id", req.params.id).single();
        
        await db.from("creator_applications").update({ status, reviewed_by: req.user.id }).eq("id", req.params.id);
        if (status === "approved") await db.from("profiles").update({ role: "creator", status: "approved" }).eq("id", app.user_id);
        
        await createNotification(app.user_id, `Your creator application has been ${status}.`);
        res.json({ message: "Reviewed." });
    } catch (error) { sendError(res, 500, error.message); }
});

// ---------------- CAMPAIGN REQUESTS ----------------

// FIXED: Now fetches Profile Name and Campaign Title for Admin Dashboard
app.get("/api/campaign-requests", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { data, error } = await db.from("campaign_requests")
            .select("*, profiles(full_name), campaigns_v2(title)")
            .order("created_at", { ascending: false });
        if (error) throw error;
        res.json({ requests: data || [] });
    } catch (error) { sendError(res, 500, error.message); }
});

app.get("/api/my-campaign-requests", requireAuth, async (req, res) => {
    const { data, error } = await db.from("campaign_requests").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return sendError(res, 500, error.message);
    res.json({ requests: data || [] });
});

app.put("/api/campaign-requests/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { status } = req.body;
        const { data, error } = await db.from("campaign_requests").update({ status, reviewed_by: req.user.id }).eq("id", req.params.id).select().single();
        if (error) throw error;
        await createNotification(data.user_id, `Your campaign request has been ${status}.`);
        res.json({ request: data });
    } catch (error) { sendError(res, 500, error.message); }
});

// ---------------- SUBMISSIONS ----------------

// FIXED: Anti-fraud check for duplicate submissions
app.post("/api/submissions", requireAuth, async (req, res) => {
    try {
        const { campaign_id, proof_url, notes } = req.body;
        
        // Check if campaign is active
        const { data: campaign } = await db.from("campaigns_v2").select("status").eq("id", campaign_id).single();
        if (!campaign || campaign.status !== "active") {
            return sendError(res, 400, "This campaign is no longer active.");
        }

        // Check if user already submitted for this campaign
        const { data: existingSub } = await db.from("submissions")
            .select("id").eq("user_id", req.user.id).eq("campaign_id", campaign_id);
            
        if (existingSub && existingSub.length > 0) {
            return sendError(res, 400, "You have already submitted proof for this campaign.");
        }

        const { data, error } = await db.from("submissions").insert({
            user_id: req.user.id, campaign_id, proof_url, notes, status: "pending"
        }).select().single();
        if (error) throw error;
        res.json({ submission: data });
    } catch (error) { sendError(res, 500, error.message); }
});

app.get("/api/my-submissions", requireAuth, async (req, res) => {
    const { data, error } = await db.from("submissions").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return sendError(res, 500, error.message);
    res.json({ submissions: data || [] });
});

// FIXED: Now fetches Profile Name and Campaign Title for Admin Dashboard
app.get("/api/submissions", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { data, error } = await db.from("submissions")
            .select("*, profiles(full_name), campaigns_v2(title, reward)")
            .order("created_at", { ascending: false });
        if (error) throw error;
        res.json({ submissions: data || [] });
    } catch (error) { sendError(res, 500, error.message); }
});

app.put("/api/submissions/:id", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { status } = req.body;
        if (!["approved", "rejected"].includes(status)) return sendError(res, 400, "Invalid status.");

        const { data: submission, error: subError } = await db.from("submissions").select("*").eq("id", req.params.id).single();
        if (subError) throw subError;
        if (submission.status !== "pending") return sendError(res, 400, "Already processed.");

        await db.from("submissions").update({ status, reviewed_by: req.user.id }).eq("id", req.params.id);

        if (status === "approved") {
            const { data: campaign, error: campError } = await db.from("campaigns_v2").select("*").eq("id", submission.campaign_id).single();
            if (campError || !campaign) throw new Error("Campaign not found.");

            // Pay the User (Viewer)
            await updateWallet(submission.user_id, campaign.reward);

            // Update Campaign Progress
            const newProgress = (campaign.completed_actions || 0) + 1;
            const isComplete = newProgress >= campaign.target;

            await db.from("campaigns_v2").update({ 
                completed_actions: newProgress,
                status: isComplete ? "completed" : "active"
            }).eq("id", campaign.id);
            
            await createNotification(submission.user_id, `Your submission was approved! You earned ${campaign.reward} Birr.`);
        } else {
            await createNotification(submission.user_id, `Your submission was rejected.`);
        }

        res.json({ message: `Submission ${status}.` });
    } catch (error) { sendError(res, 500, error.message); }
});

// ---------------- NOTIFICATIONS ----------------

app.get("/api/notifications", requireAuth, async (req, res) => {
    const { data, error } = await db.from("notifications").select("*").eq("user_id", req.user.id).order("created_at", { ascending: false });
    if (error) return sendError(res, 500, error.message);
    res.json({ notifications: data || [] });
});

app.put("/api/notifications/:id/read", requireAuth, async (req, res) => {
    await db.from("notifications").update({ is_read: true }).eq("id", req.params.id).eq("user_id", req.user.id);
    res.json({ message: "Marked as read." });
});

// ---------------- USERS & ANALYTICS ----------------

app.get("/api/users", requireAuth, requireAdmin, async (req, res) => {
    const { data, error } = await db.from("profiles").select("*").order("created_at", { ascending: false });
    if (error) return sendError(res, 500, error.message);
    res.json({ users: data || [] });
});

app.put("/api/users/:id/status", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { status } = req.body;
        const { data, error } = await db.from("profiles").update({ status }).eq("id", req.params.id).select().single();
        if (error) throw error;
        res.json({ user: data });
    } catch (error) { sendError(res, 500, error.message); }
});

app.get("/api/analytics", requireAuth, async (req, res) => {
    try {
        const [campaigns, links, submissions, users] = await Promise.all([
            db.from("campaigns_v2").select("id", { count: "exact", head: true }),
            db.from("social_links").select("id", { count: "exact", head: true }),
            db.from("submissions").select("id", { count: "exact", head: true }),
            db.from("profiles").select("id", { count: "exact", head: true })
        ]);
        res.json({ analytics: {
            campaigns: campaigns.count || 0, socialLinks: links.count || 0,
            submissions: submissions.count || 0, users: users.count || 0
        }});
    } catch (error) { sendError(res, 500, error.message); }
});

// ---------------- PLATFORM SETTINGS ----------------

app.get("/api/settings", async (req, res) => {
    try {
        const { data, error } = await db.from("platform_settings").select("*").eq("id", 1).single();
        if (error) throw error;
        res.json({ settings: data });
    } catch (error) { sendError(res, 500, error.message); }
});

app.put("/api/settings", requireAuth, requireAdmin, async (req, res) => {
    try {
        const { platform_name, min_withdrawal, platform_fee_percent } = req.body;
        const { data, error } = await db.from("platform_settings").update({
            platform_name, min_withdrawal, platform_fee_percent, updated_at: new Date()
        }).eq("id", 1).select().single();
        if (error) throw error;
        res.json({ message: "Settings updated.", settings: data });
    } catch (error) { sendError(res, 500, error.message); }
});
const { google } = require('googleapis');

// Set up the Google OAuth Client
const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
);

// 1. Get the Google Login URL
app.get("/api/auth/youtube/url", requireAuth, (req, res) => {
    const url = oauth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: ['https://www.googleapis.com/auth/youtube.readonly'],
        state: req.query.campaign_id // Pass campaign ID through the OAuth flow
    });
    res.json({ url });
});

// 2. The Callback URL (Where Google redirects the user after login)
app.get("/api/auth/youtube/callback", async (req, res) => {
    try {
        const { code, state } = req.query;
        const campaignId = state;

        // Exchange code for tokens
        const { tokens } = await oauth2Client.getToken(code);
        oauth2Client.setCredentials(tokens);

        // Get Campaign details (to know which channel to check)
        const { data: campaign } = await db.from("campaigns_v2").select("*").eq("id", campaignId).single();
        if (!campaign || !campaign.target_channel_id) {
            return res.redirect("http://localhost:5000/?error=Campaign+not+configured+for+API");
        }

        // Ask YouTube API: Is this user subscribed to the target channel?
        const youtube = google.youtube({ version: 'v3', auth: oauth2Client });
        const response = await youtube.subscriptions.list({
            part: 'snippet',
            forChannelId: campaign.target_channel_id,
            mine: true
        });

        const isSubscribed = response.data.items && response.data.items.length > 0;

        if (isSubscribed) {
            // TODO: You need to identify WHICH user just logged in. 
            // Since this is a redirect, you normally use a session cookie. 
            // For now, let's assume you are creating a submission for the user.
            // (In a real app, you would pass the user's Supabase JWT in the state or use a session).
            res.redirect(`http://localhost:5000/?youtube_verified=true&campaign=${campaignId}`);
        } else {
            res.redirect(`http://localhost:5000/?error=You+are+not+subscribed+to+this+channel`);
        }

    } catch (error) {
        console.error(error);
        res.redirect(`http://localhost:5000/?error=YouTube+Verification+Failed`);
    }
});
// ---------------- START SERVER ----------------

app.get("/", (req, res) => res.sendFile(path.join(__dirname, "../public/index.html")));
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));