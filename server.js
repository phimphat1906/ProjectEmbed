// server.js
// SmartDoor Backend: Express + MongoDB + Discord + ESP32-CAM image upload
// ESM style (requires "type":"module" in package.json)

import express from "express";
import bodyParser from "body-parser";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { MongoClient } from "mongodb";
import axios from "axios";
import dotenv from "dotenv";
import multer from "multer";
import FormData from "form-data";
import fs from "fs";
import path from "path";
import os from "os";

dotenv.config();

const app = express();

// ---------- Security & Basics ----------
app.use(helmet());                            // basic security headers
app.use(cors({ origin: "*"}));               // ปรับ origin เป็นโดเมนของคุณในโปรดักชัน
app.use(bodyParser.json({ limit: "1mb" }));  // ESP32 payloads เล็กๆพอ
app.use(bodyParser.urlencoded({ extended: true }));

// Rate limit (กันยิงรัวๆจากอุปกรณ์ผิดพลาด)
const limiter = rateLimit({ windowMs: 60 * 1000, max: 120 }); // 120 req/min/IP
app.use(limiter);

// ---------- ENV ----------
const MONGO_URI = process.env.MONGO_URI || "";
const DB_NAME = process.env.DB_NAME || "SmartDoor";
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK || ""; // optional
const PORT = Number(process.env.PORT || 3000);

// ตรวจค่า MONGO_URI
if (!MONGO_URI) {
  console.error("❌ MONGO_URI not set in .env");
  process.exit(1);
}

// ---------- Mongo Client ----------
const client = new MongoClient(MONGO_URI); // ลบ options เก่า

// ...

// ===== IMAGE UPLOAD (ESP32-CAM) =====
// สร้างโฟลเดอร์ชั่วคราวไว้ก่อน
try { fs.mkdirSync("uploads", { recursive: true }); } catch {}

// ---------- Utilities ----------
const TZ = process.env.TZ_ID || "Asia/Bangkok";
function nowISO() {
  return new Date().toISOString();
}
function nowTH() {
  const s = new Intl.DateTimeFormat("sv-SE", {
    timeZone: TZ, // "Asia/Bangkok"
    hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).format(new Date()); // "2025-10-18 12:54:53"
  return s.replace(" ", "เวลา"); // ไทยไม่มี DST → +07:00 คงที่
}

// ✅ Healthcheck
app.get("/health", (_req, res) => {
  res.json({ ok: true, time: nowISO(), host: os.hostname() });
});

// ---------- Start main ----------
async function start() {
  await client.connect();
  console.log("✅ Connected to MongoDB");
  const db = client.db(DB_NAME);

  // ===== USERS =====
  // Upsert mapping { id:number, name:string, user?:string }
  app.post("/api/users", async (req, res) => {
    try {
      const { id, name, user } = req.body;
      if (typeof id !== "number" || !Number.isFinite(id) || !name) {
        return res.status(400).json({ ok: false, error: "id:number and name required" });
      }
      await db.collection("users").updateOne(
        { id },
        { $set: { id, name, user: user || "admin", updatedAt: nowISO() } },
        { upsert: true }
      );
      res.json({ ok: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // List users
  app.get("/api/users", async (_req, res) => {
    try {
      const users = await db.collection("users")
        .find({}, { projection: { _id: 0 } })
        .sort({ id: 1 })
        .toArray();
      res.json({ ok: true, users });
    } catch (err) {
      console.error(err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ===== FINGERPRINT LOGS =====
  // Insert event { id?, name?, user?, type?, status?, time? }
  app.post("/api/fingerprint", async (req, res) => {
    try {
      let { id, name, user, type, status, time } = req.body;

      // ถ้าไม่ได้ส่ง name มา พยายาม map จาก collection users
      if ((name === undefined || name === "" || name === null) && typeof id === "number" && id > 0) {
        const u = await db.collection("users").findOne({ id });
        if (u?.name) name = u.name;
      }

      const doc = {
        id: (typeof id === "number" && Number.isFinite(id)) ? id : -1,
        name: name || "Unknown",
        user: user || "ESP32",
        type: type || "fingerprint",
        status: status || "unknown",
        //time: time || nowISO(),
        time_th: nowTH(), 
        createdAt: nowISO(),
      };

      await db.collection("logs").insertOne(doc);

      // ส่งแจ้งเตือนไป Discord (ถ้ามี webhook)
      if (DISCORD_WEBHOOK) {
        const content =
`📢 มีคนมาค้าบ
🆔 ID: ${doc.id}
👤 Name: ${doc.name}
💻 User: ${doc.user}
🔹 Type: ${doc.type}
✅ Status: ${doc.status}
🕒 Time (TH):  ${doc.time_th}`;

        try {
          await axios.post(DISCORD_WEBHOOK, { content });
        } catch (e) {
          console.error("Discord send failed:", e?.message || e);
        }
      }

      res.json({ ok: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ===== IMAGE UPLOAD (ESP32-CAM) =====
  // เก็บไฟล์ชั่วคราวในโฟลเดอร์ uploads/ (อย่าลืม .gitignore)
  const upload = multer({
    dest: "uploads/",
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB พอสำหรับ JPEG
    fileFilter: (_req, file, cb) => {
      if (file.mimetype === "image/jpeg" || file.mimetype === "image/jpg") cb(null, true);
      else cb(new Error("Only JPEG is allowed"));
    },
  });

  // POST /api/image (multipart/form-data; field="photo")
  app.post("/api/image", upload.single("photo"), async (req, res) => {
    const file = req.file; // { path, mimetype, originalname, size }
    const { id, name, user, note, time } = req.body;
    if (!file) return res.status(400).json({ ok: false, error: "no file" });

    try {
      // 1) ส่งรูปขึ้น Discord (เป็นไฟล์แนบ) ถ้าตั้ง webhook
      let discordImageUrl = null;
      if (DISCORD_WEBHOOK) {
        const fd = new FormData();
        fd.append("content",
`📸 ESP32-CAM จับภาพได้
🆔 ID: ${id ?? "-"}
👤 Name: ${name ?? "-"}
💻 User: ${user ?? "ESP32-CAM"}
🕒 Time (TH):  ${nowTH()}
📝 Note: ${note ?? "-"}`);
        fd.append("file", fs.createReadStream(file.path), {
          filename: file.originalname || "snapshot.jpg",
          contentType: file.mimetype || "image/jpeg",
        });

        const discordResp = await axios.post(DISCORD_WEBHOOK, fd, {
          headers: fd.getHeaders(),
          maxContentLength: Infinity,
          maxBodyLength: Infinity,
        });

        // ดึง URL จากไฟล์แนบที่ Discord ตอบกลับ (หากมี)
        if (discordResp?.data?.attachments?.[0]?.url) {
          discordImageUrl = discordResp.data.attachments[0].url;
        }
      }

      // 2) บันทึก log ลง MongoDB
      const doc = {
        id: id ? Number(id) : -1,
        name: name || "Unknown",
        user: user || "ESP32-CAM",
        note: note || "",
        time_th: nowTH(), 
        mime: file.mimetype,
        originalname: file.originalname,
        size: file.size,
        local_path: file.path,      // ใช้แค่ชั่วคราว
        discord_url: discordImageUrl,
        type: "image",
        createdAt: nowISO(),
      };
      await db.collection("logs").insertOne(doc);

      // 3) ลบไฟล์ชั่วคราว (หากใช้ Discord เป็นที่เก็บ)
      try { fs.unlinkSync(file.path); } catch {}

      res.json({ ok: true, image_url: discordImageUrl });
    } catch (err) {
      console.error(err);
      // ลบไฟล์ชั่วคราวในกรณี error ด้วย
      try { if (file?.path) fs.unlinkSync(file.path); } catch {}
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ===== NOT FOUND =====
  app.use((_req, res) => res.status(404).json({ ok: false, error: "not found" }));

  // ===== START LISTEN =====
  app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
    console.log(`  - Health: http://localhost:${PORT}/health`);
  });
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
