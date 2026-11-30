
const express = require("express");
const router = express.Router();
const { createClient } = require("@supabase/supabase-js");

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_ANON_KEY;

function client(token) {
    return createClient(supabaseUrl, supabaseKey, {
        auth: {
            persistSession: false,
            autoRefreshToken: false
        },
        global: {
            headers: {
                Authorization: "Bearer " + token
            }
        }
    });
}

async function authenticate(req, res, next) {
    const auth = req.headers.authorization || "";

    if (!auth.startsWith("Bearer ")) {
        return res.status(401).json({
            error: "Login required."
        });
    }

    const token = auth.slice(7);
    const sb = client(token);

    const { data, error } = await sb.auth.getUser(token);

    if (error || !data.user) {
        return res.status(401).json({
            error: "Invalid session."
        });
    }

    req.sb = sb;
    req.user = data.user;
    next();
}

async function adminOnly(req, res, next) {
    const { data, error } = await req.sb
        .from("profiles")
        .select("role")
        .eq("id", req.user.id)
        .maybeSingle();

    if (error || !data || data.role !== "admin") {
        return res.status(403).json({
            error: "Admin permission required."
        });
    }

    next();
}

// LIST CAMPAIGNS
router.get("/", authenticate, async (req, res) => {
    const { data, error } = await req.sb
        .from("campaigns_v2")
        .select("*")
        .order("created_at", { ascending: false });

    if (error) {
        return res.status(400).json({
            error: error.message
        });
    }

    res.json(data);
});

// CREATE CAMPAIGN
router.post("/", authenticate, adminOnly, async (req, res) => {
    const title = String(req.body.title || "").trim();
    const description = String(req.body.description || "").trim();
    const category = String(req.body.category || "").trim();
    const reward = Number(req.body.reward);
    const status = req.body.status || "draft";

    if (!title || !description || !category) {
        return res.status(400).json({
            error: "Title, description and category are required."
        });
    }

    if (!Number.isFinite(reward) || reward < 0) {
        return res.status(400).json({
            error: "Invalid reward."
        });
    }

    if (!["draft", "active", "paused", "closed"].includes(status)) {
        return res.status(400).json({
            error: "Invalid campaign status."
        });
    }

    const { data, error } = await req.sb
        .from("campaigns_v2")
        .insert({
            title,
            description,
            category,
            reward,
            status,
            created_by: req.user.id
        })
        .select()
        .single();

    if (error) {
        return res.status(400).json({
            error: error.message
        });
    }

    res.status(201).json(data);
});

// EDIT CAMPAIGN
router.put("/:id", authenticate, adminOnly, async (req, res) => {
    const title = String(req.body.title || "").trim();
    const description = String(req.body.description || "").trim();
    const category = String(req.body.category || "").trim();
    const reward = Number(req.body.reward);

    if (!title || !description || !category) {
        return res.status(400).json({
            error: "Complete all fields."
        });
    }

    if (!Number.isFinite(reward) || reward < 0) {
        return res.status(400).json({
            error: "Invalid reward."
        });
    }

    const { data, error } = await req.sb
        .from("campaigns_v2")
        .update({
            title,
            description,
            category,
            reward,
            updated_at: new Date().toISOString()
        })
        .eq("id", req.params.id)
        .select()
        .maybeSingle();

    if (error) {
        return res.status(400).json({
            error: error.message
        });
    }

    if (!data) {
        return res.status(404).json({
            error: "Campaign not found."
        });
    }

    res.json(data);
});

// CHANGE CAMPAIGN STATUS
router.patch("/:id/status", authenticate, adminOnly, async (req, res) => {
    const status = req.body.status;

    if (!["draft", "active", "paused", "closed"].includes(status)) {
        return res.status(400).json({
            error: "Invalid status."
        });
    }

    const { data, error } = await req.sb
        .from("campaigns_v2")
        .update({
            status,
            updated_at: new Date().toISOString()
        })
        .eq("id", req.params.id)
        .select()
        .maybeSingle();

    if (error) {
        return res.status(400).json({
            error: error.message
        });
    }

    if (!data) {
        return res.status(404).json({
            error: "Campaign not found."
        });
    }

    res.json(data);
});

// DELETE CAMPAIGN
router.delete("/:id", authenticate, adminOnly, async (req, res) => {
    const { data, error } = await req.sb
        .from("campaigns_v2")
        .delete()
        .eq("id", req.params.id)
        .select()
        .maybeSingle();

    if (error) {
        return res.status(400).json({
            error: error.message
        });
    }

    if (!data) {
        return res.status(404).json({
            error: "Campaign not found."
        });
    }

    res.json({
        success: true,
        message: "Campaign deleted."
    });
});

module.exports = router;
