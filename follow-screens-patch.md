# Follow-campaign screens: patch for index.html

## 1. CSS

```css
#page-follow{--a:#e62117;--b:#f5a524;--ic:"\f51e"}
#page-fund{--a:#16a34a;--b:#2bc9a0;--ic:"\f4c0"}
.status.paid{background:#e7f8f0;color:#16875d}
.status.cancelled{background:#fff0f0;color:#c74c59}
.item .row{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}
td input.rw{width:90px;padding:7px;border:1px solid var(--border);border-radius:8px}
```

## 2. Sidebar buttons

```html
<button class="sl" data-nav="follow"><i class="fa-brands fa-youtube"></i><span>Follow &amp; Earn</span></button>
<button class="sl" data-nav="fund" data-roles="creator,admin"><i class="fa-solid fa-hand-holding-dollar"></i><span>Fund Follows</span></button>
```

## 3. Two new pages

```html
<section id="page-follow" class="page hidden">
 <div class="ph"><h1>Follow &amp; Earn</h1><p>Connect Google, subscribe to a channel, then press Claim.</p></div>
 <div class="panel"><h3>1. Connect Google</h3><div id="googleMessage" class="message"></div><div id="googleStatus"></div></div>
 <div class="panel"><h3>2. Active campaigns</h3><p class="notice" id="holdNote"></p><div id="followList" class="cards"></div></div>
 <div class="panel"><h3>My claims</h3><div id="myClaims"></div></div>
</section>

<section id="page-fund" class="page hidden">
 <div class="ph"><h1>Fund Follows</h1><p>Pay viewers to subscribe to your YouTube channel.</p></div>
 <div class="panel"><h3>Fund a campaign</h3>
  <p class="notice">Minimum price per follow is 1 ETB and minimum budget is 100 ETB. An admin reviews the campaign and sets the viewer reward (50%-100% of your price). Only new subscribers are paid. Closing a campaign refunds what is left.</p>
  <div id="followMessage" class="message"></div>
  <form id="followEl">
   <div class="field"><label>Campaign title</label><input id="followTitle" required></div>
   <div class="field"><label>YouTube channel link (youtube.com/channel/UC... or youtube.com/@handle)</label><input id="followUrl" type="url" required></div>
   <div class="field"><label>Price per follow (ETB)</label><input id="followPrice" type="number" min="1" step="0.01" required></div>
   <div class="field"><label>Budget (ETB)</label><input id="followBudget" type="number" min="100" step="0.01" required></div>
   <button class="btn">Fund campaign</button>
  </form></div>
 <div class="panel"><h3>My funded campaigns</h3><div id="myFollow"></div></div>
</section>
```

## 4. Admin tab

```html
<button class="tab" data-tab="admin-follow">Follow campaigns</button>
```

```html
<div id="admin-follow" class="tc"><div class="panel"><div id="adminFollow"></div></div></div>
```

## 5. JavaScript

```js
notifications: loadNotes, follow: loadFollow, fund: loadFund
```

```js
/* ---------- paid follow campaigns ---------- */
const GMSG = {connected: "Google account connected.", denied: "You cancelled the Google sign-in.", invalid_state: "The sign-in link expired. Try again.", no_refresh_token: "Google did not grant lasting access. Remove this app from your Google account permissions and try again.", already_used: "This Google account is already linked to another user.", failed: "Could not connect Google. Try again."};

async function loadFollow() {
  try {
    const g = await api("/follow/google/status");
    $("googleStatus").innerHTML = g.connected
      ? `<p><span class="status approved">connected</span> since ${esc(fdate(g.connected_at))}</p><div class="row"><button class="btn light" data-act="gconnect">Reconnect</button></div>`
      : `<p class="notice">Connect the Google account you use on YouTube. Only your subscriptions are read.</p><button class="btn" data-act="gconnect">Connect Google</button>`;
  } catch (err) { $("googleStatus").innerHTML = empty(err.message); }
  try {
    const r = await api("/follow/campaigns");
    $("holdNote").textContent = `Subscribe on YouTube first, then press Claim. The reward is paid after ${r.hold_hours} hours if you are still subscribed. Subscriptions made before the campaign started do not count.`;
    $("followList").innerHTML = r.campaigns.length ? r.campaigns.map(c => `<div class="item"><h4>${esc(c.title)}</h4><p>${esc(c.platform)} - Reward <b>${money(c.viewer_reward)}</b></p><p><a href="${esc(c.profile_url)}" target="_blank" rel="noopener noreferrer">Open channel</a></p>${c.my_claim ? st(c.my_claim) : `<button class="btn" data-act="claim" data-id="${esc(c.id)}">Claim</button>`}</div>`).join("") : empty("No active follow campaigns right now.");
  } catch (err) { $("followList").innerHTML = empty(err.message); }
  try {
    const r = await api("/follow/my/claims");
    $("myClaims").innerHTML = table(["Campaign", "Reward", "Status", "Payable after", "Paid"], r.claims.map(x => [esc(x.follow_campaigns?.title || "-"), money(x.reward), st(x.status), esc(fdate(x.available_at)), esc(fdate(x.paid_at))]), "No claims yet.");
  } catch (err) { $("myClaims").innerHTML = empty(err.message); }
}

async function loadFund() {
  try {
    const r = await api("/follow/my/campaigns");
    $("myFollow").innerHTML = table(["Campaign", "Price/follow", "Viewer reward", "Budget left", "Claims", "Status", ""], r.campaigns.map(c => [esc(c.title), money(c.price_per_follow), c.viewer_reward == null ? "-" : money(c.viewer_reward), money(c.budget_remaining), `${c.claims.pending} pending / ${c.claims.paid} paid / ${c.claims.cancelled} cancelled`, st(c.status), c.status === "active" ? `<button class="btn danger" data-act="fclose" data-id="${esc(c.id)}">Close</button>` : ""]), "No funded campaigns yet.");
  } catch (err) { $("myFollow").innerHTML = empty(err.message); }
}

$("followEl").onsubmit = async e => {
  e.preventDefault(); clr("followMessage");
  try {
    const r = await api("/follow/campaigns", "POST", {platform: "youtube", title: $("followTitle").value.trim(), profile_url: $("followUrl").value.trim(), price_per_follow: Number($("followPrice").value), budget: Number($("followBudget").value)});
    e.target.reset(); msg("followMessage", r.message); loadFund();
  } catch (err) { msg("followMessage", err.message, "error"); }
};
```

```js
} else if (tab === "admin-follow") {
  const r = await api("/follow/admin/campaigns?status=pending_review");
  $("adminFollow").innerHTML = `<p class="notice">Viewer reward must be 50%-100% of the price per follow.</p>` + table(["Owner", "Campaign", "Price/follow", "Budget", "Viewer reward", ""], r.campaigns.map(c => [esc(String(c.owner_id || "-").slice(0, 8)), `${esc(c.title)}<br><a href="${esc(c.profile_url)}" target="_blank" rel="noopener noreferrer">channel</a>`, money(c.price_per_follow), money(c.budget_remaining), `<input class="rw" type="number" min="0" step="0.01" value="${esc(c.price_per_follow)}">`, `<button class="btn" data-act="fapprove" data-id="${esc(c.id)}">Approve</button> <button class="btn danger" data-act="freject" data-id="${esc(c.id)}">Reject</button>`]), "No campaigns waiting for review.");
```

```js
} else if (act === "gconnect") {
  const r = await api("/follow/google/connect"); location.href = r.url;
} else if (act === "claim") {
  b.disabled = true;
  try { const r = await api("/follow/campaigns/" + encodeURIComponent(id) + "/claim", "POST"); alert(r.message); }
  finally { loadFollow(); }
} else if (act === "fclose") {
  if (!confirm("Close this campaign and refund the remaining budget?")) return;
  const r = await api("/follow/campaigns/" + encodeURIComponent(id) + "/close", "POST");
  alert("Refunded " + money(r.refunded)); loadFund();
} else if (act === "fapprove") {
  const v = Number(b.closest("tr").querySelector("input.rw").value);
  if (!(v > 0)) { alert("Enter the viewer reward."); return; }
  if (!confirm("Approve with a viewer reward of " + money(v) + "?")) return;
  await api("/follow/admin/campaigns/" + encodeURIComponent(id) + "/approve", "POST", {viewer_reward: v}); loadAdminTab("admin-follow");
} else if (act === "freject") {
  if (!confirm("Reject this campaign?")) return;
  await api("/follow/admin/campaigns/" + encodeURIComponent(id) + "/reject", "POST"); loadAdminTab("admin-follow");
```

## 6. Return from Google

```js
try { const r = await api("/auth/me"); S.user = r.user; S.profile = r.profile; openApp(); } catch { endSession(); }
```

```js
try {
  const r = await api("/auth/me"); S.user = r.user; S.profile = r.profile; openApp();
  const g = new URLSearchParams(location.search).get("google");
  if (g) { history.replaceState(null, "", location.pathname); navigate("follow"); msg("googleMessage", GMSG[g] || ("Google: " + g), g === "connected" ? "ok" : "error"); }
} catch { endSession(); }
```