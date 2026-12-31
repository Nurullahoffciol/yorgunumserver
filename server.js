const crypto = require("crypto");
const admin = require("firebase-admin");

const ALLOWED_TYPES = new Set(["orb", "star", "bell", "heart", "tear"]);

function getDb() {
  if (!admin.apps.length) {
    const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
    const databaseURL = (process.env.FIREBASE_DATABASE_URL || "").trim();

    if (!raw || !databaseURL) {
      throw new Error("FIREBASE_SERVICE_ACCOUNT veya FIREBASE_DATABASE_URL eksik.");
    }

    const serviceAccount = JSON.parse(raw);
    if (serviceAccount.private_key) {
      serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
    }

    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL,
    });
  }
  return admin.database();
}

function normalizeOrigin(url) {
  return (url || "").trim().replace(/\/+$/, "");
}

function safeCompare(a, b) {
  const bufA = Buffer.from(String(a || ""));
  const bufB = Buffer.from(String(b || ""));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function checkAccess(req, res) {
  const allowedList = (process.env.ALLOWED_ORIGIN || "")
    .split(",")
    .map(normalizeOrigin)
    .filter(Boolean);
  const secretKey = (process.env.API_SECRET_KEY || "").trim();

  if (!allowedList.length || !secretKey) {
    res.status(500).json({ error: "Sunucu güvenlik değişkenleri eksik." });
    return false;
  }

  const reqOrigin = normalizeOrigin(req.headers.origin);
  const reqReferer = (req.headers.referer || "").trim();

  const matchedOrigin = allowedList.find((origin) => origin === reqOrigin);
  const refererMatch = allowedList.some(
    (origin) => reqReferer === origin || reqReferer.startsWith(origin + "/")
  );

  res.setHeader("Access-Control-Allow-Origin", matchedOrigin || allowedList[0]);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-api-key");

  if (req.method === "OPTIONS") {
    if (reqOrigin && !matchedOrigin) {
      res.status(403).json({ error: "Yetkisiz alan adı." });
      return false;
    }
    res.status(204).end();
    return false;
  }

  if (!matchedOrigin && !refererMatch) {
    res.status(403).json({ error: "Bu siteden erişim yasak." });
    return false;
  }

  const clientKey = String(req.headers["x-api-key"] || "");
  if (!safeCompare(clientKey, secretKey)) {
    res.status(401).json({ error: "Geçersiz API anahtarı." });
    return false;
  }

  return true;
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body.trim()) return JSON.parse(req.body);
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => {
      if (!data.trim()) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function fallbackCoord(key) {
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) | 0;
  }
  const h1 = Math.abs(hash % 1000) / 1000;
  const h2 = Math.abs(((hash >> 8) ^ hash) % 1000) / 1000;
  return {
    rx: Number((h1 * 1.4 - 0.7).toFixed(3)),
    ry: Number((0.2 + h2 * 0.62).toFixed(3)),
  };
}

module.exports = async function handler(req, res) {
  const pathname = new URL(req.url, "http://localhost").pathname.replace(/\/+$/, "") || "/";

  // Ana linke girildiğinde direkt aktif yanıtı döner
  if (pathname === "/") {
    return res.status(200).json({ status: "MENEX Sunucu Aktif" });
  }

  if (!checkAccess(req, res)) return;

  try {
    const db = getDb();

    if (pathname === "/api/visit") {
      const visitorsRef = db.ref("stats/visitors");

      if (req.method === "GET") {
        const snap = await visitorsRef.once("value");
        return res.status(200).json({ visitors: Number(snap.val()) || 0 });
      }

      if (req.method === "POST") {
        const result = await visitorsRef.transaction((cur) => (Number(cur) || 0) + 1);
        return res.status(200).json({ visitors: Number(result.snapshot.val()) || 1 });
      }

      return res.status(405).json({ error: "Sadece GET ve POST desteklenir." });
    }

    if (pathname === "/api/ornaments") {
      const colRef = db.ref("ornaments");

      if (req.method === "GET") {
        const snap = await colRef.limitToLast(500).once("value");
        const rawObj = snap.val() || {};

        const ornaments = Object.entries(rawObj)
          .map(([id, d]) => {
            const data = d && typeof d === "object" ? d : {};
            const fb = fallbackCoord(id);
            return {
              id,
              name: String(data.name || "Anonim"),
              note: String(data.note || ""),
              date: String(data.date || ""),
              type: ALLOWED_TYPES.has(data.type) ? data.type : "orb",
              rx: typeof data.rx === "number" ? data.rx : fb.rx,
              ry: typeof data.ry === "number" ? data.ry : fb.ry,
              createdAt: typeof data.createdAt === "number" ? data.createdAt : 0,
            };
          })
          .sort((a, b) => a.createdAt - b.createdAt)
          .map(({ createdAt, ...rest }) => rest);

        return res.status(200).json({ ornaments });
      }

      if (req.method === "POST") {
        let body;
        try {
          body = await readBody(req);
        } catch {
          return res.status(400).json({ error: "Geçersiz JSON verisi." });
        }

        const name = String(body.name || "").trim().slice(0, 28);
        const note = String(body.note || "").trim().slice(0, 240);
        const date = String(body.date || "").trim().slice(0, 20);
        const type = ALLOWED_TYPES.has(body.type) ? body.type : "orb";

        const rawRx = Number(body.rx);
        const rawRy = Number(body.ry);
        const rx = Number.isFinite(rawRx) ? Math.max(-0.85, Math.min(0.85, rawRx)) : 0;
        const ry = Number.isFinite(rawRy) ? Math.max(0.14, Math.min(0.86, rawRy)) : 0.5;

        if (!name || !note) {
          return res.status(400).json({ error: "İsim ve not zorunludur." });
        }

        const newRef = colRef.push();
        await newRef.set({
          name,
          note,
          date,
          type,
          rx,
          ry,
          createdAt: admin.database.ServerValue.TIMESTAMP,
        });

        return res.status(201).json({
          ornament: { id: newRef.key, name, note, date, type, rx, ry },
        });
      }

      return res.status(405).json({ error: "Sadece GET ve POST desteklenir." });
    }

    return res.status(404).json({ error: "Endpoint bulunamadı." });
  } catch (err) {
    console.error("Sunucu hatası:", err);
    return res.status(500).json({ error: "Sunucu işlemi tamamlanamadı." });
  }
};
