// ============================================
// TESHE SOCIAL CONNECT — SERVER
// src/server.js
// ============================================

require("dotenv").config();

const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();

const PORT = process.env.PORT || 5000;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY;

app.use(cors());
app.use(express.json());

app.use(express.static(path.join(__dirname, "..", "public")));

// ============================================
// CONFIG
// ============================================

function checkConfig() {
    return Boolean(SUPABASE_URL && SUPABASE_KEY);
}

function getToken(req) {
    const header = req.headers.authorization || "";
    return header.startsWith("Bearer ") ? header.slice(7) : null;
}

async function getUserFromToken(token) {

    const response = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
        headers: {
            apikey: SUPABASE_KEY,
            Authorization: `Bearer ${token}`
        }
    });

    if (!response.ok) return null;

    return response.json();
}

async function getProfile(user, token) {

    const response = await fetch(
        `${SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=id,full_name,email,role`,
        {
            headers: {
                apikey: SUPABASE_KEY,
                Authorization: `Bearer ${token}`
            }
        }
    );

    if (!response.ok) return null;

    const profiles = await response.json();

    return profiles.length ? profiles[0] : null;
}

async function requireAdmin(req, res) {

    if (!checkConfig()) {
        res.status(500).json({
            error: "Supabase configuration is missing."
        });

        return null;
    }

    const token = getToken(req);

    if (!token) {
        res.status(401).json({
            error: "Authentication required."
        });

        return null;
    }

    const user = await getUserFromToken(token);

    if (!user || !user.id) {
        res.status(401).json({
            error: "Invalid session."
        });

        return null;
    }

    const profile = await getProfile(user, token);

    if (!profile || profile.role !== "admin") {
        res.status(403).json({
            error: "Administrator access required."
        });

        return null;
    }

    return { user, profile, token };
}

// ============================================
// HEALTH CHECK
// ============================================

app.get("/api/health", (req, res) => {

    res.json({
        success: true,
        message: "Backend is running",
        port: PORT
    });

});

// ============================================
// LOGIN
// ============================================

app.post("/api/auth/login", async (req, res) => {

    try {

        if (!checkConfig()) {
            return res.status(500).json({
                error: "Supabase configuration is missing."
            });
        }

        const { email, password } = req.body || {};

        if (!email || !password) {
            return res.status(400).json({
                error: "Email and password are required."
            });
        }

        const authResponse = await fetch(
            `${SUPABASE_URL}/auth/v1/token?grant_type=password`,
            {
                method: "POST",
                headers: {
                    apikey: SUPABASE_KEY,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    email,
                    password
                })
            }
        );

        const authData = await authResponse.json();

        if (!authResponse.ok) {
            return res.status(401).json({
                error: authData.msg ||
                       authData.message ||
                       authData.error_description ||
                       "Invalid login credentials."
            });
        }

        const profile = await getProfile(
            authData.user,
            authData.access_token
        );

        if (!profile) {
            return res.status(403).json({
                error: "Profile not found or profile access denied."
            });
        }

        res.json({
            success: true,

            session: {
                access_token: authData.access_token,
                refresh_token: authData.refresh_token,
                expires_at: authData.expires_at,
                expires_in: authData.expires_in,
                token_type: authData.token_type
            },

            user: {
                id: profile.id,
                displayName: profile.full_name,
                email: profile.email,
                role: profile.role
            }
        });

    } catch (error) {

        console.error("Login error:", error.message);

        res.status(500).json({
            error: "Server error during login."
        });

    }

});

// ============================================
// VERIFY SESSION
// ============================================

app.get("/api/auth/me", async (req, res) => {

    try {

        if (!checkConfig()) {
            return res.status(500).json({
                error: "Supabase configuration is missing."
            });
        }

        const token = getToken(req);

        if (!token) {
            return res.status(401).json({
                error: "Missing access token."
            });
        }

        const user = await getUserFromToken(token);

        if (!user || !user.id) {
            return res.status(401).json({
                error: "Session invalid."
            });
        }

        const profile = await getProfile(user, token);

        if (!profile) {
            return res.status(403).json({
                error: "Profile not found or access denied."
            });
        }

        res.json({
            success: true,

            user: {
                id: profile.id,
                displayName: profile.full_name,
                email: profile.email,
                role: profile.role,
                status: "active"
            }
        });

    } catch (error) {

        console.error("Session error:", error.message);

        res.status(500).json({
            error: "Unable to verify session."
        });

    }

});

// ============================================
// LOGOUT
// ============================================

app.post("/api/auth/logout", async (req, res) => {

    try {

        const token = getToken(req);

        if (token && checkConfig()) {

            await fetch(`${SUPABASE_URL}/auth/v1/logout`, {
                method: "POST",
                headers: {
                    apikey: SUPABASE_KEY,
                    Authorization: `Bearer ${token}`
                }
            });

        }

        res.json({
            success: true,
            message: "Logged out."
        });

    } catch (error) {

        res.json({
            success: true,
            message: "Session cleared locally."
        });

    }

});

// ============================================
// ADMIN DASHBOARD
// ============================================

app.get("/api/admin/dashboard", async (req, res) => {

    try {

        const auth = await requireAdmin(req, res);

        if (!auth) return;

        res.json({
            success: true,

            admin: {
                name: auth.profile.full_name,
                email: auth.profile.email,
                role: auth.profile.role
            },

            statistics: {
                status: "Prototype",
                campaigns: 2
            }
        });

    } catch (error) {

        console.error("Dashboard error:", error.message);

        res.status(500).json({
            error: "Unable to load dashboard."
        });

    }

});

// ============================================
// ADMIN USERS
// ============================================

app.get("/api/admin/users", async (req, res) => {

    try {

        const auth = await requireAdmin(req, res);

        if (!auth) return;

        const response = await fetch(
            `${SUPABASE_URL}/rest/v1/profiles?select=id,full_name,email,role`,
            {
                headers: {
                    apikey: SUPABASE_KEY,
                    Authorization: `Bearer ${auth.token}`
                }
            }
        );

        if (!response.ok) {

            const errorData = await response.text();

            console.error("Users query error:", errorData);

            return res.status(500).json({
                error: "Unable to load users from database."
            });

        }

        const users = await response.json();

        res.json({
            success: true,
            users
        });

    } catch (error) {

        console.error("Users API error:", error.message);

        res.status(500).json({
            error: "Unable to load users."
        });

    }

});

// ============================================
// DEMO CAMPAIGNS
// ============================================

app.get("/api/campaigns", (req, res) => {

    res.json([
        {
            id: 1,
            title: "Education video feedback",
            platform: "YouTube",
            taskType: "Survey",
            reward: 10,
            status: "Open",
            description: "Share feedback on educational content."
        },
        {
            id: 2,
            title: "Local product research",
            platform: "TikTok",
            taskType: "Research",
            reward: 15,
            status: "Reviewing",
            description: "Share your opinion through a research questionnaire."
        }
    ]);

});

// ============================================
// API NOT FOUND
// ============================================

app.use("/api", (req, res) => {

    res.status(404).json({
        error: "API endpoint not found."
    });

});

// ============================================
// SERVER
// ============================================

app.listen(PORT, () => {

    console.log(
        `Teshe Social Connect is running at http://localhost:${PORT}`
    );

});