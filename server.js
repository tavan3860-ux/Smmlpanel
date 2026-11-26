// Backend Suntik Sosmed + QRIS Midtrans. Node 18+, tanpa npm install.
const http = require("http"), fs = require("fs"), path = require("path"), crypto = require("crypto");

const SERVER_KEY = process.env.MIDTRANS_SERVER_KEY || "";
const IS_PROD = process.env.MIDTRANS_PROD === "true";
const ADMIN_KEY = process.env.ADMIN_KEY || "";
const ADMIN_WA = process.env.ADMIN_WA || "6281234567890";
const PORT = process.env.PORT || 3000;
const BASE = IS_PROD ? "https://api.midtrans.com" : "https://api.sandbox.midtrans.com";
const AUTH = "Basic " + Buffer.from(SERVER_KEY + ":").toString("base64");
const DB = path.join(__dirname, "orders.json");

// Harga per 1000. Ubah sesuai modal kamu. Harga dihitung di server, bukan dari browser.
const SERVICES = {
  TikTok: [
    { n: "Followers", p: 25000, min: 100, max: 10000, d: "Estimasi 1–24 jam" },
    { n: "Likes", p: 8000, min: 100, max: 20000, d: "Estimasi 0–6 jam" },
    { n: "Views", p: 2000, min: 1000, max: 100000, d: "Estimasi 0–3 jam" }
  ],
  Instagram: [
    { n: "Followers", p: 30000, min: 100, max: 10000, d: "Estimasi 1–24 jam" },
    { n: "Likes", p: 9000, min: 100, max: 20000, d: "Estimasi 0–6 jam" },
    { n: "Views Reels", p: 2500, min: 1000, max: 100000, d: "Estimasi 0–3 jam" }
  ],
  YouTube: [
    { n: "Views", p: 20000, min: 500, max: 50000, d: "Estimasi 1–24 jam" },
    { n: "Likes", p: 15000, min: 100, max: 10000, d: "Estimasi 1–12 jam" },
    { n: "Subscribers", p: 90000, min: 50, max: 5000, d: "Estimasi 1–48 jam" }
  ],
  Facebook: [
    { n: "Followers Page", p: 28000, min: 100, max: 10000, d: "Estimasi 1–24 jam" },
    { n: "Likes Postingan", p: 10000, min: 100, max: 10000, d: "Estimasi 0–12 jam" }
  ]
};

let orders = {};
try { orders = JSON.parse(fs.readFileSync(DB, "utf8")); } catch (e) {}
const save = () => { try { fs.writeFileSync(DB, JSON.stringify(orders)); } catch (e) {} };

const send = (res, code, obj) => {
  res.writeHead(code, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(obj));
};
const body = req => new Promise(r => {
  let s = "";
  req.on("data", c => { s += c; if (s.length > 1e5) req.destroy(); });
  req.on("end", () => { try { r(JSON.parse(s || "{}")); } catch (e) { r({}); } });
});

// Samakan status Midtrans -> status pesanan
function applyStatus(o, ts, fraud) {
  if (ts === "settlement" || (ts === "capture" && fraud === "accept")) o.status = "paid";
  else if (["expire", "cancel", "deny", "failure"].includes(ts)) o.status = "failed";
  if (o.status === "paid" && !o.paidAt) o.paidAt = new Date().toISOString();
  save();
}

async function createOrder(req, res) {
  if (!SERVER_KEY) return send(res, 500, { error: "Server key belum diisi" });
  const b = await body(req);
  const s = (SERVICES[b.platform] || [])[b.index];
  const qty = parseInt(b.qty, 10);
  let u; try { u = new URL(b.link); } catch (e) {}
  if (!s || !u || !/^https?:$/.test(u.protocol) || !(qty >= s.min && qty <= s.max))
    return send(res, 400, { error: "Data pesanan tidak valid" });

  const amount = Math.round(qty / 1000 * s.p);
  const id = "SS-" + Date.now() + "-" + crypto.randomBytes(2).toString("hex");
  const r = await fetch(BASE + "/v2/charge", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", Authorization: AUTH },
    body: JSON.stringify({
      payment_type: "qris",
      transaction_details: { order_id: id, gross_amount: amount },
      qris: { acquirer: "gopay" },
      custom_expiry: { expiry_duration: 15, unit: "minute" }
    })
  });
  const d = await r.json().catch(() => ({}));
  const qr = (d.actions || []).find(a => a.name === "generate-qr-code");
  if (!qr) return send(res, 502, { error: "Gagal membuat QRIS", detail: d.status_message || "" });

  orders[id] = {
    id, platform: b.platform, service: s.n, link: b.link, qty, amount,
    status: "pending", createdAt: new Date().toISOString()
  };
  save();
  send(res, 200, { id, amount, qr_url: qr.url, expires_in: 900 });
}

async function checkStatus(res, id) {
  const o = orders[id];
  if (!o) return send(res, 404, { error: "Pesanan tidak ditemukan" });
  if (o.status === "pending") {
    const r = await fetch(BASE + "/v2/" + encodeURIComponent(id) + "/status", {
      headers: { Accept: "application/json", Authorization: AUTH }
    });
    const d = await r.json().catch(() => ({}));
    if (d.transaction_status) applyStatus(o, d.transaction_status, d.fraud_status);
  }
  send(res, 200, { id, status: o.status, amount: o.amount });
}

async function notify(req, res) {
  const n = await body(req);
  const sig = crypto.createHash("sha512")
    .update(String(n.order_id) + n.status_code + n.gross_amount + SERVER_KEY).digest("hex");
  const o = orders[n.order_id];
  if (sig !== n.signature_key || !o) return send(res, 403, { error: "ditolak" });
  applyStatus(o, n.transaction_status, n.fraud_status);
  send(res, 200, { ok: true });
}

const MIME = { ".html": "text/html; charset=utf-8" };
http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  try {
    if (req.method === "OPTIONS") return send(res, 204, {});
    if (u.pathname === "/api/services") return send(res, 200, { wa: ADMIN_WA, services: SERVICES });
    if (u.pathname === "/api/order" && req.method === "POST") return await createOrder(req, res);
    if (u.pathname === "/api/status") return await checkStatus(res, u.searchParams.get("id"));
    if (u.pathname === "/api/notify" && req.method === "POST") return await notify(req, res);
    if (u.pathname === "/api/admin") {
      if (!ADMIN_KEY || u.searchParams.get("key") !== ADMIN_KEY) return send(res, 403, { error: "ditolak" });
      return send(res, 200, Object.values(orders).reverse());
    }
    const f = path.join(__dirname, "public", "index.html");
    res.writeHead(200, { "Content-Type": MIME[".html"] });
    fs.createReadStream(f).pipe(res);
  } catch (e) {
    send(res, 500, { error: "Terjadi kesalahan server" });
  }
}).listen(PORT, () => console.log("Jalan di port " + PORT + (IS_PROD ? " (PRODUCTION)" : " (SANDBOX)")));
