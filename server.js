import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, downloadMediaMessage } from "@whiskeysockets/baileys";
import express from "express";
import cors from "cors";
import FormData from "form-data";
import multer from "multer";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---- Railway: data dir persistente ----
const dataDir = process.env.DATA_DIR || __dirname;
const authDir = path.join(dataDir, "auth_info");
const mediaFolder = path.join(dataDir, "media");

// Garante que pastas existam
for (const dir of [authDir, mediaFolder]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log("[INIT] Pasta criada:", dir);
  }
}

const PORT = process.env.PORT || 3001;

const app = express();
app.use(cors());
app.use(express.json());

// Multer config for file uploads
const storage = multer.diskStorage({
  destination: mediaFolder,
  filename: (req, file, cb) => {
    const safeName = Buffer.from(file.originalname, "latin1").toString("utf8").replace(/[^a-zA-Z0-9._-]/g, "_");
    cb(null, Date.now() + "_" + safeName);
  },
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });

let sock = null;
let connectionState = "disconnected";
let currentQR = null;
let currentPairingCode = null;
let connectedPhone = null;
let messageQueue = [];
let isProcessing = false;

// ---- Auto-reply AI ----
let autoReplyConfig = {
  enabled: false,
  apiKey: "",
  systemPrompt: "Voc\u00ea \u00e9 um assistente virtual da WZCobran\u00e7a. Responda de forma educada e profissional.\n\nQuando relevante, voc\u00ea pode solicitar o envio de m\u00eddias usando:\n[IMG:nome-arquivo.jpg] para enviar uma imagem\n[VID:nome-arquivo.mp4] para enviar um v\u00eddeo\nColoque o comando em uma linha separada.",
};

// ---- WhatsApp Connection ----

async function startWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      currentQR = qr;
      currentPairingCode = null;
      connectionState = "qr";
    }

    if (connection === "open") {
      connectionState = "connected";
      currentQR = null;
      currentPairingCode = null;
      connectedPhone = sock.user?.id?.split(":")[0] || null;
      processQueue();
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        connectionState = "disconnected";
        currentQR = null;
        currentPairingCode = null;
        connectedPhone = null;
      } else {
        connectionState = "connecting";
        startWhatsApp();
      }
    }
  });

  // ---- AI Auto-Reply: Listen for incoming messages ----
  sock.ev.on("messages.upsert", async ({ messages }) => {
    if (!autoReplyConfig.enabled || !autoReplyConfig.apiKey) return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;
      if (!msg.message) continue;

      const userJid = msg.key.remoteJid;

      // ---- AUDIO: transcribe with Whisper ----
      if (msg.message.audioMessage) {
        console.log("\n[AUDIO RECEBIDO] De:", userJid);
        try {
          const audioBuffer = await downloadMediaMessage(msg, "buffer", {});
          console.log("[AUDIO] Tamanho:", (audioBuffer.length / 1024).toFixed(1), "KB");

          const form = new FormData();
          form.append("file", audioBuffer, { filename: "audio.ogg", contentType: "audio/ogg" });
          form.append("model", "whisper-1");
          form.append("language", "pt");

          const whisperRes = await fetch("https://api.openai.com/v1/audio/transcriptions", {
            method: "POST",
            headers: {
              "Authorization": "Bearer " + autoReplyConfig.apiKey,
              ...form.getHeaders(),
            },
            body: form,
          });

          if (!whisperRes.ok) {
            const errText = await whisperRes.text();
            console.error("[WHISPER ERRO]:", whisperRes.status, errText);
            continue;
          }

          const whisperData = await whisperRes.json();
          const transcribed = whisperData.text || "";
          console.log("[WHISPER TRANSCREVEU]:", transcribed);

          if (transcribed.trim()) {
            const aiResponse = await callOpenAI("[O cliente enviou um \u00e1udio dizendo]: " + transcribed);
            await processAiResponse(userJid, aiResponse);
          }
        } catch (err) {
          console.error("[ERRO AUDIO]:", err.message);
        }
        continue;
      }

      // ---- TEXT: get text content ----
      const textContent =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.imageMessage?.caption ||
        msg.message.videoMessage?.caption ||
        "";

      if (!textContent || textContent.trim().length === 0) continue;

      console.log("\n[MENSAGEM RECEBIDA] De:", userJid, "| Texto:", textContent.substring(0, 80));

      try {
        const aiResponse = await callOpenAI(textContent);
        await processAiResponse(userJid, aiResponse);
      } catch (err) {
        console.error("[ERRO IA]:", err.message);
      }
    }
  });
}

// ---- OpenAI GPT Call ----
async function callOpenAI(userMessage) {
  const response = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + autoReplyConfig.apiKey,
    },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: autoReplyConfig.systemPrompt },
        { role: "user", content: userMessage },
      ],
      max_tokens: 500,
      temperature: 0.7,
    }),
  });

  if (!response.ok) {
    const errBody = await response.text();
    throw new Error("OpenAI API error " + response.status + ": " + errBody);
  }

  const data = await response.json();
  return data.choices?.[0]?.message?.content || "";
}

// ---- Process AI response (handles media commands) ----
async function processAiResponse(userJid, response) {
  if (!response || !response.trim()) return;

  const imgMatch = response.match(/\[IMG:([^\]]+)\]/);
  const vidMatch = response.match(/\[VID:([^\]]+)\]/);

  // ---- Send IMAGE ----
  if (imgMatch) {
    const fileName = imgMatch[1].trim();
    const imgPath = path.join(mediaFolder, fileName);
    if (fs.existsSync(imgPath)) {
      let caption = response.replace(imgMatch[0], "").trim();
      if (!caption) caption = undefined;
      await sock.sendMessage(userJid, {
        image: { url: imgPath },
        caption: caption,
      });
      console.log("[IA ENVIOU IMAGEM]:", fileName);
      return;
    } else {
      console.log("[IA] Imagem n\u00e3o encontrada:", fileName);
      const cleanText = response.replace(imgMatch[0], "(imagem n\u00e3o dispon\u00edvel)").trim();
      await sock.sendMessage(userJid, { text: cleanText });
      return;
    }
  }

  // ---- Send VIDEO ----
  if (vidMatch) {
    const fileName = vidMatch[1].trim();
    const vidPath = path.join(mediaFolder, fileName);
    if (fs.existsSync(vidPath)) {
      let caption = response.replace(vidMatch[0], "").trim();
      if (!caption) caption = undefined;
      await sock.sendMessage(userJid, {
        video: { url: vidPath },
        caption: caption,
      });
      console.log("[IA ENVIOU VIDEO]:", fileName);
      return;
    } else {
      console.log("[IA] V\u00eddeo n\u00e3o encontrado:", fileName);
      const cleanText = response.replace(vidMatch[0], "(v\u00eddeo n\u00e3o dispon\u00edvel)").trim();
      await sock.sendMessage(userJid, { text: cleanText });
      return;
    }
  }

  // ---- Plain text ----
  await sock.sendMessage(userJid, { text: response });
  console.log("[IA RESPONDEU]:", response.substring(0, 80));
}

// ---- Message Queue ----

async function processQueue() {
  if (isProcessing || messageQueue.length === 0) return;
  isProcessing = true;

  while (messageQueue.length > 0) {
    const msg = messageQueue.shift();
    try {
      const jid = msg.phone + "@s.whatsapp.net";
      await sock.sendMessage(jid, { text: msg.text });
      await delay(30000 + Math.random() * 30000);
    } catch (err) {
      console.error("Erro ao enviar:", err.message);
    }
  }

  isProcessing = false;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---- API Endpoints ----

// Health check pro Railway monitorar
app.get("/", (req, res) => {
  res.json({
    ok: true,
    uptime: process.uptime(),
    whatsapp: connectionState,
    phone: connectedPhone,
    queue: messageQueue.length,
    aiEnabled: autoReplyConfig.enabled,
  });
});

app.get("/api/status", (req, res) => {
  res.json({
    status: connectionState,
    qrCode: currentQR,
    pairingCode: currentPairingCode,
    phoneNumber: connectedPhone,
    queueSize: messageQueue.length,
  });
});

app.post("/api/connect", async (req, res) => {
  if (connectionState === "connected") {
    return res.json({ status: "connected", phoneNumber: connectedPhone });
  }
  connectionState = "connecting";
  currentQR = null;
  currentPairingCode = null;
  startWhatsApp();

  let attempts = 0;
  while (attempts < 20) {
    await delay(1000);
    if (currentQR || currentPairingCode || connectionState === "connected") break;
    attempts++;
  }

  res.json({
    status: connectionState,
    qrCode: currentQR,
    pairingCode: currentPairingCode,
    phoneNumber: connectedPhone,
  });
});

app.post("/api/pair", async (req, res) => {
  const { phoneNumber } = req.body;
  if (!phoneNumber) {
    return res.status(400).json({ error: "Numero de telefone obrigatorio" });
  }

  if (!sock) {
    connectionState = "connecting";
    currentQR = null;
    currentPairingCode = null;
    startWhatsApp();
    await delay(3000);
  }

  if (!sock) {
    return res.status(500).json({ error: "Falha ao criar conexao" });
  }

  try {
    const code = await sock.requestPairingCode(phoneNumber);
    currentPairingCode = code;
    currentQR = null;
    connectionState = "pairing";
    res.json({ status: "pairing", pairingCode: code });
  } catch (err) {
    res.status(500).json({ error: "Falha ao gerar codigo: " + err.message });
  }
});

app.post("/api/disconnect", async (req, res) => {
  if (sock) {
    try { await sock.logout(); } catch {}
    sock = null;
  }
  connectionState = "disconnected";
  currentQR = null;
  currentPairingCode = null;
  connectedPhone = null;
  messageQueue = [];
  res.json({ status: "disconnected" });
});

app.post("/api/send", (req, res) => {
  const { phone, text } = req.body;
  if (!phone || !text) {
    return res.status(400).json({ error: "phone e text obrigatorios" });
  }
  if (connectionState !== "connected") {
    return res.status(400).json({ error: "WhatsApp nao conectado" });
  }
  messageQueue.push({ phone, text });
  processQueue();
  res.json({ success: true, queueSize: messageQueue.length });
});

// ---- Auto-Reply AI Endpoints ----

app.get("/api/auto-reply/status", (req, res) => {
  res.json({
    enabled: autoReplyConfig.enabled,
    systemPrompt: autoReplyConfig.systemPrompt,
    hasApiKey: !!autoReplyConfig.apiKey,
  });
});

app.post("/api/auto-reply/config", (req, res) => {
  const { enabled, apiKey, systemPrompt } = req.body;
  if (apiKey !== undefined) autoReplyConfig.apiKey = apiKey;
  if (systemPrompt !== undefined) autoReplyConfig.systemPrompt = systemPrompt;
  if (enabled !== undefined) autoReplyConfig.enabled = enabled;

  console.log("\n[CONFIG AUTO-REPLY] Ativo:", autoReplyConfig.enabled, "| Tem chave:", !!autoReplyConfig.apiKey);

  res.json({ success: true, enabled: autoReplyConfig.enabled, hasApiKey: !!autoReplyConfig.apiKey });
});

// ---- Media Management Endpoints ----

app.get("/api/media/list", (req, res) => {
  try {
    const files = fs.readdirSync(mediaFolder).map((name) => {
      const filePath = path.join(mediaFolder, name);
      const stat = fs.statSync(filePath);
      const ext = path.extname(name).toLowerCase();
      let type = "file";
      if ([".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp"].includes(ext)) type = "image";
      else if ([".mp4", ".mov", ".avi", ".mkv", ".webm"].includes(ext)) type = "video";
      return {
        name,
        type,
        size: stat.size,
        sizeFormatted: formatSize(stat.size),
        modifiedAt: stat.mtime.toISOString(),
      };
    }).sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    res.json({ files });
  } catch (err) {
    res.status(500).json({ error: "Erro ao listar arquivos: " + err.message });
  }
});

app.post("/api/media/upload", upload.single("file"), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "Nenhum arquivo enviado" });
  }
  console.log("[MEDIA UPLOAD]:", req.file.originalname, "->", req.file.filename);
  res.json({
    success: true,
    file: {
      name: req.file.filename,
      originalName: req.file.originalname,
      size: req.file.size,
      sizeFormatted: formatSize(req.file.size),
    },
  });
});

app.delete("/api/media/:filename", (req, res) => {
  const fileName = req.params.filename;
  if (fileName.includes("..") || fileName.includes("/") || fileName.includes("\\")) {
    return res.status(400).json({ error: "Nome de arquivo inv\u00e1lido" });
  }
  const filePath = path.join(mediaFolder, fileName);
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: "Arquivo n\u00e3o encontrado" });
  }
  try {
    fs.unlinkSync(filePath);
    console.log("[MEDIA DELETE]:", fileName);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: "Erro ao deletar: " + err.message });
  }
});

function formatSize(bytes) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / 1048576).toFixed(1) + " MB";
}

// ---- Health check extra pra Railway ----
app.get("/health", (req, res) => {
  res.status(connectionState === "connected" ? 200 : 200).json({
    status: "ok",
    connection: connectionState,
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("====================================");
  console.log("  Servidor WhatsApp rodando!");
  console.log("  Porta: " + PORT);
  console.log("  Dados: " + dataDir);
  console.log("  Auto-resposta IA: " + (autoReplyConfig.enabled ? "ATIVADA" : "desativada"));
  console.log("  Pasta m\u00eddias: " + mediaFolder);
  console.log("====================================");
});
