const fs = require("fs");
const src = fs.readFileSync(__filename, "utf8");
const m = src.match(/\/\*@HELPER\r?\n([\s\S]*?)@\*\//);
if (!m) { console.error("Helper block missing"); process.exit(1); }
const HELPER = m[1].replace(/\s+$/, "") + "\n\n";

function patch(file, marker, steps) {
  let t = fs.readFileSync(file, "utf8");
  if (t.includes(marker)) { console.log(file + ": already patched, skipped"); return; }
  for (const [anchor, fn] of steps) {
    const n = t.split(anchor).length - 1;
    if (n !== 1) { console.error(file + ": anchor found " + n + " times: " + anchor.slice(0, 60)); process.exit(1); }
    t = t.replace(anchor, () => fn(anchor));
  }
  fs.copyFileSync(file, file + ".bak");
  fs.writeFileSync(file, t);
  console.log(file + ": done");
}

patch("followRoutes.cjs", "async function googleLogin", [
  ["function mountFollowRoutes(app, { supabase }) {", () => "function mountFollowRoutes(app, { supabase, authClient }) {"],
  ["function signState(userId) {", () => 'function signState(userId, mode = "c") {'],
  ["u: userId,", () => "u: userId, m: mode,"],
  ['app.get("/api/follow/google/status", requireAuth, async (req, res) => {', a => HELPER + "    " + a],
  ['const { error } = await supabase.from("google_connections").upsert({', a => 'let userId = state.u, loginToken = null;\n            if (state.m === "l") { const s = await googleLogin(info); userId = s.userId; loginToken = s.token; }\n            ' + a],
  ["user_id: state.u,", () => "user_id: userId,"],
  ['return back("connected");', () => 'if (loginToken) return res.redirect(APP_URL + "/#google_token=" + encodeURIComponent(loginToken));\n            return back("connected");']
]);

patch("server.js", "Only creators can make deposits", [
  ["mountFollowRoutes(app, { supabase });", () => "mountFollowRoutes(app, { supabase, authClient });"],
  ['app.post("/api/deposits", requireAuth, async (req, res) => {', a => a + '\n    if (!["creator", "admin"].includes(req.role)) return fail(res, "Only creators can make deposits.", 403);']
]);

patch("public/index.html", "googleLoginBtn", [
  ['<div class="sw"><button class="lb" data-auth="forgot">Forgot password?</button></div>', a => '<button type="button" class="btn light block" id="googleLoginBtn" style="margin-top:10px"><i class="fa-brands fa-google"></i> Continue with Google</button>\n  ' + a],
  ['<button class="tab active" data-tab="wallet-deposit">Deposit</button>', () => '<button class="tab active" data-tab="wallet-deposit" data-roles="creator,admin">Deposit</button>'],
  ['<div class="stat"><small>Deposit requests</small>', () => '<div class="stat" data-roles="creator,admin"><small>Deposit requests</small>'],
  ['<div class="panel"><h3>Deposits</h3><div id="depositHistory"></div></div>', () => '<div class="panel" data-roles="creator,admin"><h3>Deposits</h3><div id="depositHistory"></div></div>'],
  ["async function loadWallet() {", a => a + '\n  if (role() === "viewer") { document.querySelectorAll("#page-wallet .tab, #page-wallet .tc").forEach(x => x.classList.remove("active")); document.querySelector(\'[data-tab="wallet-withdraw"]\').classList.add("active"); $("wallet-withdraw").classList.add("active"); }'],
  ["/* ---------- start ---------- */", a => '$("googleLoginBtn").onclick = () => { location.href = "/api/follow/google/login"; };\n' + a],
  ["const h = new URLSearchParams(location.hash.slice(1));", a => a + '\n  if (h.get("google_token")) { S.token = h.get("google_token"); sessionStorage.setItem("tsc_token", S.token); history.replaceState(null, "", location.pathname); }']
]);

/*@HELPER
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
@*/