
require("dotenv").config({
  path: require("path").join(__dirname, "../.env")
});

const express = require("express");
const cors = require("cors");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const PORT = process.env.PORT || 5000;

const {
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  SUPABASE_SERVICE_ROLE_KEY
} = process.env;

if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error("Missing Supabase environment variables.");
  process.exit(1);
}

const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

app.use(cors());
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "../public")));

function success(res, data = {}, message = "Success") {
  return res.json({ success: true, message, data });
}

function failure(res, error, status = 400) {
  console.error(error);
  return res.status(status).json({
    success: false,
    message: error?.message || "Request failed"
  });
}

function getToken(req) {
  const header = req.headers.authorization || "";
  return header.startsWith("Bearer ") ? header.slice(7) : null;
}

async function requireAuth(req, res, next) {
  try {
    const token = getToken(req);

    if (!token) {
      return res.status(401).json({
        success: false,
        message: "Login required"
      });
    }

    const { data, error } = await authClient.auth.getUser(token);

    if (error || !data.user) {
      return res.status(401).json({
        success: false,
        message: "Invalid session"
      });
    }

    const { data: profile, error: profileError } = await db
      .from("profiles")
      .select("*")
      .eq("id", data.user.id)
      .maybeSingle();

    if (profileError) return failure(res, profileError, 500);

    if (!profile) {
      return res.status(403).json({
        success: false,
        message: "Profile not found"
      });
    }

    req.user = data.user;
    req.profile = profile;

    next();
  } catch (error) {
    failure(res, error, 500);
  }
}

function allowRoles(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.profile.role)) {
      return res.status(403).json({
        success: false,
        message: "Permission denied"
      });
    }

    next();
  };
}

async function insertOwned(table, userId, values) {
  return db.from(table)
    .insert({ ...values, user_id: userId })
    .select("*")
    .single();
}

/* HEALTH */

app.get("/api/health", (req, res) => {
  success(res, {
    app: "Teshe Social Connect",
    timestamp: new Date().toISOString()
  });
});

/* AUTH */

app.post("/api/auth/register", async (req, res) => {
  try {
    const { email, password, full_name } = req.body;

    if (!email || !password || !full_name) {
      return res.status(400).json({
        success: false,
        message: "Name, email and password are required"
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        success: false,
        message: "Password must contain at least 8 characters"
      });
    }

    const { data, error } = await authClient.auth.signUp({
      email,
      password,
      options: {
        data: { full_name }
      }
    });

    if (error) return failure(res, error);

    if (data.user) {
      const { error: profileError } = await db
        .from("profiles")
        .upsert({
          id: data.user.id,
          email,
          full_name,
          role: "viewer"
        }, { onConflict: "id" });

      if (profileError) return failure(res, profileError, 500);
    }

    success(res, {
      user: data.user,
      session: data.session
    }, "Registration successful");

  } catch (error) {
    failure(res, error, 500);
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required"
      });
    }

    const { data, error } = await authClient.auth
      .signInWithPassword({ email, password });

    if (error) return failure(res, error, 401);

    const { data: profile, error: profileError } = await db
      .from("profiles")
      .select("*")
      .eq("id", data.user.id)
      .maybeSingle();

    if (profileError) return failure(res, profileError, 500);

    if (!profile) {
      return res.status(403).json({
        success: false,
        message: "Your profile is missing. Contact the administrator."
      });
    }

    success(res, {
      user: data.user,
      profile,
      session: data.session
    }, "Login successful");

  } catch (error) {
    failure(res, error, 500);
  }
});

app.get("/api/auth/me", requireAuth, (req, res) => {
  success(res, {
    user: req.user,
    profile: req.profile
  });
});

app.post("/api/auth/forgot-password", async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Email is required"
      });
    }

    const options = {};

    if (process.env.PASSWORD_RESET_REDIRECT) {
      options.redirectTo = process.env.PASSWORD_RESET_REDIRECT;
    }

    const { error } = await authClient.auth
      .resetPasswordForEmail(email, options);

    if (error) return failure(res, error);

    success(res, {}, "If the email is registered, a reset link will be sent.");

  } catch (error) {
    failure(res, error, 500);
  }
});

app.post("/api/auth/logout", requireAuth, (req, res) => {
  success(res, {}, "Logged out");
});

/* DASHBOARD */

app.get("/api/dashboard", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;

    const [wallet, campaigns, notifications] = await Promise.all([
      db.from("wallets")
        .select("*")
        .eq("user_id", userId)
        .maybeSingle(),

      db.from("campaigns_v2")
        .select("*")
        .limit(10),

      db.from("notifications")
        .select("*")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(10)
    ]);

    if (wallet.error) return failure(res, wallet.error, 500);
    if (campaigns.error) return failure(res, campaigns.error, 500);
    if (notifications.error) return failure(res, notifications.error, 500);

    success(res, {
      wallet: wallet.data || { balance: 0 },
      campaigns: campaigns.data || [],
      notifications: notifications.data || [],
      profile: req.profile
    });

  } catch (error) {
    failure(res, error, 500);
  }
});

/* CAMPAIGNS */

app.get("/api/campaigns", requireAuth, async (req, res) => {
  try {
    const { data, error } = await db
      .from("campaigns_v2")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) return failure(res, error, 500);

    success(res, { campaigns: data || [] });

  } catch (error) {
    failure(res, error, 500);
  }
});

app.post("/api/admin/campaigns", requireAuth, allowRoles("admin"), async (req, res) => {
  try {
    const { title, description, reward, status } = req.body;

    if (!title || !description) {
      return res.status(400).json({
        success: false,
        message: "Title and description are required"
      });
    }

    // FIX: target_audience is deliberately omitted because
    // your campaigns_v2 table does not contain that column.

    const { data, error } = await db
      .from("campaigns_v2")
      .insert({
        title: title.trim(),
        description: description.trim(),
        reward: Number(reward || 0),
        status: status || "active",
        created_by: req.user.id
      })
      .select("*")
      .single();

    if (error) return failure(res, error);

    success(res, { campaign: data }, "Campaign created");

  } catch (error) {
    failure(res, error, 500);
  }
});

/* CAMPAIGN REQUESTS */

app.post("/api/campaign-requests", requireAuth, allowRoles("creator"), async (req, res) => {
  try {
    const { campaign_id, message } = req.body;

    if (!campaign_id) {
      return res.status(400).json({
        success: false,
        message: "Select a campaign"
      });
    }

    const result = await insertOwned("campaign_requests", req.user.id, {
      campaign_id,
      message: message || "",
      status: "pending"
    });

    if (result.error) return failure(res, result.error);

    success(res, { request: result.data }, "Campaign request submitted");

  } catch (error) {
    failure(res, error, 500);
  }
});

app.get("/api/my/campaign-requests", requireAuth, allowRoles("creator"), async (req, res) => {
  try {
    const { data, error } = await db
      .from("campaign_requests")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) return failure(res, error, 500);

    success(res, { requests: data || [] });

  } catch (error) {
    failure(res, error, 500);
  }
});

/* SOCIAL LINKS */

app.get("/api/social-links", requireAuth, async (req, res) => {
  try {
    const { data, error } = await db
      .from("social_links")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) return failure(res, error, 500);

    success(res, { links: data || [] });

  } catch (error) {
    failure(res, error, 500);
  }
});

app.post("/api/admin/social-links", requireAuth, allowRoles("admin"), async (req, res) => {
  try {
    const {
      title,
      campaign_id,
      platform,
      url,
      target_audience
    } = req.body;

    if (!campaign_id || !platform || !url) {
      return res.status(400).json({
        success: false,
        message: "Campaign, platform and URL are required"
      });
    }

    // FIX: social_links requires a non-null title.
    const linkTitle = String(title || `${platform} link`).trim();

    if (!linkTitle) {
      return res.status(400).json({
        success: false,
        message: "Link title is required"
      });
    }

    const { data, error } = await db
      .from("social_links")
      .insert({
        title: linkTitle,
        campaign_id,
        platform,
        url,
        target_audience: target_audience || "both",
        created_by: req.user.id
      })
      .select("*")
      .single();

    if (error) return failure(res, error);

    success(res, { link: data }, "Social link created");

  } catch (error) {
    failure(res, error, 500);
  }
});

/* ANALYTICS: RECORD USER ACTION */

app.post("/api/social-links/:id/actions", requireAuth, async (req, res) => {
  try {
    const linkId = req.params.id;
    const actionType = String(req.body.action_type || "click");

    if (!["click", "open"].includes(actionType)) {
      return res.status(400).json({
        success: false,
        message: "Unsupported action type"
      });
    }

    const { data: link, error: linkError } = await db
      .from("social_links")
      .select("id")
      .eq("id", linkId)
      .maybeSingle();

    if (linkError) return failure(res, linkError, 500);

    if (!link) {
      return res.status(404).json({
        success: false,
        message: "Social link not found"
      });
    }

    const { data, error } = await db
      .from("social_link_actions")
      .insert({
        social_link_id: linkId,
        user_id: req.user.id,
        action_type: actionType
      })
      .select("*")
      .single();

    if (error) return failure(res, error);

    success(res, { action: data }, "Action recorded");

  } catch (error) {
    failure(res, error, 500);
  }
});

/* ANALYTICS: ROLE-BASED DATA */

app.get("/api/analytics", requireAuth, async (req, res) => {
  try {
    let actionsQuery = db
      .from("social_link_actions")
      .select("*")
      .order("created_at", { ascending: false });

    // Admin sees all recorded actions.
    // Creators and viewers see only their own actions.
    if (req.profile.role !== "admin") {
      actionsQuery = actionsQuery.eq("user_id", req.user.id);
    }

    const { data: actions, error: actionsError } = await actionsQuery;

    if (actionsError) return failure(res, actionsError, 500);

    let links = [];

    if (req.profile.role === "admin") {
      const { data, error } = await db
        .from("social_links")
        .select("*")
        .order("created_at", { ascending: false });

      if (error) return failure(res, error, 500);

      links = data || [];

    } else {
      const linkIds = [
        ...new Set((actions || []).map(a => a.social_link_id))
      ];

      if (linkIds.length) {
        const { data, error } = await db
          .from("social_links")
          .select("*")
          .in("id", linkIds);

        if (error) return failure(res, error, 500);

        links = data || [];
      }
    }

    success(res, {
      role: req.profile.role,
      actions: actions || [],
      links
    });

  } catch (error) {
    failure(res, error, 500);
  }
});

/* WALLET */

app.get("/api/wallet", requireAuth, async (req, res) => {
  try {
    const { data, error } = await db
      .from("wallets")
      .select("*")
      .eq("user_id", req.user.id)
      .maybeSingle();

    if (error) return failure(res, error, 500);

    success(res, {
      wallet: data || { balance: 0 }
    });

  } catch (error) {
    failure(res, error, 500);
  }
});

/* DEPOSITS */

app.post("/api/deposits", requireAuth, async (req, res) => {
  try {
    const { amount, payment_method, transaction_id } = req.body;
    const value = Number(amount);

    if (!Number.isFinite(value) || value <= 0 || !payment_method || !transaction_id) {
      return res.status(400).json({
        success: false,
        message: "Enter a valid amount, payment method and transaction reference"
      });
    }

    const { data, error } = await insertOwned("deposit_requests", req.user.id, {
      amount: value,
      payment_method,
      transaction_id,
      status: "pending"
    });

    if (error) return failure(res, error);

    success(res, { deposit: data }, "Deposit submitted for review");

  } catch (error) {
    failure(res, error, 500);
  }
});

app.get("/api/my/deposits", requireAuth, async (req, res) => {
  try {
    const { data, error } = await db
      .from("deposit_requests")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) return failure(res, error, 500);

    success(res, { deposits: data || [] });

  } catch (error) {
    failure(res, error, 500);
  }
});

/* WITHDRAWALS */

app.post("/api/withdrawals", requireAuth, async (req, res) => {
  try {
    const {
      amount,
      payment_method,
      account_holder,
      account_number
    } = req.body;

    const value = Number(amount);

    if (!Number.isFinite(value) || value <= 0 ||
        !payment_method || !account_holder || !account_number) {
      return res.status(400).json({
        success: false,
        message: "Complete all withdrawal fields with a valid amount"
      });
    }

    const { data: wallet, error: walletError } = await db
      .from("wallets")
      .select("balance")
      .eq("user_id", req.user.id)
      .maybeSingle();

    if (walletError) return failure(res, walletError, 500);

    const balance = Number(wallet?.balance || 0);

    if (value > balance) {
      return res.status(400).json({
        success: false,
        message: "Insufficient available balance"
      });
    }

    const { data, error } = await insertOwned("withdrawal_requests", req.user.id, {
      amount: value,
      payment_method,
      account_holder,
      account_number,
      status: "pending"
    });

    if (error) return failure(res, error);

    success(res, { withdrawal: data }, "Withdrawal request submitted for admin review");

  } catch (error) {
    failure(res, error, 500);
  }
});

app.get("/api/my/withdrawals", requireAuth, async (req, res) => {
  try {
    const { data, error } = await db
      .from("withdrawal_requests")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) return failure(res, error, 500);

    success(res, { withdrawals: data || [] });

  } catch (error) {
    failure(res, error, 500);
  }
});

/* CREATOR APPLICATION */

app.post("/api/creator-applications", requireAuth, async (req, res) => {
  try {
    const {
      platform,
      profile_url,
      audience_size,
      message
    } = req.body;

    if (!platform || !profile_url) {
      return res.status(400).json({
        success: false,
        message: "Platform and profile URL are required"
      });
    }

    const { data, error } = await insertOwned("creator_applications", req.user.id, {
      platform,
      profile_url,
      audience_size: Number(audience_size || 0),
      message: message || "",
      status: "pending"
    });

    if (error) return failure(res, error);

    success(res, { application: data }, "Application submitted");

  } catch (error) {
    failure(res, error, 500);
  }
});

/* ADMIN REVIEW LISTS */

app.get("/api/admin/deposits", requireAuth, allowRoles("admin"), async (req, res) => {
  try {
    const { data, error } = await db
      .from("deposit_requests")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) return failure(res, error, 500);

    success(res, { deposits: data || [] });

  } catch (error) {
    failure(res, error, 500);
  }
});

app.get("/api/admin/withdrawals", requireAuth, allowRoles("admin"), async (req, res) => {
  try {
    const { data, error } = await db
      .from("withdrawal_requests")
      .select("*")
      .order("created_at", { ascending: false });

    if (error) return failure(res, error, 500);

    success(res, { withdrawals: data || [] });

  } catch (error) {
    failure(res, error, 500);
  }
});

app.patch("/api/admin/deposits/:id", requireAuth, allowRoles("admin"), async (req, res) => {
  try {
    const { status } = req.body;

    if (!["approved", "rejected"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid review status"
      });
    }

    const { data, error } = await db
      .from("deposit_requests")
      .update({ status })
      .eq("id", req.params.id)
      .eq("status", "pending")
      .select("*")
      .maybeSingle();

    if (error) return failure(res, error);

    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Pending deposit not found"
      });
    }

    success(res, { deposit: data }, "Deposit status updated");

  } catch (error) {
    failure(res, error, 500);
  }
});

app.patch("/api/admin/withdrawals/:id", requireAuth, allowRoles("admin"), async (req, res) => {
  try {
    const { status } = req.body;

    if (!["approved", "rejected"].includes(status)) {
      return res.status(400).json({
        success: false,
        message: "Invalid review status"
      });
    }

    const { data, error } = await db
      .from("withdrawal_requests")
      .update({ status })
      .eq("id", req.params.id)
      .eq("status", "pending")
      .select("*")
      .maybeSingle();

    if (error) return failure(res, error);

    if (!data) {
      return res.status(404).json({
        success: false,
        message: "Pending withdrawal not found"
      });
    }

    success(res, { withdrawal: data }, "Withdrawal status updated");

  } catch (error) {
    failure(res, error, 500);
  }
});

/* NOTIFICATIONS */

app.get("/api/notifications", requireAuth, async (req, res) => {
  try {
    const { data, error } = await db
      .from("notifications")
      .select("*")
      .eq("user_id", req.user.id)
      .order("created_at", { ascending: false });

    if (error) return failure(res, error, 500);

    success(res, { notifications: data || [] });

  } catch (error) {
    failure(res, error, 500);
  }
});

/* FALLBACK */

app.use("/api", (req, res) => {
  res.status(404).json({
    success: false,
    message: "API route not found"
  });
});

app.get(/.*/, (req, res) => {
  res.sendFile(path.join(__dirname, "../public/index.html"));
});

app.use((err, req, res, next) => {
  console.error(err);

  res.status(500).json({
    success: false,
    message: "Internal server error"
  });
});

app.listen(PORT, () => {
  console.log(`Teshe Social Connect running at http://localhost:${PORT}`);
});
