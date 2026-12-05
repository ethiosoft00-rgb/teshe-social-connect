// Applies follow-screens-patch.md to public/index.html (makes index.backup.html first).
// Usage:  node apply-follow-patch.cjs [path/to/index.html]
const fs = require("fs");
const file = process.argv[2] || "public/index.html";
const patch = fs.readFileSync(__dirname + "/follow-screens-patch.md", "utf8");
const blocks = [...patch.matchAll(/```[a-z]*\r?\n([\s\S]*?)```/g)].map(m => m[1].replace(/\r?\n$/, ""));
if (blocks.length !== 11) { console.error("Patch file looks wrong: found " + blocks.length + " code blocks, expected 11."); process.exit(1); }
let html = fs.readFileSync(file, "utf8");
if (html.includes('id="page-follow"')) { console.error("Already patched. Nothing changed."); process.exit(1); }

function once(anchor) {
  const n = html.split(anchor).length - 1;
  if (n !== 1) { console.error(`Anchor found ${n} times (need 1): ${anchor.slice(0, 70)}`); process.exit(1); }
}
const before = (anchor, add) => { once(anchor); html = html.replace(anchor, () => add + "\n" + anchor); };
const after  = (anchor, add) => { once(anchor); html = html.replace(anchor, () => anchor + "\n" + add); };
const swap   = (anchor, add) => { once(anchor); html = html.replace(anchor, () => add); };

const [css, side, pages, tabBtn, tabBox, load, js, adminJs, clickJs, oldStart, newStart] = blocks;
before("@media(max-width:800px){.sidebar{width:68px}", css);
after('<button class="sl" data-nav="campaigns"><i class="fa-solid fa-bullhorn"></i><span>Campaigns</span></button>', side);
before('<section id="page-apply" class="page hidden">', pages);
after('<button class="tab" data-tab="admin-campaigns">Campaigns</button>', tabBtn);
after('<div id="admin-campaigns" class="tc"><div class="panel"><div id="adminCampaigns"></div></div></div>', tabBox);
swap("notifications: loadNotes", load);
before("/* ---------- admin ---------- */", js);
before('} else if (tab === "admin-analytics") {', adminJs);
before('} else if (act === "camp") {', clickJs);
swap(oldStart.trim(), newStart.trim());

fs.copyFileSync(file, file.replace(/index\.html$/, "index.patch-backup.html"));
fs.writeFileSync(file, html);
console.log("Done. Backup saved as index.patch-backup.html. Just refresh the browser.");