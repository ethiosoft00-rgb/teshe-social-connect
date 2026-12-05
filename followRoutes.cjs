// ============================================================
// TESHE SOCIAL CONNECT - PAID FOLLOW ROUTES (YouTube verified)
// File: followRoutes.js   (put it next to your server.js)
//
// In server.js add, AFTER you create `app` and `supabase`
// and BEFORE the "API not found" handler:
//
//   import mountFollowRoutes from "./followRoutes.js";
//   mountFollowRoutes(app, { supabase });
//
// .env additions:
//   GOOGLE_CLIENT_ID=...
//   GOOGLE_CLIENT_SECRET=...
//   GOOGLE_REDIRECT_URI=https://YOUR-DOMAIN/api/follow/google/callback
//   APP_URL=https://YOUR-DOMAIN
//   FOLLOW_STATE_SECRET=<random 32+ characters>
//   TOKEN_ENC_KEY=<64 hex characters = 32 bytes>   (openssl rand -hex 32)
//   YOUTUBE_API_KEY=...        (only needed to accept @handle links)
//   HOLD_HOURS=72              (optional, default 72)
//
// Google Cloud setup: enable "YouTube Data API v3", create an OAuth
// client (Web), add the redirect URI above, add scope
// youtube.readonly on the consent screen.
// ============================================================

const crypto = require("crypto");

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI;
const APP_URL = process.env.APP_URL || "";
const STATE_SECRET = process.env.FOLLOW_STATE_SECRET || "";
const TOKEN_ENC_KEY = process.env.TOKEN_ENC_KEY || "";
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || "";
const HOLD_HOURS = Number(process.env.HOLD_HOURS || 72);

const MIN_PRICE = 1;            // ETB, minimum price per follow
const MIN_BUDGET = 100;         // ETB, minimum campaign budget
const RELEASE_INTERVAL_MS = 10 * 60 * 1000;

// ------------------------------------------------------------
// small helpers
// ------------------------------------------------------------

const ok = (res, data = {}, status = 200) =>
    res.status(status).json({ success: true, ...data });

const fail = (res, message, status = 400) =>
    res.status(status).json({ success: false, message });

const clean = (v, max = 300) =>
    v === undefined || v === null ? "" : String(v).trim().slice(0, max);

const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function dbFail(res, error) {
    // Messages raised inside our SQL functions use code P0001 and are safe to show.
    if (error?.code === "P0001") return fail(res, error.message, 400);
    console.error("Follow DB error:", error);
    return fail(res, "Database operation failed.", 500);
}

function configured() {
    return Boolean(
        GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && GOOGLE_REDIRECT_URI &&
        STATE_SECRET.length >= 32 && /^[0-9a-fA-F]{64}$/.test(TOKEN_ENC_KEY)
    );
}

// ---- encrypt refresh tokens before they touch the database ----

function encrypt(text) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(TOKEN_ENC_KEY, "hex"), iv);
    const enc = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return [iv, cipher.getAuthTag(), enc].map(b => b.toString("base64")).join(".");
}

function decrypt(payload) {
    const [iv, tag, enc] = payload.split(".").map(p => Buffer.from(p, "base64"));
    const d = crypto.createDecipheriv("aes-256-gcm", Buffer.from(TOKEN_ENC_KEY, "hex"), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}

// ---- signed OAuth state (ties the Google callback to the logged-in user) ----

function signState(userId, mode = "c") {
    const body = Buffer.from(JSON.stringify({
        u: userId, m: mode,
        e: Date.now() + 10 * 60 * 1000,
        n: crypto.randomBytes(8).toString("hex")
    })).toString("base64url");
    const sig = crypto.createHmac("sha256", STATE_SECRET).update(body).digest("base64url");
    return `${body}.${sig}`;
}

function readState(state) {
    const [body, sig] = String(state || "").split(".");
    if (!body || !sig) return null;
    const expected = crypto.createHmac("sha256", STATE_SECRET).update(body).digest("base64url");
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const data = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    return data.e > Date.now() ? data : null;
}

// ---- Google / YouTube calls ----

async function googleToken(params) {
    const r = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
            client_id: GOOGLE_CLIENT_ID,
            client_secret: GOOGLE_CLIENT_SECRET,
            ...params
        })
    });
    const json = await r.json().catch(() => ({}));
    return { ok: r.ok, json };
}

// Returns { state: "subscribed", subscribedAt } | { state: "not_subscribed" }
// | { state: "revoked" } | { state: "unknown" }   (unknown = could not check)
async function checkSubscription(encryptedRefreshToken, channelId) {
    const t = await googleToken({
        grant_type: "refresh_token",
        refresh_token: decrypt(encryptedRefreshToken)
    });

    if (!t.ok) {
        return t.json?.error === "invalid_grant" ? { state: "revoked" } : { state: "unknown" };
    }

    const url = new URL("https://www.googleapis.com/youtube/v3/subscriptions");
    url.searchParams.set("part", "snippet");
    url.searchParams.set("mine", "true");
    url.searchParams.set("forChannelId", channelId);

    const r = await fetch(url, { headers: { Authorization: `Bearer ${t.json.access_token}` } });
    if (!r.ok) return { state: "unknown" };

    const json = await r.json();
    const item = (json.items || [])[0];
    return item
        ? { state: "subscribed", subscribedAt: item.snippet?.publishedAt || null }
        : { state: "not_subscribed" };
}

// Accepts https://youtube.com/channel/UC..., or an @handle link (needs YOUTUBE_API_KEY).
async function resolveChannelId(profileUrl) {
    let u;
    try { u = new URL(profileUrl); } catch { return null; }

    const host = u.hostname.replace(/^www\.|^m\./, "");
    if (!["youtube.com", "youtu.be"].includes(host)) return null;

    const direct = u.pathname.match(/^\/channel\/(UC[\w-]{20,})/);
    if (direct) return direct[1];

    const handle = u.pathname.match(/^\/(@[\w.\-]+)/);
    if (handle && YOUTUBE_API_KEY) {
        const api = new URL("https://www.googleapis.com/youtube/v3/channels");
        api.searchParams.set("part", "id");
        api.searchParams.set("forHandle", handle[1]);
        api.searchParams.set("key", YOUTUBE_API_KEY);
        const r = await fetch(api);
        if (r.ok) {
            const json = await r.json();
            return json.items?.[0]?.id || null;
        }
    }
    return null;
}

// ============================================================
// MOUNT
// ============================================================

function mountFollowRoutes(app, { supabase, authClient }) {
    if (!configured()) {
        console.warn(
            "[follow] Google/YouTube is not fully configured " +
            "(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI, " +
            "FOLLOW_STATE_SECRET >= 32 chars, TOKEN_ENC_KEY = 64 hex). Follow routes are disabled."
        );
        app.use("/api/follow", (req, res) =>
            fail(res, "Paid follow campaigns are not configured on the server yet.", 503));
        return;
    }

    // ---- auth: the same Supabase access token the frontend already sends ----

    async function requireAuth(req, res, next) {
        try {
            const header = req.headers.authorization || "";
            if (!header.startsWith("Bearer ")) return fail(res, "Please log in.", 401);

            const { data, error } = await supabase.auth.getUser(header.slice(7).trim());
            if (error || !data?.user) return fail(res, "Your session has expired.", 401);

            const { data: profile } = await supabase
                .from("profiles")
                .select("id, role, full_name")
                .eq("id", data.user.id)
                .maybeSingle();

            req.user = data.user;
            req.role = profile?.role || "viewer";
            next();
        } catch (e) {
            console.error("Follow auth error:", e.message);
            return fail(res, "Authentication failed.", 401);
        }
    }

    const requireOwner = (req, res, next) =>
        ["creator", "admin"].includes(req.role)
            ? next()
            : fail(res, "Only approved creators can fund campaigns.", 403);

    const requireAdmin = (req, res, next) =>
        req.role === "admin" ? next() : fail(res, "Admin access required.", 403);

    // Simple per-user throttle for the endpoints that call Google.
    const hits = new Map();
    function throttle(max, windowMs) {
        return (req, res, next) => {
            const key = req.user.id + req.path;
            const now = Date.now();
            const rec = hits.get(key);
            if (!rec || now - rec.t > windowMs) hits.set(key, { t: now, n: 1 });
            else if (++rec.n > max) return fail(res, "Too many attempts. Try again in a minute.", 429);
            next();
        };
    }

    // ========================================================
    // GOOGLE CONNECT (viewer links their YouTube account)
    // ========================================================

    // Frontend calls this, then does: window.location = data.url
    app.get("/api/follow/google/connect", requireAuth, (req, res) => {
        const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        url.searchParams.set("client_id", GOOGLE_CLIENT_ID);
        url.searchParams.set("redirect_uri", GOOGLE_REDIRECT_URI);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("scope", "openid https://www.googleapis.com/auth/youtube.readonly");
        url.searchParams.set("access_type", "offline");
        url.searchParams.set("prompt", "consent");
        url.searchParams.set("state", signState(req.user.id));
        return ok(res, { url: url.toString() });
    });

    // Google redirects the browser here (no Authorization header, so we use the signed state).
    app.get("/api/follow/google/callback", async (req, res) => {
        const back = status => res.redirect(`${APP_URL}/?google=${status}`);
        try {
            if (req.query.error) return back("denied");

            const state = readState(req.query.state);
            if (!state) return back("invalid_state");

            const t = await googleToken({
                grant_type: "authorization_code",
                code: String(req.query.code || ""),
                redirect_uri: GOOGLE_REDIRECT_URI
            });
            if (!t.ok || !t.json.refresh_token) return back("no_refresh_token");

            const info = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
                headers: { Authorization: `Bearer ${t.json.access_token}` }
            }).then(r => r.json());

            if (!info.sub) return back("failed");

            let userId = state.u, loginToken = null;
            if (state.m === "l") { const s = await googleLogin(info); userId = s.userId; loginToken = s.token; }
            const { error } = await supabase.from("google_connections").upsert({
                user_id: userId,
                google_sub: info.sub,
                refresh_token: encrypt(t.json.refresh_token),
                connected_at: new Date().toISOString()
            }, { onConflict: "user_id" });

            if (error) {
                // unique(google_sub): this Google account already belongs to another user.
                return back(error.code === "23505" ? "already_used" : "failed");
            }
            if (loginToken) return res.redirect(APP_URL + "/#google_token=" + encodeURIComponent(loginToken));
            return back("connected");
        } catch (e) {
            console.error("Google callback error:", e.message);
            return back("failed");
        }
    });

        async function googleLogin(info) {
        if (!info.email || info.email_verified !== true) throw new Error("Google email is not verified");
        let email = String(info.email).toLowerCase();
        const { data: linked } = await supabase.from("google_connections").select("user_id").eq("google_sub", info.sub).maybeSingle();
        if (linked) {
            const { data: u } = await supabase.auth.admin.getUserById(linked.user_id);
            if (u && u.user && u.user.email) email = u.user.email;
        }
        const { data: link, error } = await supabase.auth.admin.generateLink({
            type: "magiclink", email, options: { data: { full_name: info.name || email } }
        });
        if (error) throw error;
        const { data: v, error: vErr } = await authClient.auth.verifyOtp({ type: "magiclink", token_hash: link.properties.hashed_token });
        if (vErr || !v.session) throw vErr || new Error("Could not create session");
        return { userId: v.user.id, token: v.session.access_token };
    }

    // Login page button: starts Google sign-in (no login needed)
    app.get("/api/follow/google/login", (req, res) => {
        const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
        url.searchParams.set("client_id", GOOGLE_CLIENT_ID);
        url.searchParams.set("redirect_uri", GOOGLE_REDIRECT_URI);
        url.searchParams.set("response_type", "code");
        url.searchParams.set("scope", "openid email profile https://www.googleapis.com/auth/youtube.readonly");
        url.searchParams.set("access_type", "offline");
        url.searchParams.set("prompt", "consent");
        url.searchParams.set("state", signState("login", "l"));
        return res.redirect(url.toString());
    });

    app.get("/api/follow/google/status", requireAuth, async (req, res) => {
        const { data, error } = await supabase
            .from("google_connections")
            .select("connected_at")
            .eq("user_id", req.user.id)
            .maybeSingle();
        if (error) return dbFail(res, error);
        return ok(res, { connected: Boolean(data), connected_at: data?.connected_at || null });
    });

    // ========================================================
    // OWNER: create / list / close campaigns
    // ========================================================

    app.post("/api/follow/campaigns", requireAuth, requireOwner, async (req, res) => {
        try {
            const title = clean(req.body.title, 120);
            const profileUrl = clean(req.body.profile_url, 300);
            const price = round2(req.body.price_per_follow);
            const budget = round2(req.body.budget);
            const platform = clean(req.body.platform, 20).toLowerCase();

            if (platform !== "youtube") {
                return fail(res, "Only YouTube campaigns are verified automatically right now.");
            }
            if (!title) return fail(res, "Enter a campaign title.");
            if (!(price >= MIN_PRICE)) return fail(res, `Minimum price per follow is ${MIN_PRICE} ETB.`);
            if (!(budget >= MIN_BUDGET) || budget < price) {
                return fail(res, `Minimum budget is ${MIN_BUDGET} ETB and at least one follow price.`);
            }

            const channelId = await resolveChannelId(profileUrl);
            if (!channelId) {
                return fail(res,
                    "Use a link like youtube.com/channel/UC... " +
                    (YOUTUBE_API_KEY ? "or youtube.com/@handle." : "(handle links are not enabled)."));
            }

            const { data, error } = await supabase.rpc("create_follow_campaign_atomic", {
                p_owner: req.user.id,
                p_platform: platform,
                p_title: title,
                p_url: profileUrl,
                p_channel: channelId,
                p_price: price,
                p_budget: budget
            });
            if (error) return dbFail(res, error);

            return ok(res, {
                campaign: data,
                message: "Campaign funded and sent for admin review."
            }, 201);
        } catch (e) {
            console.error("Create follow campaign:", e);
            return fail(res, "Could not create campaign.", 500);
        }
    });

    app.get("/api/follow/my/campaigns", requireAuth, async (req, res) => {
        const { data: campaigns, error } = await supabase
            .from("follow_campaigns")
            .select("*")
            .eq("owner_id", req.user.id)
            .order("created_at", { ascending: false });
        if (error) return dbFail(res, error);

        const ids = (campaigns || []).map(c => c.id);
        let counts = {};
        if (ids.length) {
            const { data: claims } = await supabase
                .from("follow_claims")
                .select("campaign_id, status")
                .in("campaign_id", ids);
            for (const c of claims || []) {
                counts[c.campaign_id] ||= { pending: 0, paid: 0, cancelled: 0 };
                counts[c.campaign_id][c.status] += 1;
            }
        }

        return ok(res, {
            campaigns: (campaigns || []).map(c => ({
                ...c,
                claims: counts[c.id] || { pending: 0, paid: 0, cancelled: 0 }
            }))
        });
    });

    app.post("/api/follow/campaigns/:id/close", requireAuth, async (req, res) => {
        const { data, error } = await supabase.rpc("close_follow_campaign_atomic", {
            p_campaign: clean(req.params.id, 60),
            p_owner: req.user.id
        });
        if (error) return dbFail(res, error);
        return ok(res, { refunded: Number(data) });
    });

    // ========================================================
    // VIEWER: browse / claim / history
    // ========================================================

    app.get("/api/follow/campaigns", requireAuth, async (req, res) => {
        const { data: campaigns, error } = await supabase
            .from("follow_campaigns")
            .select("id, platform, title, profile_url, viewer_reward, budget_remaining, price_per_follow, owner_id")
            .eq("status", "active")
            .order("created_at", { ascending: false });
        if (error) return dbFail(res, error);

        const { data: mine } = await supabase
            .from("follow_claims")
            .select("campaign_id, status")
            .eq("user_id", req.user.id);
        const claimed = new Map((mine || []).map(c => [c.campaign_id, c.status]));

        return ok(res, {
            hold_hours: HOLD_HOURS,
            campaigns: (campaigns || [])
                .filter(c => c.owner_id !== req.user.id)
                .filter(c => c.budget_remaining >= c.price_per_follow)
                .map(({ owner_id, price_per_follow, budget_remaining, ...c }) => ({
                    ...c,
                    my_claim: claimed.get(c.id) || null
                }))
        });
    });

    app.post("/api/follow/campaigns/:id/claim", requireAuth, throttle(10, 60_000), async (req, res) => {
        try {
            const campaignId = clean(req.params.id, 60);

            const { data: campaign, error: cErr } = await supabase
                .from("follow_campaigns")
                .select("id, status, channel_id, activated_at")
                .eq("id", campaignId)
                .maybeSingle();
            if (cErr) return dbFail(res, cErr);
            if (!campaign || campaign.status !== "active") return fail(res, "This campaign is not available.", 404);

            const { data: conn, error: gErr } = await supabase
                .from("google_connections")
                .select("google_sub, refresh_token")
                .eq("user_id", req.user.id)
                .maybeSingle();
            if (gErr) return dbFail(res, gErr);
            if (!conn) return fail(res, "Connect your Google account first.", 400);

            const check = await checkSubscription(conn.refresh_token, campaign.channel_id);

            if (check.state === "revoked") {
                return fail(res, "Google access was removed. Connect your Google account again.", 400);
            }
            if (check.state === "unknown") {
                return fail(res, "Could not reach YouTube to verify. Try again in a moment.", 502);
            }
            if (check.state === "not_subscribed") {
                return fail(res, "We could not find your subscription. Subscribe first, then press Claim.", 400);
            }

            // The owner wants NEW subscribers: older subscriptions earn nothing.
            if (!check.subscribedAt || new Date(check.subscribedAt) < new Date(campaign.activated_at)) {
                return fail(res, "You were already subscribed before this campaign started.", 400);
            }

            const { data, error } = await supabase.rpc("claim_follow_atomic", {
                p_campaign: campaign.id,
                p_user: req.user.id,
                p_google_sub: conn.google_sub,
                p_subscribed_at: check.subscribedAt,
                p_hold_hours: HOLD_HOURS
            });
            if (error) return dbFail(res, error);

            return ok(res, {
                claim: data,
                message: `Follow verified. ${data.reward} ETB will be added after ${HOLD_HOURS} hours if you stay subscribed.`
            }, 201);
        } catch (e) {
            console.error("Claim error:", e);
            return fail(res, "Could not process claim.", 500);
        }
    });

    app.get("/api/follow/my/claims", requireAuth, async (req, res) => {
        const { data, error } = await supabase
            .from("follow_claims")
            .select("id, campaign_id, reward, status, available_at, created_at, paid_at, follow_campaigns(title, profile_url)")
            .eq("user_id", req.user.id)
            .order("created_at", { ascending: false });
        if (error) return dbFail(res, error);
        return ok(res, { claims: data || [] });
    });

    // ========================================================
    // ADMIN: review campaigns and set the viewer reward
    // ========================================================

    app.get("/api/follow/admin/campaigns", requireAuth, requireAdmin, async (req, res) => {
        const status = clean(req.query.status || "pending_review", 30);
        const { data, error } = await supabase
            .from("follow_campaigns")
            .select("*")
            .eq("status", status)
            .order("created_at", { ascending: false });
        if (error) return dbFail(res, error);
        return ok(res, { campaigns: data || [] });
    });

    // Body: { viewer_reward: 1 }   (must be 50%-100% of the price per follow)
    app.post("/api/follow/admin/campaigns/:id/approve", requireAuth, requireAdmin, async (req, res) => {
        const { data, error } = await supabase.rpc("admin_review_follow_campaign_atomic", {
            p_campaign: clean(req.params.id, 60),
            p_approved: true,
            p_viewer_reward: round2(req.body.viewer_reward)
        });
        if (error) return dbFail(res, error);
        return ok(res, { campaign: data });
    });

    app.post("/api/follow/admin/campaigns/:id/reject", requireAuth, requireAdmin, async (req, res) => {
        const { data, error } = await supabase.rpc("admin_review_follow_campaign_atomic", {
            p_campaign: clean(req.params.id, 60),
            p_approved: false,
            p_viewer_reward: null
        });
        if (error) return dbFail(res, error);
        return ok(res, { campaign: data });
    });

    app.get("/api/follow/admin/ledger", requireAuth, requireAdmin, async (req, res) => {
        const { data, error } = await supabase
            .from("follow_ledger")
            .select("*")
            .order("created_at", { ascending: false })
            .limit(300);
        if (error) return dbFail(res, error);
        return ok(res, { ledger: data || [] });
    });

    // ========================================================
    // RELEASE JOB: after the hold period, re-check YouTube, then pay or cancel
    // ========================================================

    let releasing = false;

    async function releaseDueClaims() {
        if (releasing) return;
        releasing = true;
        try {
            const { data: due, error } = await supabase
                .from("follow_claims")
                .select("id, user_id, campaign_id, follow_campaigns(channel_id)")
                .eq("status", "pending")
                .lte("available_at", new Date().toISOString())
                .limit(50);
            if (error) throw error;

            for (const claim of due || []) {
                const { data: conn } = await supabase
                    .from("google_connections")
                    .select("refresh_token")
                    .eq("user_id", claim.user_id)
                    .maybeSingle();

                // No connection or revoked access = we can no longer verify = cancel.
                let valid = false;
                if (conn) {
                    const check = await checkSubscription(conn.refresh_token, claim.follow_campaigns.channel_id);
                    if (check.state === "unknown") continue;          // YouTube hiccup: retry next round
                    valid = check.state === "subscribed";
                }

                const { error: rpcError } = await supabase.rpc("release_follow_claim_atomic", {
                    p_claim: claim.id,
                    p_still_valid: valid
                });
                if (rpcError) console.error("Release error:", claim.id, rpcError.message);
            }
        } catch (e) {
            console.error("Release job error:", e.message);
        } finally {
            releasing = false;
        }
    }

    setInterval(releaseDueClaims, RELEASE_INTERVAL_MS).unref();
    setTimeout(releaseDueClaims, 15_000).unref();

    console.log(`[follow] YouTube follow campaigns enabled (hold ${HOLD_HOURS}h).`);
}

module.exports = mountFollowRoutes;
