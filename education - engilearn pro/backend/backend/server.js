const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const compression = require("compression");
const rateLimit = require("express-rate-limit");
const cookieParser = require("cookie-parser");
const crypto = require("crypto");
const os = require("os");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const PDFDocument = require("pdfkit");
const mongoose = require("mongoose");
const { connectDB, isMongoReady } = require("./config/db");
const transporter = require("./config/mailer");
const AppData = require("./models/AppData");
const { datasetStatus, importPyqDataset } = require("./services/pyq-library");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
const PORT = process.env.PORT || 5000;
let httpServer = null;
let productionDbReadyPromise = null;
let productionDbHydrated = false;
const JWT_SECRET = process.env.JWT_SECRET || "engilearn-local-secret";
const REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET || `${JWT_SECRET}-refresh`;
const ACCESS_TOKEN_EXPIRES_IN = process.env.ACCESS_TOKEN_EXPIRES_IN || "15m";

function cleanEnvSecret(value) {
    return String(value || "").trim().replace(/^[\'\"]|[\'\"]$/g, "").trim();
}

function razorpayKeyId() {
    return cleanEnvSecret(process.env.RAZORPAY_KEY_ID);
}

function razorpayKeySecret() {
    return cleanEnvSecret(process.env.RAZORPAY_KEY_SECRET);
}

function razorpayBasicAuthHeader() {
    return `Basic ${Buffer.from(`${razorpayKeyId()}:${razorpayKeySecret()}`).toString("base64")}`;
}

function normalizeRazorpayError(error, fallback = "Could not create secure payment order") {
    const message = String(error?.message || fallback).trim();
    if (/authentication failed/i.test(message)) {
        return "Razorpay authentication failed. Add the correct Live Key ID and Live Secret in backend environment settings, then restart/redeploy the backend.";
    }
    return message || fallback;
}
const REFRESH_TOKEN_EXPIRES_DAYS = Number(process.env.REFRESH_TOKEN_EXPIRES_DAYS || 7);
const OTP_EXPIRES_MINUTES = Number(process.env.OTP_EXPIRES_MINUTES || 5);
function otpExpiresMinutes() {
    const minutes = Number(OTP_EXPIRES_MINUTES);
    return Number.isFinite(minutes) && minutes > 0 ? minutes : 5;
}
const OTP_MAX_ATTEMPTS = Number(process.env.OTP_MAX_ATTEMPTS || 5);
const OTP_MAX_RESENDS = Number(process.env.OTP_MAX_RESENDS || 3);
const OTP_RESEND_COOLDOWN_SECONDS = Number(process.env.OTP_RESEND_COOLDOWN_SECONDS || 60);
const EMAIL_PROVIDER = String(process.env.EMAIL_PROVIDER || "mock").toLowerCase();
const SMS_PROVIDER = String(process.env.SMS_PROVIDER || "mock").toLowerCase();
const LOGIN_LOCK_ATTEMPTS = Number(process.env.LOGIN_LOCK_ATTEMPTS || 5);
const LOGIN_LOCK_MINUTES = Number(process.env.LOGIN_LOCK_MINUTES || 15);
const REQUIRE_MONGO = String(process.env.REQUIRE_MONGO || "").toLowerCase() === "true"
    || process.env.VERCEL === "1"
    || process.env.NODE_ENV === "production";
const API_RATE_LIMIT_WINDOW_MS = Number(process.env.API_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000);
const API_RATE_LIMIT_MAX = Number(process.env.API_RATE_LIMIT_MAX || 10000);
const AUTH_RATE_LIMIT_WINDOW_MS = Number(process.env.AUTH_RATE_LIMIT_WINDOW_MS || 15 * 60 * 1000);
const AUTH_RATE_LIMIT_MAX = Number(process.env.AUTH_RATE_LIMIT_MAX || 500);
const COOKIE_NAME = "engilearn_refresh";
const IS_SERVERLESS_RUNTIME = process.env.VERCEL === "1";
const CONFIGURED_DATA_DIR = String(process.env.ENGILEARN_DATA_DIR || "").trim();
const DATA_DIR = CONFIGURED_DATA_DIR
    ? path.resolve(CONFIGURED_DATA_DIR)
    : IS_SERVERLESS_RUNTIME ? path.join(os.tmpdir(), "engilearn-data") : path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "db.json");
const FRONTEND_DIR = path.resolve(__dirname, "..", "..", "frontend");
const UPLOAD_DIR = path.join(DATA_DIR, "uploads");
function hasPyqLibrary(candidate) {
    return Boolean(candidate)
        && fs.existsSync(candidate)
        && (fs.existsSync(path.join(candidate, "pyq-index.csv")) || fs.existsSync(path.join(candidate, "all-files")));
}

function discoverPyqLibraryDir(configuredPath) {
    const candidates = [
        configuredPath,
        path.join(FRONTEND_DIR, "pyq-files"),
        path.join(process.cwd(), "btech-all-branches-pyq")
    ].filter(Boolean);
    const oneDriveRoot = path.join(os.homedir(), "OneDrive");
    if (fs.existsSync(oneDriveRoot)) {
        candidates.push(path.join(oneDriveRoot, "New project", "btech-all-branches-pyq"));
        try {
            for (const entry of fs.readdirSync(oneDriveRoot, { withFileTypes: true })) {
                if (entry.isDirectory()) {
                    candidates.push(path.join(oneDriveRoot, entry.name, "New project", "btech-all-branches-pyq"));
                }
            }
        } catch (error) {
            // Ignore discovery errors; the configured path or frontend fallback may still be valid.
        }
    }
    const existing = candidates.map((candidate) => path.resolve(candidate)).find(hasPyqLibrary);
    return existing || path.resolve(configuredPath || path.join(FRONTEND_DIR, "pyq-files"));
}

const PYQ_LIBRARY_DIR = discoverPyqLibraryDir(process.env.PYQ_LIBRARY_DIR);
function setStaticCacheHeaders(res, filePath) {
    if (/\.(?:css|js|mjs|png|jpg|jpeg|webp|gif|svg|ico|woff2?|ttf|json|csv|pdf)$/i.test(filePath)) {
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable, stale-while-revalidate=604800");
        res.setHeader("X-Static-Cache", "hit-ready");
        return;
    }
    if (/\.html?$/i.test(filePath)) {
        res.setHeader("Cache-Control", "no-cache");
    }
}

const STATIC_CACHE_OPTIONS = {
    etag: true,
    lastModified: true,
    setHeaders: setStaticCacheHeaders
};
const MONGO_SNAPSHOT_KEY = "engilearn-main-db";
let otpChallengeIndexPromise = null;
let mongoWritePending = false;
let mongoQueuedDb = null;
let authDbReadyPromise = null;
let lastAuthDbRefreshAt = 0;
const AUTH_DB_REFRESH_TTL_MS = Math.max(5000, Math.min(60000, Number(process.env.AUTH_DB_REFRESH_TTL_MS || 15000)));
const AUTH_BACKUP_REDIS_URL = String(process.env.UPSTASH_REDIS_REST_URL || "").trim().replace(/\/+$/, "");
const AUTH_BACKUP_REDIS_TOKEN = String(process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
const AUTH_BACKUP_PREFIX = String(process.env.AUTH_BACKUP_PREFIX || "engilearn:auth:user:");
const SUPABASE_URL = String(process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
const SUPABASE_SECRET_KEY = String(process.env.SUPABASE_SECRET_KEY || "").trim();
const SUPABASE_KV_TABLE = String(process.env.SUPABASE_KV_TABLE || process.env.SUPABASE_AUTH_BACKUP_TABLE || "engilearn_kv").trim();
const SUPABASE_AUTH_SNAPSHOT_KEY = String(process.env.SUPABASE_AUTH_SNAPSHOT_KEY || `${AUTH_BACKUP_PREFIX}snapshot`).trim();
let supabaseBackupDisabledReason = "";
function authBackupEnabled() {
    return Boolean(AUTH_BACKUP_REDIS_URL && AUTH_BACKUP_REDIS_TOKEN && typeof fetch === "function");
}
function supabaseAuthBackupEnabled() {
    return Boolean(SUPABASE_URL && SUPABASE_SECRET_KEY && SUPABASE_KV_TABLE && typeof fetch === "function" && !supabaseBackupDisabledReason);
}
function durableAuthBackupEnabled() {
    return authBackupEnabled() || supabaseAuthBackupEnabled();
}
function disableSupabaseAuthBackup(reason) {
    if (!supabaseBackupDisabledReason) {
        supabaseBackupDisabledReason = reason || "Supabase auth backup unavailable";
        console.warn(`[auth:supabase] ${supabaseBackupDisabledReason}`);
    }
}
const AUTH_DATA_COLLECTIONS = [
    "users",
    "students",
    "teachers",
    "admins",
    "sessions",
    "tokenBlacklist",
    "signupRequests",
    "passwordResetRequests",
    "adminLogs"
];
const DATA_COLLECTIONS = [
    "users",
    "students",
    "teachers",
    "admins",
    "content",
    "syllabus",
    "notes",
    "subjects",
    "lectures",
    "assignments",
    "submissions",
    "liveClasses",
    "watchHistory",
    "bookmarks",
    "attendance",
    "marks",
    "sessions",
    "tokenBlacklist",
    "signupRequests",
    "passwordResetRequests",
    "adminLogs",
    "courses",
    "exams",
    "payments",
    "notifications",
    "aiTools",
    "contacts",
    "visits"
];
// Account mirrors are append/update only. Account removal is handled as an
// explicit archive operation so a stale serverless snapshot cannot prune users.
const PRESERVED_ACCOUNT_COLLECTIONS = new Set(["users", "students", "teachers", "admins", "payments"]);
// Keep the production site origins allowed even when CORS_ORIGINS is set in
// the hosting environment. Previously that variable replaced the defaults,
// which caused requests from the custom domain to fail with "Origin not allowed".
const allowedOrigins = new Set([
    "https://www.engilearn-edu.online",
    "https://engilearn-edu.online",
    "https://engilearn-edu.vercel.app",
    "http://localhost:5089",
    "http://127.0.0.1:5089",
    ...(process.env.CORS_ORIGINS || "").split(",")
].map((origin) => origin.trim().replace(/\/$/, "").toLowerCase()).filter(Boolean));

function isAllowedCorsOrigin(origin) {
    if (!origin) return true;

    try {
        const parsedOrigin = new URL(origin);
        if (allowedOrigins.has(parsedOrigin.origin.toLowerCase())) return true;
        const { hostname } = parsedOrigin;
        return ["localhost", "127.0.0.1", "::1"].includes(hostname)
            || /\.devtunnels\.ms$/i.test(hostname)
            || /\.vercel\.app$/i.test(hostname);
    } catch (error) {
        return false;
    }
}

async function hydrateProductionDbIfReady() {
    if (!isMongoReady()) return false;
    if (!productionDbHydrated) {
        await hydrateDbFromMongo();
        productionDbHydrated = true;
    }
    return true;
}

async function ensureProductionDatabase() {
    const productionRuntime = process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
    if (!productionRuntime) return true;

    if (isMongoReady()) {
        return hydrateProductionDbIfReady();
    }

    if (!productionDbReadyPromise) {
        productionDbReadyPromise = connectDB()
            .then(async (connected) => {
                if (connected) {
                    await hydrateProductionDbIfReady();
                }
                return connected;
            })
            .finally(() => {
                if (!isMongoReady()) productionDbReadyPromise = null;
            });
    }

    return productionDbReadyPromise;
}

async function ensureAuthDatabase() {
    const productionRuntime = process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
    if (!productionRuntime) return true;
    // Authentication only needs the projected account snapshot. Hydrating the
    // full site snapshot here loads large public-content datasets before the
    // login handler can even validate its request.
    if (isMongoReady()) return true;
    if (!authDbReadyPromise) {
        authDbReadyPromise = connectDB().finally(() => {
            if (!isMongoReady()) authDbReadyPromise = null;
        });
    }
    return authDbReadyPromise;
}


async function readAuthDb(routeName = "auth", { forceRefresh = false } = {}) {
    const ready = await ensureAuthDatabase();
    if (REQUIRE_MONGO && !ready && !isMongoReady() && !durableAuthBackupEnabled()) {
        const error = new Error("EngiLearn account database is starting. Please try again in a few seconds.");
        error.statusCode = 503;
        error.routeName = routeName;
        throw error;
    }

    const db = readDb();
    ensureCollections(db);
    // OTPs are stored on the durable user record. A warm serverless instance
    // can hold an older account snapshot than the instance that sent the OTP,
    // so verification must bypass the short auth cache and read the latest OTP.
    if (!forceRefresh && (db.users || []).length && Date.now() - lastAuthDbRefreshAt < AUTH_DB_REFRESH_TTL_MS) {
        db.__authOnly = true;
        return db;
    }
    if (isMongoReady()) {
        try {
            const mongoAuthDb = await readMongoAdminUsersDb({ includeSupabaseBackup: false });
            // MongoDB is the primary durable account store. Do not delay every
            // authentication request with a full Supabase backup download.
            // The backup is read below only when Mongo has no usable accounts.
            if (mongoAuthDb && (mongoAuthDb.users || []).length) {
                lastAuthDbRefreshAt = Date.now();
                mongoAuthDb.__authOnly = true;
                return mongoAuthDb;
            }
        } catch (error) {
            console.error(`[auth:${routeName}] Mongo account refresh failed:`, error.message);
            if (IS_PRODUCTION_RUNTIME || REQUIRE_MONGO) {
                if (!durableAuthBackupEnabled()) {
                    const dbError = new Error("EngiLearn account database is temporarily unavailable. Please try again.");
                    dbError.statusCode = 503;
                    dbError.routeName = routeName;
                    throw dbError;
                }
                console.warn(`[auth:${routeName}] Mongo account refresh failed; using auth backup fallback when available.`);
            }
        }
    }

    ensureCollections(db);
    const snapshot = await readSupabaseAuthSnapshot(routeName);
    if (snapshot) mergeAuthSnapshotIntoDb(db, snapshot);
    return db;
}
function cleanConfiguredDefault(value, fallback) {
    const raw = String(value ?? "").trim();
    const unquoted = raw.replace(/^['"]+|['"]+$/g, "").trim();
    if (!unquoted || unquoted === "" || unquoted === "''" || /^undefined|null$/i.test(unquoted)) return fallback;
    return unquoted;
}
const DEFAULT_ADMINS = [
    {
        name: "Main Admin",
        email: cleanConfiguredDefault(process.env.ADMIN001_EMAIL, "ankitboss9691@gmail.com"),
        mobile: cleanConfiguredDefault(process.env.ADMIN001_MOBILE, "9691044918"),
        adminId: "ADMIN001",
        adminType: "main",
        department: "Full Website Control",
        designation: "Main Administrator",
        permissions: "Full access: website visibility, all admins, users, academic tools, content, AI tools, settings, and logs"
    },
    {
        name: "Academic Admin",
        email: cleanConfiguredDefault(process.env.ADMIN002_EMAIL, "engilearn.edu@gmail.com"),
        mobile: cleanConfiguredDefault(process.env.ADMIN002_MOBILE, "9691044918"),
        adminId: "ADMIN002",
        adminType: "academic",
        department: "Academic Operations",
        designation: "Academic Administrator",
        permissions: "Academic access: students, teachers, subjects, RGPV PYQ library, assignments, live classes, requests, and academic logs"
    },
    {
        name: "Content Admin",
        email: cleanConfiguredDefault(process.env.ADMIN003_EMAIL, "codexwithme0@gmail.com"),
        mobile: cleanConfiguredDefault(process.env.ADMIN003_MOBILE, "9691044918"),
        adminId: "ADMIN003",
        adminType: "content",
        department: "Content Operations",
        designation: "Content Administrator",
        permissions: "Content access: lectures, video content, notes, prompts, AI tools, RGPV PYQ uploads, and content logs"
    }
];
const DEFAULT_ADMIN_PASSWORDS = [];

const DEFAULT_ADMIN_IDS = new Set(DEFAULT_ADMINS.map((admin) => admin.adminId.toLowerCase()));
const DEFAULT_ADMIN_EMAILS = new Set(DEFAULT_ADMINS.map((admin) => admin.email.toLowerCase()));
const KNOWN_DEFAULT_ADMIN_LOOKUP = [
    // Keep the historical email spelling as a login alias. The canonical
    // account email remains ADMIN001_EMAIL, so both spellings resolve to the
    // same durable MongoDB user instead of creating or losing an account.
    { adminId: "ADMIN001", identifiers: ["ankitboss9691@gmail.com", "ankitbossy9691@gmail.com", "9691044918", "919691044918", "+919691044918", "ADMIN001"] },
    { adminId: "ADMIN002", identifiers: ["engilearn.edu@gmail.com", "ADMIN002"] },
    { adminId: "ADMIN003", identifiers: ["codexwithme0@gmail.com", "ADMIN003"] }
];
let dbCache = null;
let dbCacheMtimeMs = 0;
let publicContentPayloadCache = "";
let publicContentPayloadMtimeMs = 0;
const AI_TOOL_ORDER = [
    "ChatGPT",
    "Gemini",
    "Grok",
    "DeepSeek",
    "Claude",
    "Perplexity",
    "GitHub Copilot",
    "Codeium",
    "Replit AI",
    "LeetCode",
    "Java Compiler",
    "Tabnine",
    "QuillBot",
    "Ollama",
    "Phind",
    "All Compiler",
    "Overleaf",
    "Draw.io",
    "Wolfram Alpha",
    "Symbolab",
    "Desmos",
    "GeeksforGeeks",
    "Stack Overflow",
    "Google Colab",
    "Canva",
    "Notion",
    "Khan Academy",
    "Coursera",
    "AI Video Studio"
];

const upload = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => {
            fs.mkdirSync(UPLOAD_DIR, { recursive: true });
            cb(null, UPLOAD_DIR);
        },
        filename: (req, file, cb) => {
            const safeName = file.originalname.replace(/[^a-z0-9._-]/gi, "-").toLowerCase();
            cb(null, `${Date.now()}-${safeName}`);
        }
    }),
    limits: { fileSize: 500 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
        const allowed = [".mp4", ".webm", ".mov", ".pdf", ".doc", ".docx", ".ppt", ".pptx", ".jpg", ".jpeg", ".png"];
        cb(null, allowed.includes(path.extname(file.originalname).toLowerCase()));
    }
});

app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());
app.use(cors({
    origin(origin, callback) {
        if (isAllowedCorsOrigin(origin)) {
            callback(null, true);
            return;
        }
        callback(new Error("CORS origin not allowed"));
    },
    credentials: true
}));
app.use("/api", rateLimit({
    windowMs: API_RATE_LIMIT_WINDOW_MS,
    limit: API_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => req.path === "/health" || req.path === "/toolhub/checkout/webhook"
}));
app.use("/api/auth", rateLimit({
    windowMs: AUTH_RATE_LIMIT_WINDOW_MS,
    limit: AUTH_RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    skipSuccessfulRequests: true,
    message: { message: "Too many authentication attempts. Please wait a few minutes and try again." }
}));
app.post("/api/toolhub/checkout/webhook", express.raw({ type: "application/json", limit: "1mb" }), async (req, res) => {
    if (!(await ensureProductionDatabase())) {
        return res.status(503).json({ message: "Production database is not connected yet. Please retry the webhook." });
    }
    const webhookSecret = String(process.env.RAZORPAY_WEBHOOK_SECRET || "");
    const signature = String(req.headers["x-razorpay-signature"] || "");
    if (!webhookSecret || !signature) return res.status(503).json({ message: "Payment webhook is not configured" });
    const expected = crypto.createHmac("sha256", webhookSecret).update(req.body).digest("hex");
    const signatureBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    if (signatureBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(signatureBuffer, expectedBuffer)) {
        return res.status(400).json({ message: "Invalid payment webhook signature" });
    }
    let event;
    try {
        event = JSON.parse(req.body.toString("utf8"));
    } catch (error) {
        return res.status(400).json({ message: "Invalid payment webhook payload" });
    }
    if (event.event === "payment.captured" || event.event === "order.paid") {
        const entity = event.payload?.payment?.entity || {};
        const orderId = String(entity.order_id || event.payload?.order?.entity?.id || "");
        const paymentId = String(entity.id || "");
        const db = readDb();
        const payment = (db.payments || []).find((item) => item.providerOrderId === orderId);
        if (payment) {
            payment.status = "Paid";
            payment.providerPaymentId = paymentId || payment.providerPaymentId;
            payment.verifiedAt = payment.verifiedAt || new Date().toISOString();
            payment.slipSavedAt = payment.slipSavedAt || payment.verifiedAt;
            payment.slipNumber = payment.slipNumber || payment.receipt || payment.providerOrderId;
            const user = db.users.find((item) => Number(item.id) === Number(payment.userId));
            if (user) {
                grantPaymentAccess(user, payment, payment.verifiedAt, payment.providerPaymentId);
            }
            await writeDbAndWait(db);
        }
    }
    res.json({ received: true });
});
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use("/uploads", express.static(UPLOAD_DIR, STATIC_CACHE_OPTIONS));
if (fs.existsSync(PYQ_LIBRARY_DIR)) {
    app.use("/pyq-files", express.static(PYQ_LIBRARY_DIR, {
        dotfiles: "deny",
        fallthrough: true,
        etag: true,
        lastModified: true,
        maxAge: "7d",
        setHeaders: setStaticCacheHeaders
    }));
}

const IS_PRODUCTION_RUNTIME = process.env.NODE_ENV === "production" || process.env.VERCEL === "1";
const PUBLIC_CACHE_PATHS = new Set([
    "/api/public/settings",
    "/api/ai-tools",
    "/api/content",
    "/api/lectures",
    "/api/otp/providers"
]);

app.use((req, res, next) => {
    const requestId = String(req.headers["x-vercel-id"] || req.headers["x-request-id"] || crypto.randomUUID());
    const startedAt = Date.now();
    const cachePath = String(req.originalUrl || req.path || "").split("?")[0];
    req.requestId = requestId;
    res.setHeader("X-Request-Id", requestId);

    if (req.method === "GET" && PUBLIC_CACHE_PATHS.has(cachePath)) {
        res.setHeader("Cache-Control", "public, max-age=30, s-maxage=60, stale-while-revalidate=300");
    } else if (req.path.startsWith("/api/")) {
        res.setHeader("Cache-Control", "no-store");
    }

    res.on("finish", () => {
        const sampleRate = Number(process.env.REQUEST_LOG_SAMPLE_RATE || (IS_PRODUCTION_RUNTIME ? 0.01 : 0));
        if (res.statusCode >= 500 || Math.random() < sampleRate) {
            console.log(JSON.stringify({
                level: res.statusCode >= 500 ? "error" : "info",
                message: "request_completed",
                requestId,
                method: req.method,
                path: req.path,
                status: res.statusCode,
                durationMs: Date.now() - startedAt
            }));
        }
    });
    next();
});

app.use("/api", (req, res, next) => {
    if (!IS_PRODUCTION_RUNTIME || isMongoReady()) {
        next();
        return;
    }

    const isAuthRoute = req.path.startsWith("/auth");
    const databaseReady = isAuthRoute ? ensureAuthDatabase() : ensureProductionDatabase();
    databaseReady
        .then((connected) => {
            if (!connected) {
                return res.status(503).json({
                    message: isAuthRoute
                        ? "EngiLearn account database is starting. Please try again in a few seconds."
                        : "Production database is not connected yet. Please try again.",
                    requestId: req.requestId
                });
            }
            next();
        })
        .catch((error) => {
            res.status(503).json({
                message: error.message || "Production database connection failed.",
                requestId: req.requestId
            });
        });
});
app.use("/api", (req, res, next) => {
    const mutating = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    if (IS_PRODUCTION_RUNTIME && mutating && !isMongoReady()) {
        return res.status(503).json({
            message: "Service temporarily unavailable while the production database reconnects.",
            requestId: req.requestId
        });
    }
    next();
});

function buildDefaultAdmin(admin, id) {
    return normalizeUser({
        id,
        name: admin.name,
        email: admin.email,
        mobile: admin.mobile || "",
        phone: admin.mobile || "",
        adminId: admin.adminId,
        passwordHash: passwordSetupHash(),
        mustSetPassword: true,
        role: "Admin",
        status: "Active",
        adminType: admin.adminType || "main",
        activity: `${admin.designation || "Admin"} must create a password with OTP`,
        branch: "Computer Science & Engineering",
        semester: "3",
        course: "",
        department: admin.department || "LMS Control",
        designation: admin.designation || "Administrator",
        permissions: admin.permissions || "Full website access",
        joined: new Date().toISOString()
    });
}

function passwordSetupHash() {
    return bcrypt.hashSync(`setup-required-${crypto.randomUUID()}`, 10);
}

function hasKnownPresetPassword(user, knownPasswords) {
    const hash = user?.passwordHash || "";
    if (!hash) return true;
    return knownPasswords.some((password) => {
        try {
            return bcrypt.compareSync(String(password), hash);
        } catch (error) {
            return false;
        }
    });
}

function requireOwnPassword(user, reason = "Create your own password with OTP before login") {
    user.passwordHash = passwordSetupHash();
    delete user.password;
    delete user.passwordUpdatedAt;
    user.mustSetPassword = true;
    user.ownPasswordCreated = false;
    user.passwordCreated = false;
    user.isPasswordSet = false;
    user.hasPassword = false;
    user.firstLogin = true;
    user.passwordSetupRequiredAt = user.passwordSetupRequiredAt || new Date().toISOString();
    user.activity = reason;
    user.loginAttempts = 0;
    user.failedLoginAttempts = 0;
    delete user.lockUntil;
    delete user.refreshTokenHash;
    clearOtp(user);
    return user;
}

function markPasswordCreated(user, reason = "Password created") {
    if (!user) return user;
    delete user.password;
    delete user.resetPasswordHash;
    delete user.resetPasswordExpires;
    delete user.passwordResetVerified;
    delete user.mustSetPassword;
    delete user.passwordSetupRequiredAt;
    user.ownPasswordCreated = true;
    user.passwordCreated = true;
    user.isPasswordSet = true;
    user.hasPassword = true;
    user.firstLogin = false;
    user.passwordUpdatedAt = new Date().toISOString();
    user.activity = reason;
    return user;
}

function passwordStateSummary(user) {
    return {
        id: user?.id || "",
        role: user?.role || "",
        identifier: user?.email || user?.mobile || user?.phone || "",
        mustSetPassword: Boolean(user?.mustSetPassword),
        ownPasswordCreated: Boolean(user?.ownPasswordCreated),
        passwordCreated: Boolean(user?.passwordCreated),
        isPasswordSet: Boolean(user?.isPasswordSet),
        hasPassword: Boolean(user?.hasPassword),
        firstLogin: Boolean(user?.firstLogin),
        hasHash: Boolean(user?.passwordHash)
    };
}

function hasCompletedPasswordCredential(user) {
    return Boolean(user?.passwordHash && !user.mustSetPassword && (
        user.passwordUpdatedAt
        || user.ownPasswordCreated
        || user.passwordCreated
        || user.isPasswordSet
        || user.hasPassword
        || user.firstLogin === false
    ));
}

function hasIncompletePasswordState(user) {
    if (!user) return false;
    if (hasCompletedPasswordCredential(user)) return false;
    return Boolean(
        user.mustSetPassword
        || !user.ownPasswordCreated
        || !user.passwordCreated
        || !user.isPasswordSet
        || !user.hasPassword
        || user.firstLogin
    );
}
function ensureDb() {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }

    if (!fs.existsSync(DB_FILE)) {
        writeDb({
            users: DEFAULT_ADMINS.map((admin, index) => buildDefaultAdmin(admin, index + 1)),
            content: [],
            syllabus: [],
            notes: []
        });
    }
}

function readDb() {
    ensureDb();
    const stat = fs.statSync(DB_FILE);
    if (dbCache && dbCacheMtimeMs === stat.mtimeMs) {
        return dbCache;
    }
    dbCache = ensureCollections(JSON.parse(fs.readFileSync(DB_FILE, "utf8")));
    dbCacheMtimeMs = stat.mtimeMs;
    return dbCache;
}

function writeDbLocal(db) {
    if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const normalizedDb = ensureCollections(db);
    fs.writeFileSync(DB_FILE, JSON.stringify(normalizedDb, null, 2));
    dbCache = normalizedDb;
    dbCacheMtimeMs = fs.statSync(DB_FILE).mtimeMs;
    publicContentPayloadCache = "";
    publicContentPayloadMtimeMs = 0;
    return normalizedDb;
}

function isAuthOnlyDb(db) {
    return Boolean(db && db.__authOnly);
}

function cleanRuntimeDb(db) {
    const { __authOnly, ...cleanDb } = db || {};
    return cleanDb;
}

function writeDb(db) {
    const authOnly = isAuthOnlyDb(db);
    const normalizedDb = writeDbLocal(cleanRuntimeDb(db));
    if (authOnly) {
        normalizedDb.__authOnly = true;
        persistAuthDbToMongo(normalizedDb);
    } else {
        persistDbToMongo(normalizedDb);
    }
    return normalizedDb;
}

async function writeDbAndWait(db) {
    const authOnly = isAuthOnlyDb(db);
    const normalizedDb = writeDbLocal(cleanRuntimeDb(db));
    let primarySaved = false;
    if (authOnly) {
        normalizedDb.__authOnly = true;
        primarySaved = await persistAuthDbToMongoImmediate(normalizedDb);
    } else {
        primarySaved = await persistDbToMongoImmediate(normalizedDb);
    }
    if (primarySaved) {
        // MongoDB has acknowledged the durable write. Keep the Supabase copy
        // synchronized without adding its network latency to the user response.
        void backupAuthSnapshot(normalizedDb, authOnly ? "auth-write" : "write");
    } else {
        // If the primary store is unavailable, the fallback must finish before
        // the request is allowed to succeed so account data is never memory-only.
        await backupAuthSnapshot(normalizedDb, authOnly ? "auth-write-fallback" : "write-fallback");
    }
    return normalizedDb;
}
function compactPublicContentItem(item) {
    return {
        id: item.id || item.appId,
        title: item.title,
        type: item.type,
        branch: item.branch,
        branchId: item.branchId,
        branchIds: item.branchIds,
        branchNames: item.branchNames,
        semester: item.semester,
        subject: item.subject,
        subjectCode: item.subjectCode,
        subjectsByBranch: item.subjectsByBranch,
        subjectCodesByBranch: item.subjectCodesByBranch,
        year: item.year,
        session: item.session,
        topic: item.topic,
        question: item.question,
        unit: item.unit,
        unitLabel: item.unitLabel,
        repeatCount: item.repeatCount,
        years: item.years,
        description: item.description,
        fileName: item.fileName || item.filename,
        datasetRelativePath: item.datasetRelativePath,
        filePath: item.filePath,
        fileUrl: item.fileUrl || item.filePath || item.url,
        url: item.url || item.fileUrl || item.filePath,
        downloadUrl: item.downloadUrl,
        sourceUrl: item.sourceUrl,
        remoteUrl: item.remoteUrl,
        source: item.source,
        isActive: item.isActive,
        createdAt: item.createdAt
    };
}

function buildPublicContentPayload(db) {
    return JSON.stringify({
        content: (db.content || [])
            .filter((item) => item && item.isActive !== false)
            .map(compactPublicContentItem)
    });
}

function publicContentPayload() {
    const db = readDb();
    if (publicContentPayloadCache && publicContentPayloadMtimeMs === dbCacheMtimeMs) {
        return publicContentPayloadCache;
    }
    publicContentPayloadCache = buildPublicContentPayload(db);
    publicContentPayloadMtimeMs = dbCacheMtimeMs;
    return publicContentPayloadCache;
}

async function readMongoSnapshotDb() {
    if (!isMongoReady()) return null;
    const snapshot = await AppData.findOne({ key: MONGO_SNAPSHOT_KEY }).lean();
    return snapshot?.data ? ensureCollections(snapshot.data) : null;
}

async function readPersistentDb(routeName = "persistent") {
    await ensureProductionDatabase();
    if (isMongoReady()) {
        try {
            const mongoDb = await readMongoSnapshotDb();
            if (mongoDb) {
                dbCache = ensureCollections(mongoDb);
                dbCacheMtimeMs = Date.now();
                publicContentPayloadCache = "";
                publicContentPayloadMtimeMs = 0;
                return dbCache;
            }
        } catch (error) {
            console.error(`[${routeName}] Mongo snapshot read failed:`, error.message);
        }
    }
    return ensureCollections(readDb());
}

function mongoRecord(document) {
    const { _id, appId, key, ...record } = document || {};
    return { id: record.id || appId || (_id ? String(_id) : undefined), ...record };
}

async function readMongoRecordsCollection(name) {
    const records = await mongoose.connection.db.collection(mongoCollectionName(name)).find({}).toArray();
    return records.map(mongoRecord).filter((record) => record.id || Object.keys(record).length);
}

async function upsertMongoAuthRecord(collectionName, record) {
    if (!isMongoReady() || !record) return false;
    const collection = mongoose.connection.db.collection(mongoCollectionName(collectionName));
    const document = mongoDocument(record);
    await collection.replaceOne(
        { appId: document.appId },
        document,
        { upsert: true }
    );
    return true;
}

async function deleteMongoAuthRecord(collectionName, id) {
    if (!isMongoReady() || id === undefined || id === null || id === "") return false;
    await mongoose.connection.db.collection(mongoCollectionName(collectionName)).deleteOne({ appId: id });
    return true;
}

async function deleteMongoSignupRequestsByIdentifier({ email, mobile } = {}) {
    if (!isMongoReady()) return false;
    const filters = [];
    if (email) filters.push({ email });
    if (mobile) filters.push({ mobile }, { phone: mobile });
    if (!filters.length) return false;
    await mongoose.connection.db.collection(mongoCollectionName("signupRequests")).deleteMany({ $or: filters });
    return true;
}

function signupRequestMatchesIdentifier(item, { email, mobile, role } = {}) {
    const sameIdentifier = (email && cleanEmail(item.email) === email)
        || (mobile && userMatchesIdentifier({
            email: item.email,
            mobile: item.mobile || item.phone,
            phone: item.phone || item.mobile,
            identifier: item.identifier || item.mobile || item.phone || item.email,
            authIdentifiers: [item.email, item.mobile, item.phone, item.identifier]
        }, mobile));
    return Boolean(sameIdentifier && (!role || normalizeRole(item.role) === role));
}

async function readMongoSignupRequestByIdentifier({ email, mobile, role } = {}) {
    if (!isMongoReady()) return null;
    const records = await readMongoRecordsCollection("signupRequests");
    return records.find((item) => signupRequestMatchesIdentifier(item, { email, mobile, role })) || null;
}

async function readMongoAuthUsersDb() {
    if (!isMongoReady()) return null;

    // Every durable auth write updates this projected snapshot before mirroring
    // individual collections. Reading it first turns authentication into one
    // MongoDB round trip; collection reads below remain the recovery path.
    const snapshot = await AppData.findOne({ key: MONGO_SNAPSHOT_KEY }, {
        "data.users": 1,
        "data.sessions": 1,
        "data.tokenBlacklist": 1,
        "data.signupRequests": 1,
        "data.passwordResetRequests": 1,
        "data.adminLogs": 1,
        "data.settings": 1
    }).lean();
    const snapshotData = snapshot?.data || {};
    if (Array.isArray(snapshotData.users) && snapshotData.users.length) {
        return ensureCollections({
            users: snapshotData.users,
            sessions: snapshotData.sessions || [],
            tokenBlacklist: snapshotData.tokenBlacklist || [],
            signupRequests: snapshotData.signupRequests || [],
            passwordResetRequests: snapshotData.passwordResetRequests || [],
            adminLogs: snapshotData.adminLogs || [],
            settings: snapshotData.settings || {}
        });
    }

    const authDb = {};
    const authCollections = await Promise.all(
        AUTH_DATA_COLLECTIONS.map(async (collectionName) => [collectionName, await readMongoRecordsCollection(collectionName)])
    );
    for (const [collectionName, records] of authCollections) {
        authDb[collectionName] = records;
    }

    const settingsDoc = await mongoose.connection.db.collection("settings").findOne({ key: "main" });
    if (settingsDoc) {
        const { _id, key, ...settings } = settingsDoc;
        authDb.settings = settings;
    }

    const baseUsers = Array.isArray(authDb.users) ? authDb.users : [];
    const mergedUsers = [...baseUsers];
    const hasLookupMatch = (candidate) => mergedUsers.some((user) => {
        if (!candidate) return false;
        if (candidate.id && user.id && String(candidate.id) === String(user.id)) return true;
        const candidateEmail = cleanEmail(candidate.email || candidate.emailAddress || candidate.username || "");
        if (candidateEmail && cleanEmail(user.email || user.emailAddress || user.username || "") === candidateEmail) return true;
        const candidateKeys = userIdentifierKeys(candidate);
        const userKeys = userIdentifierKeys(user);
        return [...candidateKeys].some((key) => userKeys.has(key));
    });
    [{ name: "students", role: "Student" }, { name: "teachers", role: "Teacher" }].forEach(({ name, role }) => {
        (Array.isArray(authDb[name]) ? authDb[name] : []).forEach((record) => {
            if (!record || hasLookupMatch(record)) return;
            mergedUsers.push(normalizeUser({ ...record, role: record.role || role }));
        });
    });
    authDb.users = mergedUsers;
    if (!authDb.users.length) return null;
    return ensureCollections(authDb);
}

async function readMongoAdminUsersDb({ includeSupabaseBackup = true } = {}) {
    if (!isMongoReady()) return null;
    const primaryDb = await readMongoAuthUsersDb();
    // Durable auth writes update this projected snapshot first. Use it as the
    // fast path and read legacy role collections only when it has no accounts.
    if (Array.isArray(primaryDb?.users) && primaryDb.users.length) return primaryDb;
    const mergedUsers = [...(primaryDb?.users || [])];
    const accountCollections = await Promise.all([
        ["users", null],
        ["students", "Student"],
        ["teachers", "Teacher"],
        ["admins", "Admin"]
    ].map(async ([collectionName, role]) => ({
        role,
        records: await readMongoRecordsCollection(collectionName)
    })));
    if (includeSupabaseBackup) {
        const backupUsers = await readSupabaseAuthUsers("admin-users");
        accountCollections.push({ role: null, records: backupUsers });
    }
    accountCollections.forEach(({ records, role }) => {
        records.forEach((record) => {
            if (!record) return;
            const existing = mergedUsers.find((user) => {
                if (record.id && user.id && String(record.id) === String(user.id)) return true;
                const recordKeys = userIdentifierKeys(record);
                const userKeys = userIdentifierKeys(user);
                return [...recordKeys].some((key) => userKeys.has(key));
            });
            if (!existing) {
                mergedUsers.push(normalizeUser({ ...record, role: record.role || role || "Student" }));
            } else if (
                role === "Admin"
                && !existing.refreshTokenHash
                && record.refreshTokenHash
                && normalizeRole(existing.role) === "Admin"
            ) {
                // A default admin can be synthesized while normalizing a stale
                // snapshot. Preserve the durable role collection's active
                // refresh proof so that the user can recover that session.
                existing.refreshTokenHash = record.refreshTokenHash;
            }
            // The auth snapshot is the session source of truth. Role collections
            // are asynchronous mirrors and may contain a stale refresh hash;
            // only use them to recover accounts missing from the snapshot.
        });
    });
    return ensureCollections({ ...(primaryDb || {}), users: mergedUsers });
}


async function readMongoContentOnlyDb() {
    if (!isMongoReady()) return null;
    const projection = {
        id: 1,
        appId: 1,
        title: 1,
        type: 1,
        branch: 1,
        branchId: 1,
        branchIds: 1,
        branchNames: 1,
        semester: 1,
        subject: 1,
        subjectCode: 1,
        subjectsByBranch: 1,
        subjectCodesByBranch: 1,
        year: 1,
        session: 1,
        topic: 1,
        question: 1,
        unit: 1,
        unitLabel: 1,
        repeatCount: 1,
        years: 1,
        description: 1,
        fileName: 1,
        filename: 1,
        datasetRelativePath: 1,
        fileUrl: 1,
        filePath: 1,
        url: 1,
        downloadUrl: 1,
        sourceUrl: 1,
        remoteUrl: 1,
        source: 1,
        isActive: 1,
        createdAt: 1,
        _id: 0
    };
    const content = await mongoose.connection.db
        .collection("content")
        .find({}, { projection })
        .toArray();
    return content.length ? ensureCollections({ content }) : null;
}

async function publicContentPayloadFresh() {
    const localDb = readDb();
    if ((localDb.content || []).length || !isMongoReady()) {
        return publicContentPayload();
    }
    if (publicContentPayloadCache && publicContentPayloadMtimeMs) {
        return publicContentPayloadCache;
    }
    const mongoContentDb = await readMongoContentOnlyDb();
    if (mongoContentDb && (mongoContentDb.content || []).length) {
        dbCache = mongoContentDb;
        dbCacheMtimeMs = Date.now();
        publicContentPayloadCache = buildPublicContentPayload(mongoContentDb);
        publicContentPayloadMtimeMs = dbCacheMtimeMs;
        return publicContentPayloadCache;
    }
    const mongoDb = await readMongoSnapshotDb();
    if (mongoDb && (mongoDb.content || []).length) {
        dbCache = mongoDb;
        dbCacheMtimeMs = Date.now();
        publicContentPayloadCache = buildPublicContentPayload(mongoDb);
        publicContentPayloadMtimeMs = dbCacheMtimeMs;
        return publicContentPayloadCache;
    }
    return publicContentPayload();
}

function mongoCollectionName(name) {
    return name.replace(/[A-Z]/g, (match) => `_${match.toLowerCase()}`).toLowerCase();
}

function mongoDocument(record) {
    const document = { ...record };
    document.appId = record.id ?? record.key ?? record.email ?? record.title ?? String(Date.now());
    return document;
}

async function replaceMongoCollection(name, records) {
    const collection = mongoose.connection.db.collection(mongoCollectionName(name));
    const documents = (Array.isArray(records) ? records : []).map(mongoDocument);
    const appIds = documents.map((document) => document.appId);

    const batchSize = 500;
    for (let index = 0; index < documents.length; index += batchSize) {
        await collection.bulkWrite(documents.slice(index, index + batchSize).map((document) => ({
            replaceOne: {
                filter: { appId: document.appId },
                replacement: document,
                upsert: true
            }
        })), { ordered: false });
    }

    if (!PRESERVED_ACCOUNT_COLLECTIONS.has(name)) {
        await collection.deleteMany(appIds.length ? { appId: { $nin: appIds } } : {});
    }
}

async function mirrorDbCollectionsToMongo(db) {
    if (!isMongoReady()) return;

    const users = Array.isArray(db.users) ? db.users : [];
    db.students = users.filter((user) => normalizeRole(user.role) === "Student");
    db.teachers = users.filter((user) => normalizeRole(user.role) === "Teacher");
    db.admins = users.filter((user) => normalizeRole(user.role) === "Admin");

    for (const collectionName of DATA_COLLECTIONS) {
        await replaceMongoCollection(collectionName, db[collectionName] || []);
    }

    await mongoose.connection.db.collection("settings").replaceOne(
        { key: "main" },
        { key: "main", ...(db.settings || {}) },
        { upsert: true }
    );
}

async function mirrorAuthDbCollectionsToMongo(db) {
    if (!isMongoReady()) return;

    const users = Array.isArray(db.users) ? db.users : [];
    db.students = users.filter((user) => normalizeRole(user.role) === "Student");
    db.teachers = users.filter((user) => normalizeRole(user.role) === "Teacher");
    db.admins = users.filter((user) => normalizeRole(user.role) === "Admin");

    await Promise.all([
        ...AUTH_DATA_COLLECTIONS.map((collectionName) => replaceMongoCollection(collectionName, db[collectionName] || [])),
        mongoose.connection.db.collection("settings").replaceOne(
            { key: "main" },
            { key: "main", ...(db.settings || {}) },
            { upsert: true }
        )
    ]);
}

function mergePersistedUsers(existingUsers = [], incomingUsers = []) {
    const accessFields = ["toolHubAccess", "repeatedQuestionsAccess", "subscriberVideoAccess"];
    const merged = [];
    const findMatch = (user) => merged.findIndex((candidate) =>
        String(candidate?.id ?? "") === String(user?.id ?? "")
        || (user?.email && String(candidate?.email || "").toLowerCase() === String(user.email).toLowerCase())
        || (user?.mobile && String(candidate?.mobile || candidate?.phone || "") === String(user.mobile))
    );
    for (const user of [...(Array.isArray(existingUsers) ? existingUsers : []), ...(Array.isArray(incomingUsers) ? incomingUsers : [])]) {
        if (!user || typeof user !== "object") continue;
        const index = findMatch(user);
        if (index < 0) {
            merged.push({ ...user });
            continue;
        }
        const previous = merged[index];
        const combined = { ...previous, ...user };
        // Access grants are durable account state. A warm serverless instance
        // can submit an older user snapshot after an admin changes a grant, so
        // merge each grant by its explicit update time instead of last writer.
        for (const field of accessFields) {
            const previousUpdatedAt = previous[`${field}UpdatedAt`] || previous[`${field}GrantedAt`] || "";
            const incomingUpdatedAt = user[`${field}UpdatedAt`] || user[`${field}GrantedAt`] || "";
            const previousTime = Date.parse(previousUpdatedAt) || 0;
            const incomingTime = Date.parse(incomingUpdatedAt) || 0;
            if (previousTime > incomingTime || (previousTime > 0 && incomingTime === 0)) {
                combined[field] = previous[field];
                combined[`${field}UpdatedAt`] = previous[`${field}UpdatedAt`] || previousUpdatedAt;
                combined[`${field}GrantedAt`] = previous[`${field}GrantedAt`] || "";
            } else if (incomingTime > previousTime) {
                combined[`${field}UpdatedAt`] = user[`${field}UpdatedAt`] || incomingUpdatedAt;
            } else if (previous[field] === true && user[field] !== true) {
                // Keep legacy grants that predate explicit grant timestamps;
                // new revokes always carry UpdatedAt and take effect above.
                combined[field] = true;
            }
        }
        const previousScopes = previous.repeatedQuestionsSemesterAccess || {};
        const incomingScopes = user.repeatedQuestionsSemesterAccess || {};
        if (Object.keys(previousScopes).length || Object.keys(incomingScopes).length) {
            combined.repeatedQuestionsSemesterAccess = { ...previousScopes, ...incomingScopes };
            Object.entries(previousScopes).forEach(([scope, date]) => {
                const previousTime = Date.parse(date) || 0;
                const incomingTime = Date.parse(incomingScopes[scope]) || 0;
                if (previousTime > incomingTime) combined.repeatedQuestionsSemesterAccess[scope] = date;
            });
        }
        // Once archived, a stale active copy cannot silently restore access.
        if (previous.accountArchived === true && user.accountArchived !== false) {
            combined.accountArchived = true;
            combined.status = "Blocked";
            combined.archivedAt = previous.archivedAt || combined.archivedAt;
            combined.archivedBy = previous.archivedBy || combined.archivedBy;
        }
        merged[index] = combined;
    }
    return merged;
}

async function persistAuthDbToMongoImmediate(db) {
    if (!isMongoReady()) return false;
    const dbToSave = ensureCollections(cleanRuntimeDb(db));
    const currentMongoDb = await readMongoAdminUsersDb({ includeSupabaseBackup: false });
    dbToSave.users = mergePersistedUsers(currentMongoDb?.users || [], dbToSave.users || []);
    const update = { key: MONGO_SNAPSHOT_KEY };
    for (const collectionName of AUTH_DATA_COLLECTIONS) {
        update[`data.${collectionName}`] = dbToSave[collectionName] || [];
    }
    update["data.settings"] = dbToSave.settings || {};
    await AppData.updateOne(
        { key: MONGO_SNAPSHOT_KEY },
        { $set: update },
        { upsert: true }
    );
    await mirrorAuthDbCollectionsToMongo(dbToSave);
    return true;
}

function persistAuthDbToMongo(db) {
    if (!isMongoReady()) return;
    persistAuthDbToMongoImmediate(db).catch((error) => {
        console.error("Auth MongoDB persistence failed:", error.message);
    });
}

async function persistDbToMongoImmediate(db) {
    if (!isMongoReady()) return false;
    const dbToSave = ensureCollections(db);
    const currentMongoDb = await readMongoAdminUsersDb({ includeSupabaseBackup: false });
    dbToSave.users = mergePersistedUsers(currentMongoDb?.users || [], dbToSave.users || []);
    await AppData.findOneAndUpdate(
        { key: MONGO_SNAPSHOT_KEY },
        { key: MONGO_SNAPSHOT_KEY, data: dbToSave },
        { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    await mirrorDbCollectionsToMongo(dbToSave);
    return true;
}

function persistDbToMongo(db) {
    if (!isMongoReady()) return;
    if (mongoWritePending) {
        mongoQueuedDb = db;
        return;
    }

    mongoWritePending = true;
    setTimeout(async () => {
        try {
            const dbToSave = mongoQueuedDb || db;
            mongoQueuedDb = null;
            await persistDbToMongoImmediate(dbToSave);
        } catch (error) {
            console.error("MongoDB save failed:", error.message);
        } finally {
            mongoWritePending = false;
            if (mongoQueuedDb) persistDbToMongo(mongoQueuedDb);
        }
    }, 0);
}

async function hydrateDbFromMongo() {
    if (!isMongoReady()) return;

    try {
        const snapshot = await AppData.findOne({ key: MONGO_SNAPSHOT_KEY }).lean();
        if (snapshot?.data) {
            const mongoDb = ensureCollections(snapshot.data);
            writeDb(mongoDb);
            lastAuthDbRefreshAt = Date.now();
            // The Mongo snapshot is the durable source of truth. Collection
            // mirrors are maintained on writes; rebuilding every mirror on a
            // serverless cold start needlessly blocks the first API request.
            console.log("Loaded backend data from MongoDB");
            return;
        }

        const localDb = readDb();
        await AppData.findOneAndUpdate(
            { key: MONGO_SNAPSHOT_KEY },
            { key: MONGO_SNAPSHOT_KEY, data: localDb },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        // Seed only the snapshot here. Per-write persistence will populate
        // collection mirrors without delaying the first request on this cold
        // serverless instance.
        console.log("Seeded MongoDB with local backend data");
    } catch (error) {
        console.error("MongoDB hydrate failed:", error.message);
    }
}

function publicUser(user) {
    const {
        passwordHash,
        password,
        otpHash,
        otpPurpose,
        otpExpiresAt,
        otpAttempts,
        otpResendCount,
        otpLastSentAt,
        otpDelivery,
        refreshTokenHash,
        passwordResetVerified,
        twoFactorSecret,
        resetPasswordToken,
        resetPasswordHash,
        resetPasswordExpires,
        loginAttempts,
        lockUntil,
        ...safeUser
    } = user;
    return normalizeRole(safeUser.role) === "Student" ? ensureStudentIdentity(safeUser) : safeUser;
}

function cleanEmail(value) {
    const raw = String(value || "").trim().toLowerCase();
    if (!raw.includes("@")) return raw;
    const parts = raw.split("@");
    if (parts.length !== 2) return raw;
    const local = parts[0].trim();
    const domain = parts[1].trim().replace(/\s+/g, "");
    const gmailDomainFixes = new Map([
        ["gamil.com", "gmail.com"],
        ["gmial.com", "gmail.com"],
        ["gmai.com", "gmail.com"],
        ["gmal.com", "gmail.com"],
        ["gmaill.com", "gmail.com"],
        ["gmail.con", "gmail.com"],
        ["gmail.co", "gmail.com"],
        ["gnail.com", "gmail.com"]
    ]);
    return `${local}@${gmailDomainFixes.get(domain) || domain}`;
}

function cleanMobile(value) {
    return String(value || "").replace(/[^\d+]/g, "").trim();
}

function mobileIdentifierKeys(value) {
    const cleaned = cleanMobile(value);
    const digits = cleaned.replace(/\D/g, "");
    const keys = new Set();
    if (cleaned) keys.add(cleaned.toLowerCase());
    if (digits) keys.add(digits);
    if (digits.length > 10) keys.add(digits.slice(-10));
    if (digits.length === 10) {
        keys.add(`91${digits}`);
        keys.add(`+91${digits}`);
    }
    return keys;
}

function identifierKeys(value) {
    const raw = String(value || "").trim();
    const keys = new Set();
    if (!raw) return keys;
    keys.add(raw.toLowerCase());
    const email = cleanEmail(raw);
    if (email && email.includes("@")) keys.add(email);
    mobileIdentifierKeys(raw).forEach((key) => keys.add(key));
    return keys;
}

function userIdentifierKeys(user) {
    const keys = new Set();
    const identityValues = [
        user.email,
        user.emailAddress,
        user.alternateEmail,
        user.username,
        user.loginId,
        user.userId,
        user.accountId,
        user.identifier,
        user.primaryIdentifier,
        user.authIdentifier,
        user.emailOrMobile,
        user.loginIdentifier,
        user.registrationId,
        user.rollNumber,
        user.studentId,
        user.engilearnId,
        user.adminId,
        user.teacherId
    ];
    if (Array.isArray(user.authIdentifiers)) identityValues.push(...user.authIdentifiers);
    if (Array.isArray(user.identifiers)) identityValues.push(...user.identifiers);
    identityValues.filter(Boolean).forEach((value) => {
        identifierKeys(value).forEach((key) => keys.add(key));
    });

    const mobileValues = [
        user.mobile,
        user.phone,
        user.mobileNumber,
        user.phoneNumber,
        user.mobileNo,
        user.phoneNo,
        user.contact,
        user.contactNumber,
        user.contactMobile,
        user.contactPhone,
        user.whatsapp,
        user.whatsApp,
        user.guardianMobile,
        user.guardianPhone,
        user.parentMobile,
        user.parentPhone
    ];
    mobileValues.filter(Boolean).forEach((value) => {
        mobileIdentifierKeys(value).forEach((key) => keys.add(key));
    });
    return keys;
}
function userMatchesIdentifier(user, identifier) {
    const requested = identifierKeys(identifier);
    if (!requested.size) return false;
    const available = userIdentifierKeys(user);
    return [...requested].some((key) => available.has(key));
}

function isEmailOnlyAdminRecord(user) {
    const adminType = String(user?.adminType || "").trim().toLowerCase();
    const adminId = String(user?.adminId || "").trim().toUpperCase();
    const roleText = `${user?.name || ""} ${user?.designation || ""} ${user?.department || ""}`.toLowerCase();
    return normalizeRole(user?.role) === "Admin"
        && (adminType === "academic"
            || adminType === "content"
            || adminId === "ADMIN002"
            || adminId === "ADMIN003"
            || roleText.includes("academic")
            || roleText.includes("content"));
}

function isEmailOnlyDefaultAdmin(admin) {
    const adminType = String(admin?.adminType || "").trim().toLowerCase();
    const adminId = String(admin?.adminId || "").trim().toUpperCase();
    return adminType === "academic" || adminType === "content" || adminId === "ADMIN002" || adminId === "ADMIN003";
}

function adminIdentifierAllowed(user, identifier) {
    if (!isEmailOnlyAdminRecord(user)) return true;
    const email = cleanEmail(identifier);
    return isValidEmail(email) && email === cleanEmail(user?.email);
}

function isBlockedEmailOnlyAdminIdentifier(identifier) {
    const raw = String(identifier || "").trim().toLowerCase();
    return raw === "admin002" || raw === "admin003";
}
function defaultAdminIdentifierAllowed(admin, identifier) {
    if (!isEmailOnlyDefaultAdmin(admin)) return true;
    const email = cleanEmail(identifier);
    return isValidEmail(email) && email === cleanEmail(admin?.email);
}

function defaultAdminUserLookupMatches(user, defaultAdmin) {
    return String(user.adminId || "").toLowerCase() === String(defaultAdmin.adminId || "").toLowerCase()
        || cleanEmail(user.email) === cleanEmail(defaultAdmin.email)
        || (!isEmailOnlyDefaultAdmin(defaultAdmin) && userMatchesIdentifier(user, defaultAdmin.mobile));
}
function isAutomaticRoleValue(role) {
    const value = String(role || "").trim().toLowerCase();
    return !value || value === "auto" || value === "automatic" || value === "automatic role detection" || value === "all";
}

function findUserByIdentifier(users, identifier, role = null) {
    const matches = (users || []).filter((user) => userMatchesIdentifier(user, identifier) && adminIdentifierAllowed(user, identifier));
    if (!matches.length) return null;
    if (isAutomaticRoleValue(role)) return matches[0];

    const normalizedRole = normalizeRole(role);
    return matches.find((user) => normalizeRole(user.role) === normalizedRole) || null;
}

function defaultAdminMatchesIdentifier(admin, identifier) {
    const requested = identifierKeys(identifier);
    if (!requested.size) return false;
    if (!defaultAdminIdentifierAllowed(admin, identifier)) return false;
    const adminKeys = new Set();
    [admin.email, admin.mobile, admin.adminId].filter(Boolean).forEach((value) => {
        identifierKeys(value).forEach((key) => adminKeys.add(key));
    });
    return [...requested].some((key) => adminKeys.has(key));
}

function knownDefaultAdminForIdentifier(identifier) {
    const requested = identifierKeys(identifier);
    if (!requested.size) return null;
    const known = KNOWN_DEFAULT_ADMIN_LOOKUP.find((record) => {
        return record.identifiers.some((value) => {
            const keys = identifierKeys(value);
            return [...requested].some((key) => keys.has(key));
        });
    });
    if (!known) return null;
    const defaultAdmin = DEFAULT_ADMINS.find((admin) => String(admin.adminId || "").toLowerCase() === known.adminId.toLowerCase()) || null;
    if (!defaultAdmin || !defaultAdminIdentifierAllowed(defaultAdmin, identifier)) return null;
    return defaultAdmin;
}
function findDefaultAdminUser(db, identifier, role = null) {
    if (role && normalizeRole(role) !== "Admin") return null;
    const defaultAdmin = DEFAULT_ADMINS.find((admin) => defaultAdminMatchesIdentifier(admin, identifier)) || knownDefaultAdminForIdentifier(identifier);
    if (!defaultAdmin) return null;
    return (db.users || []).find((user) => {
        if (normalizeRole(user.role) !== "Admin") return false;
        return defaultAdminUserLookupMatches(user, defaultAdmin);
    }) || null;
}

function ensureDefaultAdminForIdentifier(db, identifier, role = null) {
    if (role && normalizeRole(role) !== "Admin") return null;
    const defaultAdmin = DEFAULT_ADMINS.find((admin) => defaultAdminMatchesIdentifier(admin, identifier)) || knownDefaultAdminForIdentifier(identifier);
    if (!defaultAdmin) return null;

    db.users = db.users || [];
    let user = db.users.find((item) => {
        return normalizeRole(item.role) === "Admin" && defaultAdminUserLookupMatches(item, defaultAdmin);
    });

    if (!user) {
        user = buildDefaultAdmin(defaultAdmin, nextId(db.users));
        user.activity = "Default admin account restored for authentication";
        db.users.push(user);
        db.__authLookupRepaired = true;
        return user;
    }

    const before = JSON.stringify({
        email: user.email,
        mobile: user.mobile,
        phone: user.phone,
        adminId: user.adminId,
        role: user.role,
        status: user.status
    });
    user.email = defaultAdmin.email;
    user.mobile = defaultAdmin.mobile || user.mobile || "";
    user.phone = defaultAdmin.mobile || user.phone || "";
    user.adminId = defaultAdmin.adminId;
    user.role = "Admin";
    user.status = user.status || "Active";
    user.adminType = defaultAdmin.adminType;
    user.department = defaultAdmin.department;
    user.designation = defaultAdmin.designation;
    user.permissions = defaultAdmin.permissions;
    normalizeUser(user);
    const after = JSON.stringify({
        email: user.email,
        mobile: user.mobile,
        phone: user.phone,
        adminId: user.adminId,
        role: user.role,
        status: user.status
    });
    if (before !== after) db.__authLookupRepaired = true;
    return user;
}

function findAuthUserByIdentifier(db, identifier, role = null) {
    const selectedRole = isAutomaticRoleValue(role) ? null : normalizeRole(role);
    if (selectedRole === "Admin" && isBlockedEmailOnlyAdminIdentifier(identifier)) return null;
    if (selectedRole === "Admin") ensureAdminAccounts(db);
    if (selectedRole === "Admin") {
        return ensureDefaultAdminForIdentifier(db, identifier, selectedRole)
            || findDefaultAdminUser(db, identifier, selectedRole)
            || findUserByIdentifier(db.users, identifier, selectedRole);
    }
    return findUserByIdentifier(db.users, identifier, selectedRole)
        || ensureDefaultAdminForIdentifier(db, identifier, selectedRole)
        || findDefaultAdminUser(db, identifier, selectedRole);
}

async function persistAuthLookupRepair(db) {
    if (!db?.__authLookupRepaired) return;
    delete db.__authLookupRepaired;
    await writeDbAndWait(db);
}
function authStorageRequired() {
    return IS_PRODUCTION_RUNTIME || REQUIRE_MONGO || process.env.VERCEL === "1";
}

function authUserIdentifiers(user) {
    return [
        user?.email,
        user?.emailAddress,
        user?.alternateEmail,
        user?.username,
        user?.loginId,
        user?.mobile,
        user?.phone,
        user?.mobileNumber,
        user?.phoneNumber,
        user?.contactNumber,
        user?.whatsapp,
        user?.whatsApp,
        user?.guardianMobile,
        user?.identifier,
        ...(Array.isArray(user?.authIdentifiers) ? user.authIdentifiers : [])
    ].filter(Boolean);
}

async function confirmMongoAuthUser(user) {
    if (!user || !isMongoReady()) return false;
    const mongoDb = await readMongoAuthUsersDb();
    const role = normalizeRole(user.role);
    return authUserIdentifiers(user).some((identifier) => findUserByIdentifier(mongoDb.users || [], identifier, role));
}

async function ensureDurableAuthUser(user, reason = "auth") {
    if (!user) return false;
    const backupSaved = await backupAuthUser(user, reason);
    if (!isMongoReady()) {
        if (authStorageRequired() && !backupSaved) {
            const error = new Error("Account storage is temporarily unavailable. Please try again.");
            error.statusCode = 503;
            throw error;
        }
        return true;
    }
    await upsertMongoAuthRecord("users", user);
    if (!(await confirmMongoAuthUser(user))) {
        const error = new Error("Account could not be saved permanently. Please try again.");
        error.statusCode = 503;
        throw error;
    }
    return true;
}

async function persistAuthSessionToMongoImmediate(db, user, session) {
    if (!isMongoReady() || !user || !session) return false;
    const dbToSave = ensureCollections(cleanRuntimeDb(db));
    // A serverless instance may have loaded its in-memory auth snapshot before
    // another instance created or repaired an account. Read the current durable
    // snapshot and merge it before writing a session, so a successful login on
    // a stale instance cannot erase accounts needed by the next request.
    const currentMongoDb = await readMongoAdminUsersDb({ includeSupabaseBackup: false });
    dbToSave.users = mergePersistedUsers(currentMongoDb?.users || [], dbToSave.users || []);
    const roleCollection = normalizeRole(user.role) === "Admin"
        ? "admins"
        : normalizeRole(user.role) === "Teacher" ? "teachers" : "students";
    const sessionCollection = mongoose.connection.db.collection(mongoCollectionName("sessions"));
    const sessionIds = (dbToSave.sessions || []).map((item) => item?.id).filter((id) => id !== undefined && id !== null && id !== "");

    // This single acknowledged update is the durable source of truth used by
    // auth reads and cold starts. Secondary collections are query mirrors.
    await AppData.updateOne(
        { key: MONGO_SNAPSHOT_KEY },
        { $set: { "data.users": dbToSave.users || [], "data.sessions": dbToSave.sessions || [] } },
        { upsert: true }
    );
    void Promise.all([
        upsertMongoAuthRecord("users", user),
        upsertMongoAuthRecord(roleCollection, user),
        upsertMongoAuthRecord("sessions", session)
    ]).then(() => sessionCollection.deleteMany(sessionIds.length ? { appId: { $nin: sessionIds } } : {}))
        .catch((error) => console.error("Auth session mirror failed:", error.message));
    return true;
}

async function ensureDurableAuthSettings(db) {
    await writeDbAndWait(db);
    if (!isMongoReady()) {
        const backupSaved = await backupAuthSnapshot(db, "settings-confirm");
        if (authStorageRequired() && !backupSaved) {
            const error = new Error("Settings storage is temporarily unavailable. Please try again.");
            error.statusCode = 503;
            throw error;
        }
        return true;
    }
    const saved = await readMongoAuthUsersDb();
    const wanted = db?.settings?.accountApproval || {};
    const got = saved?.settings?.accountApproval || {};
    for (const key of ["enabled", "teacherEnabled"]) {
        if (Object.prototype.hasOwnProperty.call(wanted, key) && boolValue(got[key], true) !== boolValue(wanted[key], true)) {
            const error = new Error("Account approval setting could not be saved permanently. Please try again.");
            error.statusCode = 503;
            throw error;
        }
    }
    return true;
}

function authBackupLookupKeys(identifier) {
    const keys = new Set();
    const email = cleanEmail(identifier);
    if (isValidEmail(email)) keys.add(`${AUTH_BACKUP_PREFIX}email:${email}`);
    for (const key of mobileIdentifierKeys(identifier)) keys.add(`${AUTH_BACKUP_PREFIX}mobile:${key}`);
    return [...keys];
}

function authBackupKeysForUser(user) {
    const values = [
        user?.email,
        user?.emailAddress,
        user?.alternateEmail,
        user?.username,
        user?.loginId,
        user?.mobile,
        user?.phone,
        user?.mobileNumber,
        user?.phoneNumber,
        user?.contactNumber,
        user?.whatsapp,
        user?.whatsApp,
        user?.guardianMobile,
        user?.identifier
    ].filter(Boolean);
    const keys = new Set();
    for (const value of values) authBackupLookupKeys(value).forEach((key) => keys.add(key));
    return [...keys];
}

function safeAuthBackupRecord(user) {
    const record = normalizeUser({
        id: user.id,
        name: user.name,
        email: cleanEmail(user.email || user.emailAddress || ""),
        mobile: cleanMobile(user.mobile || user.phone || user.mobileNumber || user.phoneNumber || ""),
        identifier: user.identifier || user.primaryIdentifier || user.email || user.mobile || user.phone || "",
        authIdentifiers: Array.isArray(user.authIdentifiers) ? user.authIdentifiers.filter(Boolean) : [user.email, user.mobile, user.phone].filter(Boolean),
        phone: cleanMobile(user.phone || user.mobile || user.mobileNumber || user.phoneNumber || ""),
        role: normalizeRole(user.role),
        status: user.status || "Active",
        approvalStatus: user.approvalStatus || "Approved",
        passwordHash: user.passwordHash || "",
        ownPasswordCreated: Boolean(user.ownPasswordCreated),
        passwordCreated: Boolean(user.passwordCreated),
        isPasswordSet: Boolean(user.isPasswordSet),
        hasPassword: Boolean(user.hasPassword),
        firstLogin: Boolean(user.firstLogin),
        branch: user.branch || "",
        semester: user.semester || "",
        course: user.course || "",
        rollNumber: user.rollNumber || "",
        studentId: user.studentId || "",
        engilearnId: user.engilearnId || "",
        adminId: user.adminId || "",
        teacherId: user.teacherId || "",
        admissionYear: user.admissionYear || "",
        profilePhoto: user.profilePhoto || "",
        createdAt: user.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        toolHubAccess: user.toolHubAccess,
        repeatedQuestionsAccess: user.repeatedQuestionsAccess,
        repeatedQuestionsSemesterAccess: user.repeatedQuestionsSemesterAccess || {},
        subscriberVideoAccess: user.subscriberVideoAccess
    });
    delete record.otp;
    delete record.otpHash;
    delete record.otpPurpose;
    delete record.otpExpiresAt;
    delete record.passwordResetVerified;
    delete record.resetPasswordHash;
    delete record.refreshTokenHash;
    return record;
}

const AUTH_BACKUP_REQUEST_TIMEOUT_MS = Math.max(1000, Math.min(5000, Number(process.env.AUTH_BACKUP_REQUEST_TIMEOUT_MS || 3500)));

async function fetchWithTimeout(url, options = {}, timeoutMs = AUTH_BACKUP_REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { ...options, signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function upstashRedisCommand(parts) {
    if (!authBackupEnabled()) return null;
    const endpoint = `${AUTH_BACKUP_REDIS_URL}/${parts.map((part) => encodeURIComponent(String(part))).join("/")}`;
    const response = await fetchWithTimeout(endpoint, { headers: { Authorization: `Bearer ${AUTH_BACKUP_REDIS_TOKEN}` } });
    if (!response.ok) throw new Error(`Auth backup ${parts[0]} failed (${response.status})`);
    const payload = await response.json().catch(() => ({}));
    return payload?.result;
}

async function supabaseKvRequest(path, options = {}) {
    if (!supabaseAuthBackupEnabled()) return null;
    let response;
    try {
        response = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${path}`, {
            ...options,
            headers: {
                apikey: SUPABASE_SECRET_KEY,
                Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
                ...(options.headers || {})
            }
        });
    } catch (error) {
        // Supabase is a secondary auth backup. Stop retrying it on every request
        // when the network is unavailable; MongoDB remains the primary store.
        disableSupabaseAuthBackup(`network request failed: ${error?.message || "fetch failed"}`);
        throw new Error("Supabase auth backup network request failed");
    }
    if ([401, 403, 404].includes(response.status)) {
        disableSupabaseAuthBackup(`disabled (${response.status}); create ${SUPABASE_KV_TABLE} table and set Supabase service role key in Vercel`);
        return null;
    }
    if (!response.ok) throw new Error(`Supabase auth backup failed (${response.status})`);
    if (response.status === 204) return null;
    return response.json().catch(() => null);
}

async function supabaseSetAuthBackup(key, value) {
    await supabaseKvRequest(`${SUPABASE_KV_TABLE}?on_conflict=key`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Prefer: "resolution=merge-duplicates,return=minimal"
        },
        body: JSON.stringify({ key, value, updated_at: new Date().toISOString() })
    });
}

async function supabaseGetAuthBackup(key) {
    const rows = await supabaseKvRequest(`${SUPABASE_KV_TABLE}?key=eq.${encodeURIComponent(key)}&select=value`, {
        method: "GET"
    });
    return Array.isArray(rows) && rows[0] ? rows[0].value : null;
}

async function readSupabaseAuthUsers(routeName = "auth-users") {
    if (!supabaseAuthBackupEnabled()) return [];
    try {
        const rows = await supabaseKvRequest(
            `${SUPABASE_KV_TABLE}?key=like.${encodeURIComponent(`${AUTH_BACKUP_PREFIX}*`)}&select=key,value`,
            { method: "GET" }
        );
        return (Array.isArray(rows) ? rows : [])
            .filter((row) => row?.key !== SUPABASE_AUTH_SNAPSHOT_KEY && row?.value && typeof row.value === "object")
            .map((row) => row.value);
    } catch (error) {
        console.error(`[auth:${routeName}] Supabase account list read failed:`, error.message);
        return [];
    }
}

async function supabaseDeleteAuthBackup(key) {
    await supabaseKvRequest(`${SUPABASE_KV_TABLE}?key=eq.${encodeURIComponent(key)}`, {
        method: "DELETE",
        headers: { Prefer: "return=minimal" }
    });
}

function cloneAuthValue(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
}

function authSnapshotRecordKeys(record) {
    const keys = new Set();
    if (!record || typeof record !== "object") return keys;
    [record.id, record.engilearnId, record.studentId, record.teacherId, record.adminId].filter(Boolean).forEach((value) => keys.add(`id:${String(value).toLowerCase()}`));
    authUserIdentifiers(record).forEach((identifier) => {
        authBackupLookupKeys(identifier).forEach((key) => keys.add(key));
    });
    return keys;
}

function mergeAuthRecordArray(current = [], incoming = []) {
    const merged = Array.isArray(current) ? current.map(cloneAuthValue) : [];
    const seen = new Set();
    for (const item of merged) authSnapshotRecordKeys(item).forEach((key) => seen.add(key));
    for (const item of Array.isArray(incoming) ? incoming : []) {
        const keys = authSnapshotRecordKeys(item);
        if (!keys.size) keys.add(`raw:${JSON.stringify(item).slice(0, 200)}`);
        const exists = [...keys].some((key) => seen.has(key));
        if (!exists) {
            merged.push(cloneAuthValue(item));
            keys.forEach((key) => seen.add(key));
        }
    }
    return merged;
}

function normalizeAccountApprovalSettings(approval = {}) {
    const source = approval && typeof approval === "object" ? approval : {};
    const cleanSource = { ...source };
    delete cleanSource["student" + "Enabled"];
    return {
        ...cleanSource,
        enabled: false,
        teacherEnabled: false
    };
}
function safeAuthSnapshot(db) {
    const source = cleanRuntimeDb(db || {});
    ensureCollections(source);
    return {
        users: (source.users || []).map(safeAuthBackupRecord),
        signupRequests: cloneAuthValue(source.signupRequests || []),
        passwordResetRequests: cloneAuthValue(source.passwordResetRequests || []),
        sessions: cloneAuthValue(source.sessions || []),
        tokenBlacklist: cloneAuthValue(source.tokenBlacklist || []),
        settings: {
            ...(cloneAuthValue(source.settings || {})),
            accountApproval: normalizeAccountApprovalSettings(cloneAuthValue(source.settings?.accountApproval || {}))
        },
        updatedAt: new Date().toISOString()
    };
}

function mergeAuthSnapshotIntoDb(db, snapshot) {
    if (!db || !snapshot || typeof snapshot !== "object") return db;
    ensureCollections(db);
    db.users = mergeAuthRecordArray(db.users || [], snapshot.users || []).map(normalizeUser);
    db.signupRequests = mergeAuthRecordArray(db.signupRequests || [], snapshot.signupRequests || []);
    db.passwordResetRequests = mergeAuthRecordArray(db.passwordResetRequests || [], snapshot.passwordResetRequests || []);
    db.sessions = mergeAuthRecordArray(db.sessions || [], snapshot.sessions || []);
    db.tokenBlacklist = mergeAuthRecordArray(db.tokenBlacklist || [], snapshot.tokenBlacklist || []);
    db.settings = {
        ...(db.settings || {}),
        ...(snapshot.settings || {}),
        accountApproval: normalizeAccountApprovalSettings({
            ...(db.settings?.accountApproval || {}),
            ...(snapshot.settings?.accountApproval || {})
        })
    };
    return db;
}

async function backupAuthSnapshot(db, reason = "auth") {
    if (!supabaseAuthBackupEnabled() || !db) return false;
    try {
        await supabaseSetAuthBackup(SUPABASE_AUTH_SNAPSHOT_KEY, safeAuthSnapshot(db));
        return true;
    } catch (error) {
        if (!supabaseBackupDisabledReason) console.error(`[auth:${reason}] Supabase auth snapshot failed:`, error.message);
        return false;
    }
}

async function readSupabaseAuthSnapshot(routeName = "auth") {
    if (!supabaseAuthBackupEnabled()) return null;
    try {
        const snapshot = await supabaseGetAuthBackup(SUPABASE_AUTH_SNAPSHOT_KEY);
        return snapshot && typeof snapshot === "object" ? snapshot : null;
    } catch (error) {
        console.error(`[auth:${routeName}] Supabase auth snapshot read failed:`, error.message);
        return null;
    }
}
async function backupAuthUser(user, reason = "auth") {
    if ((!authBackupEnabled() && !supabaseAuthBackupEnabled()) || !user) return false;
    const record = safeAuthBackupRecord(user);
    const keys = authBackupKeysForUser(record);
    if (!keys.length) return false;
    let saved = false;

    if (authBackupEnabled()) {
        try {
            const payload = JSON.stringify(record);
            await Promise.all(keys.map((key) => upstashRedisCommand(["SET", key, payload])));
            saved = true;
        } catch (error) {
            console.error(`[auth:${reason}] Vercel auth backup failed:`, error.message);
        }
    }

    if (supabaseAuthBackupEnabled()) {
        try {
            await Promise.all(keys.map((key) => supabaseSetAuthBackup(key, record)));
            saved = true;
        } catch (error) {
            console.error(`[auth:${reason}] Supabase auth backup failed:`, error.message);
        }
    }

    return saved;
}

async function deleteAuthUserBackup(user) {
    if ((!authBackupEnabled() && !supabaseAuthBackupEnabled()) || !user) return false;
    const keys = authBackupKeysForUser(user);
    if (!keys.length) return false;
    let deleted = false;

    if (authBackupEnabled()) {
        try {
            await upstashRedisCommand(["DEL", ...keys]);
            deleted = true;
        } catch (error) {
            console.error("[auth:delete] Vercel auth backup delete failed:", error.message);
        }
    }

    if (supabaseAuthBackupEnabled()) {
        try {
            await Promise.all(keys.map((key) => supabaseDeleteAuthBackup(key)));
            deleted = true;
        } catch (error) {
            console.error("[auth:delete] Supabase auth backup delete failed:", error.message);
        }
    }

    return deleted;
}

async function findAuthUserBackup(identifier, role = null) {
    if (!authBackupEnabled() && !supabaseAuthBackupEnabled()) return null;
    const selectedRole = isAutomaticRoleValue(role) ? null : normalizeRole(role);
    const deadline = Date.now() + AUTH_BACKUP_REQUEST_TIMEOUT_MS * 2;
    for (const key of authBackupLookupKeys(identifier)) {
        if (Date.now() >= deadline) break;
        if (authBackupEnabled()) {
            try {
                const raw = await upstashRedisCommand(["GET", key]);
                if (raw) {
                    const record = typeof raw === "string" ? JSON.parse(raw) : raw;
                    const user = normalizeUser(record);
                    if (!selectedRole || normalizeRole(user.role) === selectedRole) return user;
                }
            } catch (error) {
                console.error("[auth:lookup] Vercel auth backup read failed:", error.message);
            }
        }

        if (supabaseAuthBackupEnabled()) {
            try {
                const record = await supabaseGetAuthBackup(key);
                if (record) {
                    const user = normalizeUser(record);
                    if (!selectedRole || normalizeRole(user.role) === selectedRole) return user;
                }
            } catch (error) {
                console.error("[auth:lookup] Supabase auth backup read failed:", error.message);
            }
        }
    }
    return null;
}

async function findAuthUserByIdentifierWithBackup(db, identifier, role = null) {
    const user = findAuthUserByIdentifier(db, identifier, role);
    if (user) return user;
    const backup = await findAuthUserBackup(identifier, role);
    if (!backup) return null;
    ensureCollections(db);
    const existing = findUserByIdentifier(db.users, backup.email || backup.mobile || identifier, backup.role);
    if (existing) return existing;
    db.users.push(backup);
    db.__authLookupRepaired = true;
    try {
        await upsertMongoAuthRecord("users", backup);
        await backupAuthUser(backup, "lookup-repair");
    } catch (error) {
        console.error("[auth:lookup] Persistent repair from auth backup failed:", error.message);
    }
    return backup;
}

function identifierOtpChannel(identifier) {
    const value = String(identifier || "").trim();
    if (isValidEmail(cleanEmail(value))) return "email";
    if (isValidMobile(cleanMobile(value))) return "sms";
    return "both";
}

function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function isValidMobile(mobile) {
    return /^\+?\d{10,15}$/.test(mobile);
}

function isStrongPassword(password) {
    return /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,72}$/.test(password);
}

function normalizeRole(role) {
    const value = String(role || "Student").toLowerCase();
    if (value === "admin") return "Admin";
    if (value === "teacher") return "Teacher";
    return "Student";
}

function normalizeUser(user) {
    user.role = normalizeRole(user.role);
    user.status = user.status || "Active";
    if (typeof user.isVerified !== "boolean") {
        user.isVerified = true;
    }
    user.isApproved = true;
    user.approvalStatus = "Approved";
    if (user.status === "Pending") user.status = "Active";
    user.branch = user.branch || "Computer Science & Engineering";
    user.semester = user.semester || "3";
    user.course = user.course || "";
    user.phone = user.phone || "";
    user.mobile = user.mobile || user.phone || "";
    user.admissionYear = user.admissionYear || "";
    user.about = user.about || "";
    if (user.role === "Admin") {
        const matchedAdmin = DEFAULT_ADMINS.find((admin) => {
            return admin.email.toLowerCase() === String(user.email || "").toLowerCase()
                || admin.adminId.toLowerCase() === String(user.adminId || "").toLowerCase();
        });
        user.adminId = matchedAdmin?.adminId || user.adminId || "ADMIN001";
        user.adminType = matchedAdmin?.adminType || user.adminType || (user.adminId === "ADMIN001" ? "main" : "content");
        user.department = user.department || matchedAdmin?.department || "LMS Control";
        user.designation = user.designation || matchedAdmin?.designation || "Administrator";
        user.permissions = user.permissions || matchedAdmin?.permissions || "Full website access";
    } else if (user.role === "Teacher") {
        user.teacherId = user.teacherId || `TEACHER${String(user.id || Date.now()).padStart(4, "0")}`;
        user.designation = user.designation || "Teacher";
        user.assignedSubjects = Array.isArray(user.assignedSubjects) ? user.assignedSubjects : [];
    } else {
        ensureStudentIdentity(user);
    }
    return user;
}

function signUser(user) {
    return jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: ACCESS_TOKEN_EXPIRES_IN });
}

function signRefreshToken(user, tokenId) {
    return jwt.sign({ id: user.id, tokenId }, REFRESH_TOKEN_SECRET, { expiresIn: `${REFRESH_TOKEN_EXPIRES_DAYS}d` });
}

function hashToken(value) {
    return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function refreshCookieOptions() {
    return {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
        maxAge: REFRESH_TOKEN_EXPIRES_DAYS * 24 * 60 * 60 * 1000,
        path: "/api/auth"
    };
}

async function issueAuthSession(res, db, user, message = "Login successful", req = null) {
    const tokenId = crypto.randomUUID();
    const refreshToken = signRefreshToken(user, tokenId);
    const accessToken = signUser(user);
    user.refreshTokenHash = hashToken(refreshToken);
    user.lastLogin = new Date().toISOString();
    user.failedLoginAttempts = 0;
    user.loginAttempts = 0;
    delete user.lockUntil;
    const session = {
        id: nextId(db.sessions || []),
        userId: user.id,
        role: user.role,
        tokenId,
        ip: req?.ip || req?.socket?.remoteAddress || "",
        userAgent: req?.headers?.["user-agent"] || "",
        createdAt: new Date().toISOString()
    };
    db.sessions = [session, ...(db.sessions || [])].slice(0, 250);
    const normalizedDb = writeDbLocal(cleanRuntimeDb(db));
    normalizedDb.__authOnly = true;
    const primarySaved = await persistAuthSessionToMongoImmediate(normalizedDb, user, session);
    if (primarySaved) {
        void backupAuthSnapshot(normalizedDb, "session-write");
    } else {
        const fallbackSaved = await backupAuthSnapshot(normalizedDb, "session-write-fallback");
        if (authStorageRequired() && !fallbackSaved) {
            const error = new Error("Account session storage is temporarily unavailable. Please try again.");
            error.statusCode = 503;
            throw error;
        }
    }
    // The Mongo session/user write above is durable. The per-user fallback copy
    // is redundant recovery data and can synchronize without blocking login.
    void backupAuthUser(user, "session");
    res.cookie(COOKIE_NAME, refreshToken, refreshCookieOptions());
    return res.json({ message, accessToken, token: accessToken, user: publicUser(user) });
}

function clearRefreshCookie(res) {
    res.clearCookie(COOKIE_NAME, { ...refreshCookieOptions(), maxAge: undefined });
}

function tokenFromRequest(req) {
    const header = req.headers.authorization || "";
    return header.startsWith("Bearer ") ? header.slice(7) : header;
}

function isTokenBlacklisted(db, token) {
    if (!token) return false;
    const hashed = hashToken(token);
    const now = Date.now();
    db.tokenBlacklist = (db.tokenBlacklist || []).filter((item) => {
        return !item.expiresAt || new Date(item.expiresAt).getTime() > now;
    });
    return db.tokenBlacklist.some((item) => item.tokenHash === hashed);
}

function generateOtp() {
    return String(crypto.randomInt(100000, 999999));
}

function otpChallengeId(user, purpose) {
    const email = cleanEmail(user?.email || user?.emailAddress || user?.username || "");
    const mobile = normalizeSmsRecipient(user?.mobile || user?.phone || user?.mobileNumber || "");
    const identity = email || mobile;
    if (!identity) return "";
    const key = `${String(purpose || "").trim()}|${normalizeRole(user?.role)}|${identity}`;
    return `engilearn:otp:${crypto.createHash("sha256").update(key).digest("hex")}`;
}

async function saveOtpChallenge(user, purpose) {
    const id = otpChallengeId(user, purpose);
    if (!id || !user?.otpHash) throw new Error("OTP challenge could not be saved");
    const challenge = {
        _id: id,
        purpose,
        role: normalizeRole(user.role),
        accountId: user.id ?? null,
        otpHash: user.otpHash,
        otpExpiresAt: new Date(user.otpExpiresAt),
        otpAttempts: Number(user.otpAttempts || 0),
        otpResendCount: Number(user.otpResendCount || 0),
        otpLastSentAt: user.otpLastSentAt,
        otpDelivery: user.otpDelivery || {},
        updatedAt: new Date()
    };

    if (isMongoReady()) {
        if (!otpChallengeIndexPromise) {
            otpChallengeIndexPromise = mongoose.connection.db.collection("otp_challenges")
                .createIndex({ otpExpiresAt: 1 }, { expireAfterSeconds: 0 })
                .catch((error) => {
                    otpChallengeIndexPromise = null;
                    throw error;
                });
        }
        await otpChallengeIndexPromise;
        await mongoose.connection.db.collection("otp_challenges").replaceOne({ _id: id }, challenge, { upsert: true });
        return true;
    }

    const lifetime = Math.max(60, otpExpiresMinutes() * 60);
    if (authBackupEnabled()) {
        await upstashRedisCommand(["SET", id, JSON.stringify(challenge), "EX", String(lifetime)]);
        return true;
    }
    if (supabaseAuthBackupEnabled()) {
        await supabaseSetAuthBackup(id, challenge);
        return true;
    }
    if (authStorageRequired()) {
        const error = new Error("Secure OTP storage is temporarily unavailable. Please try again.");
        error.statusCode = 503;
        throw error;
    }
    return false;
}

async function readOtpChallenge(user, purpose) {
    const id = otpChallengeId(user, purpose);
    if (!id) return null;
    if (isMongoReady()) {
        return mongoose.connection.db.collection("otp_challenges").findOne({ _id: id });
    }
    if (authBackupEnabled()) {
        const raw = await upstashRedisCommand(["GET", id]);
        if (!raw) return null;
        try { return typeof raw === "string" ? JSON.parse(raw) : raw; }
        catch { return null; }
    }
    if (supabaseAuthBackupEnabled()) return supabaseGetAuthBackup(id);
    return null;
}

async function deleteOtpChallenge(user, purpose) {
    const id = otpChallengeId(user, purpose);
    if (!id) return;
    if (isMongoReady()) {
        await mongoose.connection.db.collection("otp_challenges").deleteOne({ _id: id });
    } else if (authBackupEnabled()) {
        await upstashRedisCommand(["DEL", id]);
    } else if (supabaseAuthBackupEnabled()) {
        await supabaseDeleteAuthBackup(id);
    }
}

async function incrementOtpChallengeAttempts(challenge) {
    if (isMongoReady()) {
        const result = await mongoose.connection.db.collection("otp_challenges").updateOne(
            { _id: challenge._id, otpHash: challenge.otpHash, otpExpiresAt: { $gt: new Date() } },
            { $inc: { otpAttempts: 1 }, $set: { updatedAt: new Date() } }
        );
        return result.modifiedCount > 0;
    }
    challenge.otpAttempts = Number(challenge.otpAttempts || 0) + 1;
    challenge.updatedAt = new Date();
    if (authBackupEnabled()) {
        const ttl = Math.max(60, Math.ceil((new Date(challenge.otpExpiresAt).getTime() - Date.now()) / 1000));
        await upstashRedisCommand(["SET", challenge._id, JSON.stringify(challenge), "EX", String(ttl)]);
        return true;
    }
    if (supabaseAuthBackupEnabled()) {
        await supabaseSetAuthBackup(challenge._id, challenge);
        return true;
    }
    return false;
}

function otpText(otp) {
    return [
        "EngiLearn verification code",
        "",
        `Your one-time password is: ${otp}`,
        `This code expires in ${otpExpiresMinutes()} minutes.`,
        "",
        "Do not share this code with anyone. If you did not request it, you can safely ignore this email."
    ].join("\n");
}

function smsOtpText(otp) {
    const origin = String(process.env.OTP_WEB_ORIGIN || "www.engilearn-edu.online")
        .replace(/^https?:\/\//i, "")
        .replace(/\/$/, "");
    return `Your EngiLearn OTP is ${otp}. It expires in ${otpExpiresMinutes()} minutes.\n\n@${origin} #${otp}`;
}

function otpHtml(otp) {
    return `
        <div style="margin:0;padding:32px 16px;background:#f4f4f4;color:#111;font-family:Arial,sans-serif">
            <div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #ddd;border-radius:8px;overflow:hidden">
                <div style="padding:20px 24px;background:#111;color:#fff;font-size:20px;font-weight:700">EngiLearn</div>
                <div style="padding:28px 24px">
                    <h1 style="margin:0 0 12px;font-size:22px">Your verification code</h1>
                    <p style="margin:0 0 20px;color:#444;line-height:1.5">Use this one-time password to continue securely.</p>
                    <div style="margin:0 0 20px;padding:18px;text-align:center;background:#f4f4f4;border:1px solid #ddd;border-radius:6px;font-size:32px;font-weight:700;letter-spacing:8px">${otp}</div>
                    <p style="margin:0 0 8px;color:#444;line-height:1.5">This code expires in ${otpExpiresMinutes()} minutes.</p>
                    <p style="margin:0;color:#666;font-size:13px;line-height:1.5">Do not share this code with anyone. If you did not request it, you can safely ignore this email.</p>
                </div>
            </div>
        </div>`;
}

async function postJson(url, headers, body) {
    const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body)
    });
    const text = await response.text();
    if (!response.ok) {
        throw new Error(text || `${response.status} ${response.statusText}`);
    }
    return text;
}

async function postForm(url, headers, form) {
    const response = await fetch(url, {
        method: "POST",
        headers,
        body: form
    });
    const text = await response.text();
    if (!response.ok) {
        throw new Error(text || `${response.status} ${response.statusText}`);
    }
    return text;
}

function emailProviderConfigured() {
    if (EMAIL_PROVIDER === "mock") return true;
    if (EMAIL_PROVIDER === "none") return false;
    if (["gmail", "smtp", "nodemailer"].includes(EMAIL_PROVIDER)) return Boolean(process.env.EMAIL_USER && process.env.EMAIL_PASS);
    if (EMAIL_PROVIDER === "sendgrid") return Boolean(process.env.SENDGRID_API_KEY && (process.env.EMAIL_FROM || process.env.EMAIL_USER));
    if (EMAIL_PROVIDER === "brevo") return Boolean(process.env.BREVO_API_KEY && (process.env.EMAIL_FROM || process.env.EMAIL_USER));
    if (EMAIL_PROVIDER === "mailgun") return Boolean(process.env.MAILGUN_API_KEY && process.env.MAILGUN_DOMAIN && (process.env.EMAIL_FROM || process.env.EMAIL_USER));
    return false;
}

function smsProviderConfigured() {
    if (SMS_PROVIDER === "mock") return true;
    if (SMS_PROVIDER === "twilio") return Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && (process.env.TWILIO_FROM_NUMBER || process.env.TWILIO_PHONE_NUMBER));
    if (SMS_PROVIDER === "msg91") return Boolean(process.env.MSG91_AUTH_KEY && process.env.MSG91_TEMPLATE_ID);
    if (SMS_PROVIDER === "fast2sms") return Boolean(process.env.FAST2SMS_API_KEY);
    if (SMS_PROVIDER === "textlocal") return Boolean(process.env.TEXTLOCAL_API_KEY);
    return false;
}

function withOtpSendTimeout(promise, timeoutMs, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
async function sendEmailOtp(user, otp, purpose) {
    const recipient = cleanEmail(user?.email);
    if (EMAIL_PROVIDER === "mock") {
        if (!recipient || !isValidEmail(recipient)) {
            console.log(`[MOCK EMAIL OTP] ${purpose} skipped, no valid email for ${user?.mobile || "mobile-only signup"}: ${otp}`);
            return { channel: "email", provider: "mock", skipped: true, sent: false, reason: "No valid email on account" };
        }
        console.log(`[MOCK EMAIL OTP] ${purpose} for ${recipient}: ${otp}`);
        return { channel: "email", provider: "mock", sent: true, to: recipient };
    }

    if (EMAIL_PROVIDER === "none") {
        return { channel: "email", provider: "none", skipped: true, sent: false, reason: "Email delivery is disabled" };
    }

    if (!recipient || !isValidEmail(recipient)) {
        return { channel: "email", provider: EMAIL_PROVIDER, skipped: true, sent: false, reason: "No valid email on account" };
    }

    if (!emailProviderConfigured()) {
        return { channel: "email", provider: EMAIL_PROVIDER, skipped: true, sent: false, reason: "Email provider is not configured" };
    }

    const from = process.env.EMAIL_FROM || process.env.EMAIL_USER;
    const subject = `EngiLearn ${purpose.replace(/-/g, " ")} OTP`;
    const text = otpText(otp);
    const html = otpHtml(otp);

    if (EMAIL_PROVIDER === "sendgrid") {
        await postJson("https://api.sendgrid.com/v3/mail/send", {
            Authorization: `Bearer ${process.env.SENDGRID_API_KEY}`
        }, {
            personalizations: [{ to: [{ email: recipient }] }],
            from: { email: String(from).replace(/^.*<|>.*$/g, "").trim() || from },
            subject,
            content: [
                { type: "text/plain", value: text },
                { type: "text/html", value: html }
            ]
        });
        return { channel: "email", provider: "sendgrid", sent: true, to: recipient };
    }

    if (EMAIL_PROVIDER === "brevo") {
        await postJson("https://api.brevo.com/v3/smtp/email", {
            "api-key": process.env.BREVO_API_KEY
        }, {
            sender: { email: String(from).replace(/^.*<|>.*$/g, "").trim() || from, name: "EngiLearn" },
            to: [{ email: recipient }],
            subject,
            textContent: text,
            htmlContent: html
        });
        return { channel: "email", provider: "brevo", sent: true, to: recipient };
    }

    if (EMAIL_PROVIDER === "mailgun") {
        const form = new URLSearchParams();
        form.set("from", from);
        form.set("to", recipient);
        form.set("subject", subject);
        form.set("text", text);
        form.set("html", html);
        await postForm(`https://api.mailgun.net/v3/${process.env.MAILGUN_DOMAIN}/messages`, {
            Authorization: `Basic ${Buffer.from(`api:${process.env.MAILGUN_API_KEY}`).toString("base64")}`,
            "Content-Type": "application/x-www-form-urlencoded"
        }, form);
        return { channel: "email", provider: "mailgun", sent: true, to: recipient };
    }

    await transporter.sendMail({
        from,
        to: recipient,
        subject,
        text,
        html
    });
    return { channel: "email", provider: EMAIL_PROVIDER, sent: true, to: recipient };
}

function normalizeSmsRecipient(mobile) {
    const cleaned = cleanMobile(mobile);
    if (!cleaned) return "";
    if (cleaned.startsWith("+")) return cleaned;
    const digits = cleaned.replace(/\D/g, "");
    if (digits.length === 10) return `+91${digits}`;
    if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
    return cleaned;
}

async function sendSmsOtp(user, otp) {
    const to = normalizeSmsRecipient(user.mobile);
    if (!to) {
        return { channel: "sms", skipped: true, sent: false, reason: "No mobile number on account" };
    }

    if (SMS_PROVIDER === "mock") {
        console.log(`[MOCK SMS OTP] ${user.otpPurpose || "otp"} for ${to}: ${otp}`);
        return { channel: "sms", provider: "mock", sent: true, to };
    }

    if (SMS_PROVIDER === "twilio") {
        if (!process.env.TWILIO_ACCOUNT_SID || !process.env.TWILIO_AUTH_TOKEN || !(process.env.TWILIO_FROM_NUMBER || process.env.TWILIO_PHONE_NUMBER)) {
            return { channel: "sms", provider: "twilio", skipped: true, sent: false, reason: "Twilio provider is not configured" };
        }

        const twilio = require("twilio")(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
        await twilio.messages.create({
            body: smsOtpText(otp),
            from: process.env.TWILIO_FROM_NUMBER || process.env.TWILIO_PHONE_NUMBER,
            to
        });
        return { channel: "sms", provider: "twilio", sent: true, to };
    }

    if (SMS_PROVIDER === "msg91") {
        if (!smsProviderConfigured()) {
            return { channel: "sms", provider: "msg91", skipped: true, sent: false, reason: "MSG91 provider is not configured" };
        }
        const mobile = to.replace(/\D/g, "");
        await postJson(`https://api.msg91.com/api/v5/otp?template_id=${encodeURIComponent(process.env.MSG91_TEMPLATE_ID)}&mobile=${encodeURIComponent(mobile)}&authkey=${encodeURIComponent(process.env.MSG91_AUTH_KEY)}`, {}, { otp });
        return { channel: "sms", provider: "msg91", sent: true, to };
    }

    if (SMS_PROVIDER === "fast2sms") {
        if (!smsProviderConfigured()) {
            return { channel: "sms", provider: "fast2sms", skipped: true, sent: false, reason: "Fast2SMS provider is not configured" };
        }
        const form = new URLSearchParams();
        form.set("route", process.env.FAST2SMS_ROUTE || "otp");
        form.set("variables_values", otp);
        form.set("numbers", to.replace(/\D/g, "").slice(-10));
        if (process.env.FAST2SMS_SENDER_ID) form.set("sender_id", process.env.FAST2SMS_SENDER_ID);
        await postForm("https://www.fast2sms.com/dev/bulkV2", {
            Authorization: process.env.FAST2SMS_API_KEY,
            "Content-Type": "application/x-www-form-urlencoded"
        }, form);
        return { channel: "sms", provider: "fast2sms", sent: true, to };
    }

    if (SMS_PROVIDER === "textlocal") {
        if (!smsProviderConfigured()) {
            return { channel: "sms", provider: "textlocal", skipped: true, sent: false, reason: "Textlocal provider is not configured" };
        }
        const form = new URLSearchParams();
        form.set("apikey", process.env.TEXTLOCAL_API_KEY);
        form.set("numbers", to.replace(/\D/g, ""));
        form.set("sender", process.env.TEXTLOCAL_SENDER || "TXTLCL");
        form.set("message", smsOtpText(otp));
        await postForm("https://api.textlocal.in/send/", {
            "Content-Type": "application/x-www-form-urlencoded"
        }, form);
        return { channel: "sms", provider: "textlocal", sent: true, to };
    }

    return { channel: "sms", provider: SMS_PROVIDER, skipped: true, sent: false, reason: `Unsupported SMS provider: ${SMS_PROVIDER}` };
}

function otpResponseExtra(user, otp) {
    const delivery = user.otpDelivery || {};
    const sentChannels = Object.entries(delivery)
        .filter(([, result]) => result?.sent)
        .map(([channel, result]) => ({ channel, provider: result.provider || "configured", to: result.to }));

    if (sentChannels.length) {
        const mockOnly = sentChannels.every((item) => item.provider === "mock");
        return {
            deliveryMode: mockOnly ? "mock" : "real",
            sentChannels,
            deliveryNote: mockOnly
                ? "OTP generated for local testing. Check the backend terminal."
                : "OTP sent successfully."
        };
    }

    return {
        deliveryMode: "provider-missing",
        deliveryNote: "OTP could not be sent right now. Please try again or contact EngiLearn support.",
        delivery
    };
}

function smsDeliveryOk(user) {
    return Boolean(user?.otpDelivery?.sms?.sent);
}

function emailDeliveryOk(user) {
    return Boolean(user?.otpDelivery?.email?.sent);
}

function otpDeliveryOk(user) {
    return Boolean(user?.otpDelivery?.email?.sent || user?.otpDelivery?.sms?.sent);
}

function otpDeliveryFailedBody(user) {
    const smsFailure = user?.otpDelivery?.sms?.error || user?.otpDelivery?.sms?.reason || "";
    const emailFailure = user?.otpDelivery?.email?.error || user?.otpDelivery?.email?.reason || "";
    const isTrialNumberBlocked = /unverified|Trial accounts/i.test(smsFailure);
    const onlyEmailAttempted = user?.otpDelivery?.email && !user?.otpDelivery?.sms;
    const emailAuthFailed = /Username and Password not accepted|Invalid login|BadCredentials|EAUTH/i.test(emailFailure);

    return {
        message: onlyEmailAttempted
            ? emailAuthFailed
                ? "Email OTP could not be sent right now. Please try again or contact EngiLearn support."
                : "Email OTP could not be sent right now. Please try again or contact EngiLearn support."
            : isTrialNumberBlocked
            ? "Mobile OTP could not be sent to this number. Please verify the number or use email OTP."
            : "Mobile OTP could not be sent right now. Please check the mobile number or try again.",
        ...otpResponseExtra(user, "")
    };
}

function otpDeliveryFailedResponse(res, user) {
    return res.status(502).json(otpDeliveryFailedBody(user));
}

function otpCooldownSeconds(user) {
    if (!user?.otpLastSentAt) return 0;
    const sentAt = new Date(user.otpLastSentAt).getTime();
    if (!Number.isFinite(sentAt)) return 0;
    const elapsed = Math.floor((Date.now() - sentAt) / 1000);
    return Math.max(0, OTP_RESEND_COOLDOWN_SECONDS - elapsed);
}

function otpCooldownResponse(res, user) {
    const waitSeconds = otpCooldownSeconds(user);
    return res.status(429).json({
        message: `Please wait ${waitSeconds} seconds before requesting another OTP.`,
        waitSeconds
    });
}

async function setOtp(user, purpose, { incrementResend = false, preferredChannel = "both" } = {}) {
    const otp = generateOtp();
    user.otpHash = await bcrypt.hash(otp, 10);
    user.otpPurpose = purpose;
    const expiresMinutes = otpExpiresMinutes();
    user.otpExpiresAt = new Date(Date.now() + expiresMinutes * 60 * 1000).toISOString();
    user.otpAttempts = 0;
    user.otpResendCount = incrementResend ? Number(user.otpResendCount || 0) + 1 : 0;
    user.otpLastSentAt = new Date().toISOString();
    user.otpDelivery = {};
    const hasEmailRecipient = Boolean(cleanEmail(user?.email) && isValidEmail(cleanEmail(user.email)));
    const hasSmsRecipient = Boolean(normalizeSmsRecipient(user?.mobile));
    const smsOnlyAdmin = requiresTwilioAdminLogin(user) && preferredChannel === "sms";
    const sendEmail = preferredChannel === "both" || preferredChannel === "email" || (preferredChannel === "sms" && hasEmailRecipient);
    const sendSms = preferredChannel === "both" || preferredChannel === "sms" || (!smsOnlyAdmin && preferredChannel === "email" && !hasEmailRecipient && hasSmsRecipient);
    const deliveryTasks = [];
    if (sendEmail) {
        deliveryTasks.push((async () => {
            try {
                user.otpDelivery.email = await sendEmailOtp(user, otp, purpose);
            } catch (error) {
                user.otpDelivery.email = { channel: "email", sent: false, error: error.message };
                console.error("Email OTP failed:", error.message);
            }
        })());
    }
    if (sendSms) {
        deliveryTasks.push((async () => {
            try {
                user.otpDelivery.sms = await sendSmsOtp(user, otp);
            } catch (error) {
                const trialBlocked = /unverified|Trial accounts/i.test(error.message || "");
                if (trialBlocked && process.env.NODE_ENV !== "production") {
                    const to = normalizeSmsRecipient(user.mobile);
                    console.log(`[MOCK SMS OTP FALLBACK] ${purpose} for ${to || user.mobile || "mobile"}: ${otp}`);
                    user.otpDelivery.sms = {
                        channel: "sms",
                        provider: "mock",
                        sent: true,
                        to,
                        fallbackReason: "Twilio trial blocked this unverified number; mock SMS used for local testing."
                    };
                } else {
                    user.otpDelivery.sms = { channel: "sms", sent: false, error: error.message };
                    console.error("SMS OTP failed:", error.message);
                }
            }
        })());
    }
    const configuredOtpDeliveryTimeoutMs = Number(process.env.OTP_DELIVERY_TIMEOUT_MS);
    const otpDeliveryTimeoutMs = Math.min(2000, Math.max(500,
        Number.isFinite(configuredOtpDeliveryTimeoutMs) ? configuredOtpDeliveryTimeoutMs : 2000
    ));
    await Promise.race([
        Promise.all(deliveryTasks),
        new Promise((resolve) => setTimeout(resolve, otpDeliveryTimeoutMs))
    ]);
    await saveOtpChallenge(user, purpose);
    return otp;
}

function clearOtp(user, purpose = user?.otpPurpose) {
    const cleanup = purpose ? deleteOtpChallenge(user, purpose) : Promise.resolve();
    cleanup.catch((error) => {
        console.error(`[auth:otp-clear] Challenge cleanup failed: ${error.message}`);
    });
    delete user.otpHash;
    delete user.otpPurpose;
    delete user.otpExpiresAt;
    delete user.otpDelivery;
    delete user.otpLastSentAt;
    user.otpAttempts = 0;
    user.otpResendCount = 0;
    return cleanup;
}

function resetExpiredOtpWindow(user) {
    if (user?.otpExpiresAt && new Date(user.otpExpiresAt).getTime() <= Date.now()) {
        clearOtp(user);
    }
}

async function verifyOtpForUser(user, otp, purpose) {
    let challenge = null;
    try {
        challenge = await readOtpChallenge(user, purpose);
    } catch (error) {
        console.error(`[auth:otp-verify] Durable challenge read failed: ${error.message}`);
        const storageError = new Error("OTP verification is temporarily unavailable. Please try again.");
        storageError.statusCode = 503;
        throw storageError;
    }
    const active = challenge || (user?.otpPurpose === purpose ? user : null);
    if (!active?.otpHash || (challenge ? challenge.purpose !== purpose : user.otpPurpose !== purpose)) {
        return { ok: false, message: "OTP was not requested for this action" };
    }

    const expiresAt = new Date(active.otpExpiresAt || 0).getTime();
    if (!expiresAt || expiresAt < Date.now()) {
        return { ok: false, message: "OTP expired. Please request a new one." };
    }

    if (Number(active.otpAttempts || 0) >= OTP_MAX_ATTEMPTS) {
        return { ok: false, message: "Too many OTP attempts. Please request a new OTP." };
    }

    const valid = await bcrypt.compare(String(otp || ""), active.otpHash);
    if (!valid) {
        user.otpAttempts = Number(active.otpAttempts || 0) + 1;
        if (challenge) await incrementOtpChallengeAttempts(challenge);
        return { ok: false, message: "Invalid OTP" };
    }

    return { ok: true };
}

async function requireAuth(req, res, next) {
    const token = tokenFromRequest(req);

    if (!token) {
        return res.status(401).json({ message: "Login required" });
    }

    try {
        req.auth = jwt.verify(token, JWT_SECRET);
    } catch (error) {
        return res.status(401).json({ message: "Invalid or expired login" });
    }

    let db;
    try {
        // Serverless instances can retain an old local snapshot after another
        // instance completes OTP login. Read the durable auth snapshot so the
        // newly issued token and its account are checked against current state.
        // The auth snapshot can be missing an account even while its durable
        // role collection still has it. Merge the user/admin collections into
        // the fresh auth view before deciding that a signed-in account vanished.
        db = await readMongoAdminUsersDb({ includeSupabaseBackup: false }) || readDb();
    } catch (error) {
        console.error("[auth-required] Mongo auth-state read failed:", error.message);
        return res.status(503).json({ message: "Could not check your login right now. Please retry." });
    }

    try {
        if (isTokenBlacklisted(db, token)) {
            return res.status(401).json({ message: "Token has been logged out" });
        }
        const user = db.users.find((item) => Number(item.id) === Number(req.auth.id))
            || (() => {
                // Access tokens are signed by us and carry the verified email
                // and role. Recover old sessions whose account id was changed
                // by account normalization, but only when that identity maps
                // to exactly one active record of the same role.
                const signedEmail = cleanEmail(req.auth.email || "");
                const signedRole = normalizeRole(req.auth.role);
                if (!signedEmail || !signedRole) return null;
                const matches = db.users.filter((item) => cleanEmail(item.email || "") === signedEmail
                    && normalizeRole(item.role) === signedRole);
                return matches.length === 1 ? matches[0] : null;
            })();
        if (!user) {
            return res.status(401).json({ message: "Login account was not found" });
        }
        if (user.status === "Blocked" || user.accountArchived === true) {
            return res.status(403).json({ message: "This account is blocked or archived" });
        }
        req.currentUser = user;
        next();
    } catch (error) {
        console.error("[auth-required] Token authorization failed:", error.message);
        return res.status(401).json({ message: "Invalid or expired login" });
    }
}

function requireAdmin(req, res, next) {
    const user = req.currentUser;

    if (!user || normalizeRole(user.role) !== "Admin") {
        return res.status(403).json({ message: "Admin access required" });
    }

    if (user.status === "Blocked" || user.accountArchived === true) {
        return res.status(403).json({ message: "This admin account is blocked" });
    }

    req.currentUser = user;
    next();
}

function isMainAdmin(user) {
    return String(user?.adminId || "").toUpperCase() === "ADMIN001" || String(user?.adminType || "").toLowerCase() === "main";
}

function requiresTwilioAdminLogin(user) {
    return false;
}
function isPyqManager(user) {
    const adminType = String(user?.adminType || "").toLowerCase();
    return isMainAdmin(user) || adminType === "academic" || adminType === "content";
}

function requirePyqAdmin(req, res, next) {
    if (!isPyqManager(req.currentUser)) {
        return res.status(403).json({ message: "Admin access required for PYQ management" });
    }
    next();
}

function normalizePyqKeyValue(value) {
    return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function parsePyqBranchList(value) {
    if (Array.isArray(value)) {
        return value.map((item) => String(item || "").trim()).filter(Boolean);
    }
    return String(value || "").split(",").map((item) => item.trim()).filter(Boolean);
}

const pyqBranchAliasMap = new Map(Object.entries({
    cse: "cse", cs: "cse", cd: "cse", csbs: "cse", csit: "cse", "computer science": "cse", "computer science engineering": "cse", "computer science engg": "cse", "computer science design": "cse", "computer science business systems": "cse", "computer science information technology": "cse",
    it: "it", "information technology": "it",
    ece: "ece", ec: "ece", "electronics communication": "ece", "electronics and communication": "ece",
    mech: "mech", me: "mech", "mechanical engineering": "mech",
    civil: "civil", ce: "civil", "civil engineering": "civil",
    eee: "eee", ee: "eee", "electrical electronics": "eee", "electrical and electronics": "eee",
    ai: "ai", ad: "ai", al: "ai", aiml: "ai", aids: "ai", aiads: "ai", "ai ml": "ai", "artificial intelligence": "ai", "ai machine learning": "ai", "artificial intelligence machine learning": "ai", "artificial intelligence data science": "ai",
    ds: "ds", sd: "ds", "data science": "ds",
    cyber: "cyber", cy: "cyber", is: "cyber", "cyber security": "cyber", "information security": "cyber",
    chemical: "chemical", chem: "chemical", ch: "chemical", "chemical engineering": "chemical",
    auto: "auto", au: "auto", "automobile engineering": "auto",
    production: "production", prod: "production", "production engineering": "production",
    aero: "aero", "aeronautical engineering": "aero",
    bme: "bme", "biomedical engineering": "bme",
    iot: "iot", io: "iot", "cse iot": "iot", "internet of things": "iot", "iot embedded systems": "iot", "iot and embedded systems": "iot",
    mechatronics: "mechatronics", rm: "mechatronics", "mech mechatronics": "mechatronics", "robotics mechatronics": "mechatronics",
    power: "power", "power electronics": "power",
    instrumentation: "instrumentation", inst: "instrumentation",
    env: "env", environmental: "env", "environmental engineering": "env",
    arch: "arch", architecture: "arch",
    metallurgy: "metallurgy", metal: "metallurgy", mm: "metallurgy", "metallurgical engineering": "metallurgy", "metallurgy materials": "metallurgy",
    mining: "mining", mi: "mining", "mining engineering": "mining",
    textile: "textile", tx: "textile", "textile technology": "textile",
    petroleum: "petroleum", petro: "petroleum", "petroleum engineering": "petroleum",
    food: "food", ft: "food", "food technology": "food",
    robotics: "robotics", robot: "robotics", "robotics engineering": "robotics",
    nano: "nano", nanotechnology: "nano",
    marine: "marine", "marine engineering": "marine"
}));

function canonicalPyqBranchKey(value) {
    const key = normalizePyqKeyValue(value).replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();
    if (!key) return "";
    if (key === "all" || key === "all branches" || key === "all b tech branches") return "all";
    return pyqBranchAliasMap.get(key) || key;
}

function pyqBranchKeys(item) {
    const rawBranches = [
        ...parsePyqBranchList(item?.branchIds),
        item?.branchId,
        ...parsePyqBranchList(item?.branchNames),
        item?.branch
    ].filter(Boolean);
    const normalized = rawBranches.map(canonicalPyqBranchKey).filter(Boolean);
    if (!normalized.length) return ["all"];
    if (normalized.includes("all")) {
        return ["all"];
    }
    return [...new Set(normalized)].sort();
}

function pyqSubjectKey(item) {
    const code = normalizePyqKeyValue(item?.subjectCode || item?.code).replace(/[^a-z0-9]/g, "");
    const subject = normalizePyqKeyValue(item?.subject || item?.title);
    if (code && subject) return `code:${code}|subject:${subject}`;
    if (code) return `code:${code}`;
    return `subject:${subject}`;
}

function pyqAcademicKey(item) {
    return [
        String(item?.semester || "").replace(/[^\d]/g, ""),
        pyqSubjectKey(item),
        String(item?.year || "").trim(),
        normalizePyqKeyValue(item?.session || item?.examSession || "")
    ].join("|");
}

function pyqBranchesOverlap(first, second) {
    const firstBranches = pyqBranchKeys(first);
    const secondBranches = pyqBranchKeys(second);
    if (firstBranches.includes("all") || secondBranches.includes("all")) return true;
    return firstBranches.some((branch) => secondBranches.includes(branch));
}

function pyqDuplicateKey(item) {
    return `${pyqBranchKeys(item).join(",")}|${pyqAcademicKey(item)}`;
}

function findPyqDuplicate(db, item, ignoreId = null) {
    const key = pyqAcademicKey(item);
    return (db.content || []).find((content) => (
        content.id !== ignoreId
        && String(content.type || "").toLowerCase().includes("pyq")
        && pyqAcademicKey(content) === key
        && pyqBranchesOverlap(content, item)
    ));
}

function requireStudent(req, res, next) {
    const user = req.currentUser;

    if (!user || normalizeRole(user.role) !== "Student") {
        return res.status(403).json({ message: "Student access required" });
    }

    if (user.status === "Blocked" || user.accountArchived === true) {
        return res.status(403).json({ message: "This account is blocked" });
    }

    req.currentUser = user;
    next();
}

function requireTeacher(req, res, next) {
    const user = req.currentUser;

    if (!user || normalizeRole(user.role) !== "Teacher") {
        return res.status(403).json({ message: "Teacher access required" });
    }

    if (user.status === "Blocked" || user.accountArchived === true) {
        return res.status(403).json({ message: "This account is blocked" });
    }

    req.currentUser = user;
    next();
}

function nextId(items) {
    return items.length ? Math.max(...items.map((item) => Number(item.id) || 0)) + 1 : 1;
}

function nextUniqueAccountId(records = []) {
    const existing = new Set((Array.isArray(records) ? records : []).map((record) => String(record?.id || "")));
    let id;
    do {
        // Keep numeric IDs compatible with existing routes while avoiding
        // collisions between simultaneous Vercel function instances.
        id = Math.floor(Date.now() / 1000) * 1000000 + crypto.randomInt(0, 1000000);
    } while (!Number.isSafeInteger(id) || existing.has(String(id)));
    return id;
}

const VISIT_HISTORY_LIMIT = Math.max(100, Number(process.env.VISIT_HISTORY_LIMIT || 5000));

function cleanVisitText(value, maxLength = 500) {
    return String(value ?? "").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function requestClientIp(req) {
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    return forwarded || req.headers["x-real-ip"] || req.socket?.remoteAddress || req.ip || "";
}

function detectVisitDevice(userAgent = "") {
    const ua = String(userAgent);
    const lower = ua.toLowerCase();
    const browser = /edg\//i.test(ua) ? "Microsoft Edge"
        : /opr\//i.test(ua) ? "Opera"
        : /chrome|crios/i.test(ua) ? "Chrome"
        : /firefox|fxios/i.test(ua) ? "Firefox"
        : /safari/i.test(ua) ? "Safari"
        : "Unknown";
    const osName = /windows/i.test(ua) ? "Windows"
        : /android/i.test(ua) ? "Android"
        : /iphone|ipad|ipod/i.test(ua) ? "iOS/iPadOS"
        : /mac os|macintosh/i.test(ua) ? "macOS"
        : /linux/i.test(ua) ? "Linux"
        : "Unknown";
    const deviceType = /ipad|tablet/i.test(lower) ? "Tablet"
        : /mobi|iphone|android/i.test(lower) ? "Mobile"
        : "Desktop";
    return { browser, osName, deviceType };
}

function normalizeVisitPayload(req) {
    const now = new Date().toISOString();
    const body = req.body || {};
    const user = body.user && typeof body.user === "object" ? body.user : {};
    const userAgent = cleanVisitText(body.userAgent || req.headers["user-agent"], 900);
    const detected = detectVisitDevice(userAgent);
    const connection = body.connection && typeof body.connection === "object" ? body.connection : {};
    const screen = body.screen && typeof body.screen === "object" ? body.screen : {};
    const viewport = body.viewport && typeof body.viewport === "object" ? body.viewport : {};
    return {
        visitorId: cleanVisitText(body.visitorId || crypto.randomUUID(), 80),
        sessionId: cleanVisitText(body.sessionId || crypto.randomUUID(), 80),
        userId: cleanVisitText(user.id || body.userId || "", 80),
        userName: cleanVisitText(user.name || body.userName || "Guest", 120),
        userEmail: cleanVisitText(user.email || body.userEmail || "", 180).toLowerCase(),
        userRole: cleanVisitText(user.role || body.userRole || "Guest", 60),
        pageTitle: cleanVisitText(body.title || body.pageTitle || "EngiLearn", 180),
        page: cleanVisitText(body.path || body.page || req.headers.referer || "/", 350),
        url: cleanVisitText(body.url || req.headers.referer || "", 900),
        referrer: cleanVisitText(body.referrer || req.headers.referer || "", 900),
        theme: cleanVisitText(body.theme || "", 80),
        language: cleanVisitText(body.language || req.headers["accept-language"] || "", 140),
        timezone: cleanVisitText(body.timezone || "", 120),
        platform: cleanVisitText(body.platform || "", 180),
        userAgent,
        ipAddress: cleanVisitText(requestClientIp(req), 120),
        browser: cleanVisitText(body.browser || detected.browser, 80),
        os: cleanVisitText(body.os || detected.osName, 80),
        deviceType: cleanVisitText(body.deviceType || detected.deviceType, 60),
        screen: {
            width: Number(screen.width || 0),
            height: Number(screen.height || 0),
            pixelRatio: Number(screen.pixelRatio || body.pixelRatio || 1)
        },
        viewport: {
            width: Number(viewport.width || 0),
            height: Number(viewport.height || 0)
        },
        connection: {
            effectiveType: cleanVisitText(connection.effectiveType || "", 40),
            downlink: Number(connection.downlink || 0),
            rtt: Number(connection.rtt || 0),
            saveData: Boolean(connection.saveData)
        },
        createdAt: now,
        updatedAt: now
    };
}

function formatEngiLearnStudentId(seed) {
    const numeric = Number.parseInt(String(seed ?? "").replace(/\D/g, ""), 10);
    const value = Number.isFinite(numeric) && numeric > 0 ? numeric : 1;
    return `EL-${String(value).padStart(2, "0")}`;
}

function isGeneratedStudentId(value) {
    const text = String(value || "").trim();
    return !text || /^ROLL\d{4,}$/i.test(text) || /^EN\d+$/i.test(text) || /^Student Account$/i.test(text);
}

function nextStudentAccountId(db) {
    const existingNumbers = (db.users || [])
        .filter((user) => normalizeRole(user.role) === "Student")
        .flatMap((user) => [user.studentId, user.engilearnId, user.rollNumber])
        .map((value) => /^EL-?(\d+)$/i.exec(String(value || "").trim()))
        .filter(Boolean)
        .map((match) => Number(match[1]))
        .filter((value) => Number.isFinite(value) && value > 0);
    const nextNumber = existingNumbers.length
        ? Math.max(...existingNumbers) + 1
        : (db.users || []).filter((user) => normalizeRole(user.role) === "Student").length + 1;
    return formatEngiLearnStudentId(nextNumber);
}

function ensureStudentIdentity(user, sequence = null) {
    if (!user || normalizeRole(user.role) !== "Student") return user;
    const existing = [user.studentId, user.engilearnId, user.rollNumber]
        .map((value) => String(value || "").trim())
        .find((value) => value && !isGeneratedStudentId(value));
    const accountId = existing ? existing.replace(/^EL(?=\d)/i, "EL-").toUpperCase() : formatEngiLearnStudentId(sequence || user.id || Date.now());
    user.studentId = user.studentId && !isGeneratedStudentId(user.studentId) ? String(user.studentId).trim().toUpperCase() : accountId;
    user.engilearnId = user.engilearnId && !isGeneratedStudentId(user.engilearnId) ? String(user.engilearnId).trim().toUpperCase() : accountId;
    user.rollNumber = user.rollNumber && !isGeneratedStudentId(user.rollNumber) ? String(user.rollNumber).trim().toUpperCase() : accountId;
    const photoUrl = String(user.photoUrl || user.profilePhoto || user.avatarUrl || "").trim();
    user.photoUrl = photoUrl;
    user.profilePhoto = photoUrl;
    return user;
}

function immutableStudentIdentity(user) {
    if (!user || normalizeRole(user.role) !== "Student") return null;
    ensureStudentIdentity(user);
    const accountId = [user.studentId, user.engilearnId, user.rollNumber]
        .map((value) => String(value || "").trim())
        .find((value) => value && !isGeneratedStudentId(value));
    return accountId ? accountId.replace(/^EL(?=\d)/i, "EL-").toUpperCase() : null;
}

function restoreImmutableStudentIdentity(user, accountId) {
    if (!user || normalizeRole(user.role) !== "Student") return user;
    const stableId = String(accountId || "").trim().replace(/^EL(?=\d)/i, "EL-").toUpperCase();
    if (!stableId) return ensureStudentIdentity(user);
    user.studentId = stableId;
    user.engilearnId = stableId;
    user.rollNumber = stableId;
    return user;
}

function isApprovedAdmin(user) {
    const adminId = String(user.adminId || "").toLowerCase();
    const email = String(user.email || "").toLowerCase();
    return DEFAULT_ADMIN_IDS.has(adminId) || DEFAULT_ADMIN_EMAILS.has(email);
}

function ensureAdminAccounts(db) {
    const studentsAndApprovedAdmins = (db.users || []).map((user) => {
        const normalized = normalizeUser(user);
        if (normalized.role === "Admin" && !isApprovedAdmin(normalized)) {
            normalized.role = "Student";
            ensureStudentIdentity(normalized);
            normalized.activity = "Converted to student because only three admin accounts are allowed";
            delete normalized.adminId;
            delete normalized.permissions;
        }
        return normalized;
    });

    const usersById = new Map(studentsAndApprovedAdmins.map((user) => [Number(user.id), user]));
    const users = [...studentsAndApprovedAdmins];

    DEFAULT_ADMINS.forEach((admin) => {
        const existing = users.find((user) => {
            return String(user.email || "").toLowerCase() === admin.email.toLowerCase()
                || String(user.adminId || "").toLowerCase() === admin.adminId.toLowerCase();
        });

        if (existing) {
            const before = JSON.stringify({
                name: existing.name,
                email: existing.email,
                mobile: existing.mobile,
                phone: existing.phone,
                adminId: existing.adminId,
                role: existing.role,
                status: existing.status,
                adminType: existing.adminType,
                department: existing.department,
                designation: existing.designation,
                permissions: existing.permissions,
                ownPasswordCreated: existing.ownPasswordCreated,
                mustSetPassword: existing.mustSetPassword
            });
            existing.name = existing.name || admin.name;
            existing.email = admin.email;
            existing.mobile = admin.mobile || existing.mobile || "";
            existing.phone = admin.mobile || existing.phone || "";
            existing.adminId = admin.adminId;
            existing.role = "Admin";
            existing.status = existing.status || "Active";
            existing.adminType = admin.adminType;
            existing.department = admin.department;
            existing.designation = admin.designation;
            existing.permissions = admin.permissions;
            if ((!existing.ownPasswordCreated && !existing.mustSetPassword) || hasKnownPresetPassword(existing, DEFAULT_ADMIN_PASSWORDS)) {
                requireOwnPassword(existing, "Admin must create an own password with OTP");
            }
            normalizeUser(existing);
            const after = JSON.stringify({
                name: existing.name,
                email: existing.email,
                mobile: existing.mobile,
                phone: existing.phone,
                adminId: existing.adminId,
                role: existing.role,
                status: existing.status,
                adminType: existing.adminType,
                department: existing.department,
                designation: existing.designation,
                permissions: existing.permissions,
                ownPasswordCreated: existing.ownPasswordCreated,
                mustSetPassword: existing.mustSetPassword
            });
            if (before !== after) db.__authLookupRepaired = true;
            usersById.set(Number(existing.id), existing);
            return;
        }

        const nextAdminId = nextId([...usersById.values()]);
        const newAdmin = buildDefaultAdmin(admin, nextAdminId);
        db.__authLookupRepaired = true;
        usersById.set(Number(newAdmin.id), newAdmin);
    });

    DEFAULT_ADMINS.forEach((admin) => {
        const matches = [...usersById.values()].filter((user) => {
            return normalizeRole(user.role) === "Admin"
                && (String(user.adminId || "").toLowerCase() === admin.adminId.toLowerCase()
                    || String(user.email || "").toLowerCase() === admin.email.toLowerCase());
        });
        if (matches.length <= 1) return;
        const preferred = matches.find((user) => String(user.email || "").toLowerCase() === admin.email.toLowerCase())
            || matches.find((user) => String(user.adminId || "").toLowerCase() === admin.adminId.toLowerCase())
            || matches[0];
        matches.forEach((user) => {
            if (Number(user.id) === Number(preferred.id)) return;
            usersById.delete(Number(user.id));
            db.__authLookupRepaired = true;
        });
    });
    db.users = [...usersById.values()].sort((a, b) => Number(a.id) - Number(b.id));
}

function ensureCollections(db) {
    ensureAdminAccounts(db);
    db.subjects = db.subjects || [];
    db.contacts = db.contacts || [];
    db.visits = db.visits || [];
    db.lectures = db.lectures || [];
    db.assignments = db.assignments || [];
    db.submissions = db.submissions || [];
    db.liveClasses = db.liveClasses || [];
    db.watchHistory = db.watchHistory || [];
    db.bookmarks = db.bookmarks || [];
    db.attendance = db.attendance || [];
    db.marks = db.marks || [];
    db.sessions = db.sessions || [];
    db.tokenBlacklist = db.tokenBlacklist || [];
    db.signupRequests = db.signupRequests || [];
    db.passwordResetRequests = db.passwordResetRequests || [];
    const now = Date.now();
    for (const record of [...db.users, ...db.signupRequests]) {
        if (record?.otpExpiresAt && new Date(record.otpExpiresAt).getTime() <= now) {
            clearOtp(record);
        }
    }
    db.passwordResetRequests = db.passwordResetRequests.filter((record) => {
        return !record.expiresAt || new Date(record.expiresAt).getTime() > now;
    });
    db.adminLogs = db.adminLogs || [];
    db.settings = {
        announcement: "Welcome to EngiLearn LMS",
        darkMode: false,
        sections: {
            videos: true,
            pyq: true,
            tools: true,
            prompts: true
        },
        visibility: {
            videos: true,
            pyq: true,
            tools: true,
            prompts: true
        },
        aiToolCategories: {},
        subscription: {
            videos: true,
            title: "Subscriber Video Library",
            description: "Open all premium and subscriber-ready lectures in the learning player."
        },
        accountApproval: {
            enabled: true,
            teacherEnabled: true
        },
        toolHub: {
            visible: true,
            accessMode: "paid",
            price: 100,
            qrImage: "",
            upiId: "",
            payeeName: "EngiLearn",
            instructions: "Pay Rs. 100 first, then unlock Tool Hub tools on this device."
        },
        repeatedQuestions: {
            visible: true,
            accessMode: "paid",
            price: 100
        },
        themeEngine: {
            activeTheme: "nothing-os",
            defaultTheme: "nothing-os",
            allowUserPreference: true,
            allowPreview: true,
            updatedAt: new Date().toISOString(),
            customThemes: []
        },
        ...(db.settings || {})
    };
    db.settings.sections = {
        videos: true,
        pyq: true,
        tools: true,
        prompts: true,
        ...(db.settings.sections || {})
    };
    db.settings.visibility = {
        videos: true,
        pyq: true,
        tools: true,
        prompts: true,
        ...(db.settings.visibility || {})
    };
    db.settings.aiToolCategories = {
        ...(db.settings.aiToolCategories || {})
    };
    db.settings.accountApproval = normalizeAccountApprovalSettings(db.settings.accountApproval || {});
    db.settings.subscription = {
        videos: true,
        title: "Subscriber Video Library",
        description: "Open all premium and subscriber-ready lectures in the learning player.",
        ...(db.settings.subscription || {})
    };
    db.settings.toolHub = {
        visible: boolValue(db.settings.toolHub?.visible, true),
        accessMode: db.settings.toolHub?.accessMode === "free" ? "free" : "paid",
        price: Number(db.settings.toolHub?.price || 100),
        qrImage: String(db.settings.toolHub?.qrImage || ""),
        upiId: String(db.settings.toolHub?.upiId || ""),
        payeeName: String(db.settings.toolHub?.payeeName || "EngiLearn"),
        instructions: String(db.settings.toolHub?.instructions || "Pay and contact admin to unlock Tool Hub access.")
    };
    db.settings.advertising = {
        enabled: boolValue(db.settings.advertising?.enabled, false),
        visible: boolValue(db.settings.advertising?.visible, true),
        placement: String(db.settings.advertising?.placement || "home"),
        title: String(db.settings.advertising?.title || ""),
        message: String(db.settings.advertising?.message || ""),
        linkUrl: String(db.settings.advertising?.linkUrl || ""),
        imageUrl: String(db.settings.advertising?.imageUrl || "")
    };
    db.settings.repeatedQuestions = {
        visible: boolValue(db.settings.repeatedQuestions?.visible, true),
        accessMode: db.settings.repeatedQuestions?.accessMode === "free" ? "free" : "paid",
        price: Math.max(0, Number(db.settings.repeatedQuestions?.price ?? 100))
    };
    db.settings.themeEngine = {
        activeTheme: "nothing-os",
        defaultTheme: "nothing-os",
        allowUserPreference: true,
        allowPreview: true,
        updatedAt: new Date().toISOString(),
        customThemes: [],
        ...(db.settings.themeEngine || {})
    };
    db.courses = db.courses || [];
    db.exams = db.exams || [];
    db.payments = db.payments || [];
    // Rebuild scoped entitlements from verified receipts so existing purchases
    // survive browser changes, logout/login, and server restarts.
    db.payments.forEach((payment) => {
        const product = String(payment?.product || payment?.type || "").toLowerCase();
        if (!product.includes("repeatedquestion") || !isVerifiedPayment(payment)) return;
        const user = db.users.find((item) => Number(item.id) === Number(payment.userId)
            || (cleanEmail(payment.studentEmail) && cleanEmail(item.email) === cleanEmail(payment.studentEmail)));
        if (user) grantPaymentAccess(user, payment, payment.verifiedAt || payment.paidAt || payment.createdAt, payment.providerPaymentId || payment.id);
    });
    db.notifications = db.notifications || [];
    db.aiTools = db.aiTools || [
        {
            id: 1,
            name: "ChatGPT",
            category: "Study Assistant",
            description: "Ask doubts, summarize topics, debug code, and draft answers inside this website.",
            icon: "fab fa-openai",
            color: "#2563eb",
            status: "Active",
            isActive: true,
            isVisible: true,
            toolType: "chat",
            embedUrl: "",
            toolUrl: "https://chatgpt.com/",
            promptPlaceholder: "Ask ChatGPT about DSA, DBMS, circuits, assignments, or code..."
        },
        {
            id: 2,
            name: "Gemini",
            category: "Study Assistant",
            description: "Use Gemini for research, diagram explanations, and engineering concept support.",
            icon: "fas fa-gem",
            color: "#4285f4",
            status: "Active",
            isActive: true,
            isVisible: true,
            toolType: "chat",
            embedUrl: "",
            toolUrl: "https://gemini.google.com/",
            promptPlaceholder: "Ask Gemini to explain a topic, diagram, formula, or project idea..."
        },
        {
            id: 3,
            name: "AI Video Studio",
            category: "Video",
            description: "Prepare scripts, prompts, and video planning work without leaving EngiLearn.",
            icon: "fas fa-video",
            color: "#dc2626",
            status: "Active",
            isActive: true,
            isVisible: true,
            toolType: "video",
            embedUrl: "",
            promptPlaceholder: "Write an AI video prompt or lecture script..."
        }
    ];
    db.aiTools = db.aiTools.map((tool) => normalizeAiTool(tool));
    [
        {
            name: "ChatGPT",
            category: "Study Assistant",
            description: "Ask doubts, summarize topics, debug code, and draft answers inside this website.",
            icon: "fab fa-openai",
            color: "#2563eb",
            toolType: "chat",
            embedUrl: "",
            toolUrl: "https://chatgpt.com/",
            promptPlaceholder: "Ask ChatGPT about DSA, DBMS, circuits, assignments, or code..."
        },
        {
            name: "Gemini",
            category: "Study Assistant",
            description: "Use Gemini for research, diagram explanations, and engineering concept support.",
            icon: "fas fa-gem",
            color: "#4285f4",
            toolType: "chat",
            embedUrl: "",
            toolUrl: "https://gemini.google.com/",
            promptPlaceholder: "Ask Gemini to explain a topic, diagram, formula, or project idea..."
        },
        { name: "Grok", category: "Study Assistant", description: "Technical problem solving and engineering concepts.", icon: "fas fa-robot", color: "#ff6b35", toolType: "workspace", embedUrl: "", toolUrl: "https://grok.x.ai/", promptPlaceholder: "Ask Grok inside EngiLearn..." },
        { name: "DeepSeek", category: "Coding", description: "Coding and technical reasoning support.", icon: "fas fa-brain", color: "#10b981", toolType: "workspace", embedUrl: "", toolUrl: "https://chat.deepseek.com/", promptPlaceholder: "Ask DeepSeek inside EngiLearn..." },
        { name: "Claude", category: "Study Assistant", description: "Long context reasoning and coding help.", icon: "fas fa-user-astronaut", color: "#ff6b6b", toolType: "workspace", embedUrl: "", toolUrl: "https://claude.ai/new", promptPlaceholder: "Ask Claude inside EngiLearn..." },
        { name: "Perplexity", category: "Research", description: "Research, fact checking, and source-guided study support.", icon: "fas fa-search", color: "#6366f1", toolType: "workspace", embedUrl: "", toolUrl: "https://www.perplexity.ai/", promptPlaceholder: "Ask Perplexity inside EngiLearn..." },
        { name: "GitHub Copilot", category: "Coding", description: "AI code completion and generation.", icon: "fab fa-github", color: "#24292e", toolType: "workspace", embedUrl: "", toolUrl: "https://github.com/copilot", promptPlaceholder: "Ask GitHub Copilot inside EngiLearn..." },
        { name: "Codeium", category: "Coding", description: "Code completion for many programming languages.", icon: "fas fa-code", color: "#00a886", toolType: "workspace", embedUrl: "", toolUrl: "https://codeium.com/", promptPlaceholder: "Ask Codeium inside EngiLearn..." },
        { name: "Replit AI", category: "Coding", description: "Online coding workspace with AI assistance.", icon: "fas fa-terminal", color: "#0d1117", toolType: "workspace", embedUrl: "", toolUrl: "https://replit.com/", promptPlaceholder: "Ask Replit AI inside EngiLearn..." },
        { name: "LeetCode", category: "Coding", description: "Coding interview practice and problem solving hints.", icon: "fas fa-puzzle-piece", color: "#f0932b", toolType: "workspace", embedUrl: "", toolUrl: "https://leetcode.com/", promptPlaceholder: "Ask LeetCode inside EngiLearn..." },
        { name: "Java Compiler", category: "Compiler", description: "Run and test Java programs online.", icon: "fas fa-play-circle", color: "#667eea", toolType: "workspace", embedUrl: "", toolUrl: "https://www.programiz.com/java-programming/online-compiler/", promptPlaceholder: "Ask Java Compiler inside EngiLearn..." },
        { name: "Tabnine", category: "Coding", description: "AI autocomplete for IDE workflows.", icon: "fas fa-magic", color: "#fe7c5a", toolType: "workspace", embedUrl: "", toolUrl: "https://www.tabnine.com/", promptPlaceholder: "Ask Tabnine inside EngiLearn..." },
        { name: "QuillBot", category: "Writing", description: "Writing, paraphrasing, and study support.", icon: "fas fa-pen-nib", color: "#0f766e", toolType: "workspace", embedUrl: "", toolUrl: "https://quillbot.com/", promptPlaceholder: "Ask QuillBot inside EngiLearn..." },
        { name: "Phind", category: "Research", description: "Developer-focused AI search.", icon: "fas fa-compass", color: "#3b82f6", toolType: "workspace", embedUrl: "", toolUrl: "https://www.phind.com/", promptPlaceholder: "Ask Phind inside EngiLearn..." },
        { name: "Wolfram Alpha", category: "Math", description: "Solve math, circuits, and engineering formulas.", icon: "fas fa-square-root-variable", color: "#dc2626", toolType: "workspace", embedUrl: "", toolUrl: "https://www.wolframalpha.com/", promptPlaceholder: "Ask Wolfram Alpha inside EngiLearn..." },
        { name: "Symbolab", category: "Math", description: "Step-by-step algebra, calculus, and equation solving.", icon: "fas fa-function", color: "#d71920", toolType: "workspace", embedUrl: "", toolUrl: "https://www.symbolab.com/", promptPlaceholder: "Ask Symbolab for step-by-step math help..." },
        { name: "Desmos", category: "Math", description: "Graph functions, curves, and equations for visual problem solving.", icon: "fas fa-chart-line", color: "#111111", toolType: "workspace", embedUrl: "", toolUrl: "https://www.desmos.com/calculator", promptPlaceholder: "Plan a graph or visualize an equation..." },
        { name: "GeeksforGeeks", category: "Coding", description: "DSA, placement prep, language references, and interview notes.", icon: "fas fa-laptop-code", color: "#16a34a", toolType: "workspace", embedUrl: "", toolUrl: "https://www.geeksforgeeks.org/", promptPlaceholder: "Find DSA and placement prep support..." },
        { name: "Stack Overflow", category: "Coding", description: "Debug programming errors and search real developer solutions.", icon: "fab fa-stack-overflow", color: "#f97316", toolType: "workspace", embedUrl: "", toolUrl: "https://stackoverflow.com/", promptPlaceholder: "Debug an error or search a programming issue..." },
        { name: "Google Colab", category: "Coding", description: "Run Python, ML notebooks, and data analysis.", icon: "fab fa-python", color: "#f59e0b", toolType: "workspace", embedUrl: "", toolUrl: "https://colab.research.google.com/", promptPlaceholder: "Ask Google Colab inside EngiLearn..." },
        { name: "Canva", category: "Design", description: "Create seminar posters and presentation visuals.", icon: "fas fa-palette", color: "#06b6d4", toolType: "workspace", embedUrl: "", toolUrl: "https://www.canva.com/", promptPlaceholder: "Ask Canva inside EngiLearn..." },
        { name: "Notion", category: "Writing", description: "Organize notes, project plans, and semester task boards.", icon: "fas fa-note-sticky", color: "#101010", toolType: "workspace", embedUrl: "", toolUrl: "https://www.notion.so/", promptPlaceholder: "Plan notes, tasks, or a project tracker..." },
        { name: "Overleaf", category: "Writing", description: "Write LaTeX reports, papers, resumes, and project documentation.", icon: "fas fa-file-lines", color: "#138a07", toolType: "workspace", embedUrl: "", toolUrl: "https://www.overleaf.com/", promptPlaceholder: "Draft a LaTeX report or resume structure..." },
        { name: "Draw.io", category: "Design", description: "Create flowcharts, ER diagrams, architecture diagrams, and circuits.", icon: "fas fa-diagram-project", color: "#d71920", toolType: "workspace", embedUrl: "", toolUrl: "https://app.diagrams.net/", promptPlaceholder: "Design a diagram for your assignment or project..." },
        { name: "Khan Academy", category: "Study Assistant", description: "Revise fundamentals in maths, science, and computing.", icon: "fas fa-graduation-cap", color: "#1865f2", toolType: "workspace", embedUrl: "", toolUrl: "https://www.khanacademy.org/", promptPlaceholder: "Revise a prerequisite concept..." },
        { name: "Coursera", category: "Learning", description: "Explore structured courses and skill paths for engineering careers.", icon: "fas fa-chalkboard-user", color: "#0056d2", toolType: "workspace", embedUrl: "", toolUrl: "https://www.coursera.org/", promptPlaceholder: "Find a learning path for this skill..." }
    ].forEach((tool) => {
        if (!db.aiTools.some((item) => String(item.name).toLowerCase() === tool.name.toLowerCase())) {
            db.aiTools.push(normalizeAiTool({ ...tool, id: nextId(db.aiTools), isActive: true, isVisible: true }));
        }
    });
    db.students = (db.users || []).filter((user) => normalizeRole(user.role) === "Student");
    db.teachers = (db.users || []).filter((user) => normalizeRole(user.role) === "Teacher");
    db.admins = (db.users || []).filter((user) => normalizeRole(user.role) === "Admin");
    return db;
}

const collectionMap = {
    courses: "courses",
    exams: "exams",
    payments: "payments",
    notifications: "notifications",
    aiTools: "aiTools",
    subjects: "subjects",
    lectures: "lectures",
    assignments: "assignments",
    liveClasses: "liveClasses"
};

function logAdmin(db, admin, action, detail) {
    db.adminLogs = db.adminLogs || [];
    db.adminLogs.unshift({
        id: nextId(db.adminLogs),
        adminId: admin?.id,
        adminName: admin?.name || "Admin",
        action,
        detail,
        createdAt: new Date().toISOString()
    });
    db.adminLogs = db.adminLogs.slice(0, 150);
}

function logAudit(db, req, action, detail, user = null) {
    db.adminLogs = db.adminLogs || [];
    db.adminLogs.unshift({
        id: nextId(db.adminLogs),
        adminId: user?.id || null,
        adminName: user?.name || "System",
        action,
        detail,
        ip: req?.ip || req?.socket?.remoteAddress || "",
        userAgent: req?.headers?.["user-agent"] || "",
        createdAt: new Date().toISOString()
    });
    db.adminLogs = db.adminLogs.slice(0, 150);
}

function filePayload(file) {
    if (!file) return {};
    return {
        fileName: file.originalname,
        filePath: `/uploads/${file.filename}`,
        fileType: file.mimetype,
        fileSize: file.size
    };
}

function boolValue(value, fallback = true) {
    if (typeof value === "boolean") return value;
    if (value === "true" || value === "on" || value === "1") return true;
    if (value === "false" || value === "off" || value === "0") return false;
    return fallback;
}

function normalizeAiTool(tool = {}) {
    const normalized = {
        id: tool.id,
        name: String(tool.name || "AI Tool").trim(),
        category: String(tool.category || "Study Assistant").trim(),
        description: String(tool.description || "").trim(),
        icon: String(tool.icon || "fas fa-robot").trim(),
        color: String(tool.color || "#2563eb").trim(),
        status: String(tool.status || (tool.isActive === false ? "Inactive" : "Active")).trim(),
        isActive: boolValue(tool.isActive ?? (tool.status !== "Inactive"), true),
        isVisible: boolValue(tool.isVisible ?? tool.visible, true),
        toolType: String(tool.toolType || tool.type || "chat").trim(),
        embedUrl: String(tool.embedUrl || "").trim(),
        toolUrl: String(tool.toolUrl || tool.url || tool.embedUrl || "").trim(),
        promptPlaceholder: String(tool.promptPlaceholder || "Ask your study question here...").trim(),
        createdAt: tool.createdAt || new Date().toISOString(),
        updatedAt: tool.updatedAt
    };
    normalized.status = normalized.isActive ? "Active" : "Inactive";
    return normalized;
}

function sortAiTools(tools = []) {
    return [...tools].sort((a, b) => {
        const aIndex = AI_TOOL_ORDER.indexOf(a.name);
        const bIndex = AI_TOOL_ORDER.indexOf(b.name);
        const aRank = aIndex === -1 ? Number.MAX_SAFE_INTEGER : aIndex;
        const bRank = bIndex === -1 ? Number.MAX_SAFE_INTEGER : bIndex;
        return aRank - bRank || String(a.name || "").localeCompare(String(b.name || ""));
    });
}

function studentScope(user, item) {
    return (!item.branch || item.branch === user.branch)
        && (!item.semester || String(item.semester) === String(user.semester))
        && (!item.course || item.course === user.course);
}

app.get("/api/health", (req, res) => {
    const databases = isMongoReady() ? ["mongodb"] : [];

    res.json({
        ok: true,
        message: "EngiLearn backend is running",
        port: PORT,
        database: databases[0] || (REQUIRE_MONGO ? "mongodb-required-disconnected" : "local-json"),
        databases: databases.length ? databases : [REQUIRE_MONGO ? "mongodb-required-disconnected" : "local-json"],
        storage: {
            sourceOfTruth: "mongodb",
            mongoRequired: REQUIRE_MONGO,
            mongoConnected: isMongoReady(),
            localJson: REQUIRE_MONGO ? "disabled for production writes" : "development fallback only"
        },
        otp: {
            engine: "unified",
            durableStorage: "mongodb",
            emailProvider: EMAIL_PROVIDER,
            smsProvider: SMS_PROVIDER,
            emailConfigured: emailProviderConfigured(),
            smsConfigured: smsProviderConfigured(),
            supportedEmailProviders: ["gmail", "smtp", "sendgrid", "brevo", "mailgun", "mock"],
            supportedSmsProviders: ["twilio", "msg91", "fast2sms", "textlocal", "mock"]
        },
        payments: {
            provider: "razorpay",
            checkoutConfigured: razorpayConfigured(),
            webhookConfigured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET)
        }
    });
});

app.get("/api/performance", (req, res) => {
    const memory = process.memoryUsage();
    const db = readDb();
    const collections = DATA_COLLECTIONS.reduce((summary, key) => {
        summary[key] = Array.isArray(db[key]) ? db[key].length : 0;
        return summary;
    }, {});

    res.setHeader("Cache-Control", "no-store");
    res.json({
        ok: true,
        target: "100000 concurrent users requires distributed load testing and production infrastructure",
        scorePolicy: "10/10 can be shown as verified only after load, Core Web Vitals, API, database, and uptime tests pass.",
        runtime: {
            node: process.version,
            environment: IS_PRODUCTION_RUNTIME ? "production" : "development",
            uptimeSeconds: Math.round(process.uptime()),
            pid: process.pid
        },
        memory: {
            rssMb: Math.round(memory.rss / 1024 / 1024),
            heapUsedMb: Math.round(memory.heapUsed / 1024 / 1024),
            heapTotalMb: Math.round(memory.heapTotal / 1024 / 1024),
            externalMb: Math.round(memory.external / 1024 / 1024)
        },
        cache: {
            staticAssets: "one-year immutable browser/CDN cache for versioned assets",
            publicApi: "short public cache with stale-while-revalidate",
            serviceWorker: "cache-first static assets with background refresh",
            dbSnapshotCache: Boolean(dbCache)
        },
        database: {
            mode: isMongoReady() ? "mongodb" : (REQUIRE_MONGO ? "mongodb-required-disconnected" : "local-json"),
            sourceOfTruth: "mongodb",
            mongoRequired: REQUIRE_MONGO,
            mongoReady: isMongoReady(),
            localCollections: collections,
            indexes: [
                "users: email, mobile, role, status, verification",
                "content/PYQ: type, branch, semester, subjectCode, year, active status",
                "payments: userId, orderId, status, createdAt",
                "contacts/admin logs: status, admin email, createdAt",
                "submissions/watch history/bookmarks/notifications: user and date indexes"
            ],
            connectionPool: {
                maxPoolSize: Number(process.env.MONGO_MAX_POOL_SIZE || 100),
                minPoolSize: Number(process.env.MONGO_MIN_POOL_SIZE || 5),
                maxIdleTimeMS: Number(process.env.MONGO_MAX_IDLE_TIME_MS || 60000)
            }
        },
        limits: {
            apiRateLimitMax: API_RATE_LIMIT_MAX,
            authRateLimitMax: AUTH_RATE_LIMIT_MAX,
            jsonBodyLimit: "10mb",
            uploadLimit: "500mb"
        },
        checks: {
            compression: "enabled",
            securityHeaders: "helmet enabled",
            cors: "restricted origins with localhost/devtunnels/vercel support",
            requestIds: "enabled",
            staticCacheHeaders: "enabled",
            readinessEndpoint: "/api/ready",
            healthEndpoint: "/api/health",
            monitoringEndpoint: "/api/performance",
            optimized10Categories: [
                "Performance Testing",
                "Frontend Performance",
                "Backend Performance",
                "Network Performance",
                "User Experience Performance",
                "Security Performance",
                "Reliability Performance",
                "Database Performance",
                "CDN & Caching Performance",
                "SEO Performance",
                "Resource Performance",
                "Scalability Metrics",
                "Monitoring Metrics",
                "Availability Metrics"
            ]
        }
    });
});

app.get("/api/ready", (req, res) => {
    const durableDatabaseReady = isMongoReady();
    const ready = !IS_PRODUCTION_RUNTIME || durableDatabaseReady;
    res.status(ready ? 200 : 503).json({
        ready,
        runtime: IS_PRODUCTION_RUNTIME ? "production" : "development",
        durableDatabaseReady,
        database: isMongoReady() ? "mongodb" : (REQUIRE_MONGO ? "mongodb-required-disconnected" : "local-json"),
        sourceOfTruth: "mongodb",
        mongoRequired: REQUIRE_MONGO,
        requestId: req.requestId
    });
});

app.get("/health", (req, res) => {
    const databases = isMongoReady() ? ["mongodb"] : [];

    res.json({
        ok: true,
        status: "running",
        port: PORT,
        database: databases[0] || (REQUIRE_MONGO ? "mongodb-required-disconnected" : "local-json"),
        databases: databases.length ? databases : [REQUIRE_MONGO ? "mongodb-required-disconnected" : "local-json"],
        storage: {
            sourceOfTruth: "mongodb",
            mongoRequired: REQUIRE_MONGO,
            localJson: REQUIRE_MONGO ? "disabled for production writes" : "development fallback only"
        },
        mongo: {
            connected: isMongoReady(),
            state: mongoose.connection.readyState,
            host: mongoose.connection.host || null,
            name: mongoose.connection.name || null
        },
        otp: {
            engine: "unified",
            durableStorage: "mongodb",
            emailProvider: EMAIL_PROVIDER,
            smsProvider: SMS_PROVIDER,
            emailConfigured: emailProviderConfigured(),
            smsConfigured: smsProviderConfigured(),
            supportedEmailProviders: ["gmail", "smtp", "sendgrid", "brevo", "mailgun", "mock"],
            supportedSmsProviders: ["twilio", "msg91", "fast2sms", "textlocal", "mock"]
        },
        payments: {
            provider: "razorpay",
            checkoutConfigured: razorpayConfigured(),
            webhookConfigured: Boolean(process.env.RAZORPAY_WEBHOOK_SECRET)
        }
    });
});

app.get("/api/otp/providers", (req, res) => {
    res.json({
        engine: "unified",
        durableStorage: "mongodb",
        email: {
            active: EMAIL_PROVIDER,
            configured: emailProviderConfigured(),
            supported: ["gmail", "smtp", "sendgrid", "brevo", "mailgun", "mock"]
        },
        sms: {
            active: SMS_PROVIDER,
            configured: smsProviderConfigured(),
            supported: ["twilio", "msg91", "fast2sms", "textlocal", "mock"]
        },
        notes: [
            "Set EMAIL_PROVIDER to gmail, smtp, sendgrid, brevo, mailgun, or mock.",
            "Set SMS_PROVIDER to twilio, msg91, fast2sms, textlocal, or mock.",
            "API keys stay in backend .env only and are never sent to the browser."
        ]
    });
});

app.post("/api/visits", async (req, res) => {
    const db = readDb();
    const visit = {
        id: nextId(db.visits || []),
        ...normalizeVisitPayload(req)
    };
    db.visits = [visit, ...(db.visits || [])].slice(0, VISIT_HISTORY_LIMIT);
    await writeDbAndWait(db);
    res.status(201).json({ message: "Visit recorded", visitId: visit.id });
});

app.post("/api/contact", async (req, res) => {
    const db = readDb();
    const name = String(req.body.name || "").trim();
    const email = String(req.body.email || "").trim().toLowerCase();
    const message = String(req.body.message || "").trim();

    if (!name || !email || !message) {
        return res.status(400).json({ message: "Name, email, and message are required" });
    }

    const contact = {
        id: nextId(db.contacts || []),
        name,
        email,
        phone: adminPhone,
        topic: String(req.body.topic || "General").trim(),
        message,
        status: "New",
        createdAt: new Date().toISOString()
    };

    db.contacts = [...(db.contacts || []), contact];
    await writeDbAndWait(db);
    res.status(201).json({ message: "Contact message saved", contact });
});


app.patch("/api/admin/contacts/:id/status", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const contact = (db.contacts || []).find((item) => Number(item.id) === Number(req.params.id));
    if (!contact) return res.status(404).json({ message: "Contact message not found" });

    const status = String(req.body.status || "").trim();
    const allowed = ["New", "Unresolved", "Resolved"];
    contact.status = allowed.includes(status) ? status : "Unresolved";
    contact.updatedAt = new Date().toISOString();
    contact.updatedBy = req.currentUser?.name || "Admin";
    logAdmin(db, req.currentUser, `Contact message marked ${contact.status}`, contact.email || contact.name || contact.id);
    writeDb(db);
    res.json({ message: "Contact message updated", contact });
});

app.delete("/api/admin/contacts/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const before = (db.contacts || []).length;
    const contact = (db.contacts || []).find((item) => Number(item.id) === Number(req.params.id));
    db.contacts = (db.contacts || []).filter((item) => Number(item.id) !== Number(req.params.id));
    if (db.contacts.length === before) return res.status(404).json({ message: "Contact message not found" });

    logAdmin(db, req.currentUser, "Contact message deleted", contact?.email || contact?.name || req.params.id);
    writeDb(db);
    res.json({ message: "Contact message deleted" });
});

app.get("/api/admin/visits", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    res.json({
        visits: [...(db.visits || [])].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    });
});

app.delete("/api/admin/visits/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const id = Number(req.params.id);
    const visit = (db.visits || []).find((item) => Number(item.id) === id);
    if (!visit) return res.status(404).json({ message: "Visitor record not found" });
    db.visits = (db.visits || []).filter((item) => Number(item.id) !== id);
    logAdmin(db, req.currentUser, "Visitor record deleted", visit.page || visit.url || id);
    writeDb(db);
    res.json({ message: "Visitor record deleted" });
});

app.post("/api/admin/visits/bulk-delete", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const ids = Array.isArray(req.body.ids) ? req.body.ids.map((id) => Number(id)).filter(Number.isFinite) : [];
    if (!ids.length) return res.status(400).json({ message: "Select at least one visitor record" });
    const before = (db.visits || []).length;
    db.visits = (db.visits || []).filter((item) => !ids.includes(Number(item.id)));
    const deleted = before - db.visits.length;
    logAdmin(db, req.currentUser, "Visitor records deleted", `${deleted} visitor records`);
    writeDb(db);
    res.json({ message: "Visitor records deleted", deleted });
});


app.delete("/api/admin/logs/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const id = Number(req.params.id);
    const log = (db.adminLogs || []).find((item) => Number(item.id) === id);
    if (!log) return res.status(404).json({ message: "Activity log not found" });
    if (!isMainAdmin(req.currentUser) && Number(log.adminId) !== Number(req.currentUser.id)) {
        return res.status(403).json({ message: "Only Main Admin can delete other admin activity logs" });
    }
    db.adminLogs = (db.adminLogs || []).filter((item) => Number(item.id) !== id);
    writeDb(db);
    res.json({ message: "Activity log deleted" });
});

app.delete("/api/admin/payments/:id", requireAuth, requireAdmin, async (req, res) => {
    const db = readDb();
    const key = String(req.params.id || "");
    const matchesPayment = (payment) => [payment?.id, payment?.providerOrderId, payment?.providerPaymentId, payment?.receipt, payment?.createdAt]
        .some((value) => String(value ?? "") === key);
    const payment = (db.payments || []).find(matchesPayment);
    if (!payment) return res.status(404).json({ message: "Payment history entry not found" });

    payment.isArchived = true;
    payment.archivedAt = new Date().toISOString();
    payment.archivedBy = req.currentUser?.email || req.currentUser?.name || "Admin";
    logAdmin(db, req.currentUser, "Tool Hub payment history archived", payment.providerOrderId || payment.providerPaymentId || payment.receipt || key);
    await writeDbAndWait(db);
    res.json({ message: "Payment record archived and retained", payment });
});

function matchesPaymentKey(payment, key) {
    return [payment?.id, payment?.providerOrderId, payment?.providerPaymentId, payment?.receipt, payment?.slipNumber, payment?.createdAt]
        .some((value) => String(value ?? "") === String(key || ""));
}

function isVerifiedPayment(payment) {
    const status = String(payment?.status || "").toLowerCase();
    const gatewayStatus = String(payment?.gatewayStatus || "").toLowerCase();
    return status === "paid" || gatewayStatus === "captured" || Boolean(payment?.verifiedAt && payment?.providerPaymentId);
}

function paymentSemesterValue(payment = {}) {
    const raw = payment.unlockedSemester ?? payment.semester ?? payment.semesterNumber ?? payment.selectedSemester ?? payment.targetSemester ?? "";
    const match = String(raw || "").match(/\d+/);
    return match ? match[0] : "";
}

function paymentAcademicLine(payment = {}) {
    const studentId = String(payment.studentId || payment.engilearnId || payment.rollNumber || "").trim();
    const branch = String(payment.branchName || payment.studentBranch || payment.branch || "").trim();
    const semester = paymentSemesterValue(payment);
    const parts = [];
    if (studentId) parts.push(`Student ID: ${studentId}`);
    if (branch) parts.push(`Branch: ${branch}`);
    if (semester) parts.push(`Semester: ${semester}`);
    return parts.join(" | ");
}

function receiptFileName(payment) {
    const key = payment?.slipNumber || payment?.providerPaymentId || payment?.providerOrderId || payment?.id || "receipt";
    return `engilearn-payment-receipt-${String(key).replace(/[^a-z0-9_-]+/gi, "-")}.pdf`;
}

function formatReceiptDate(value) {
    const date = new Date(value || Date.now());
    if (Number.isNaN(date.getTime())) return "Not available";
    return new Intl.DateTimeFormat("en-IN", {
        dateStyle: "medium",
        timeStyle: "short",
        timeZone: "Asia/Kolkata"
    }).format(date);
}

function writePaymentReceiptPdf(res, payment) {
    const doc = new PDFDocument({ size: "A4", margin: 48, info: {
        Title: "EngiLearn Payment Receipt",
        Author: "EngiLearn",
        Subject: `Payment receipt ${payment.slipNumber || payment.receipt || payment.id}`
    } });
    doc.pipe(res);

    const pageWidth = doc.page.width;
    const contentWidth = pageWidth - 96;
    const left = 48;
    const right = left + contentWidth;
    const ink = "#111111";
    const red = "#d71920";
    const muted = "#666666";
    const line = "#dedede";
    const green = "#168344";

    doc.rect(0, 0, pageWidth, 126).fill(ink);
    doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(24).text("EngiLearn", left, 42);
    doc.font("Helvetica").fontSize(9).fillColor("#d8d8d8").text("Engineering learning and academic services", left, 72);
    doc.font("Helvetica-Bold").fontSize(18).fillColor("#ffffff").text("PAYMENT RECEIPT", right - 205, 45, { width: 205, align: "right" });
    doc.rect(0, 122, pageWidth, 4).fill(red);

    const receiptNumber = payment.slipNumber || payment.receipt || payment.providerOrderId || `PAY-${payment.id}`;
    const paidDate = formatReceiptDate(payment.verifiedAt || payment.paidAt || payment.createdAt);
    doc.fillColor(ink).font("Helvetica-Bold").fontSize(10).text("RECEIPT NUMBER", left, 154);
    doc.fillColor(muted).font("Helvetica").fontSize(10).text(String(receiptNumber), left, 171, { width: 260 });
    doc.fillColor(ink).font("Helvetica-Bold").fontSize(10).text("PAID DATE", right - 220, 154, { width: 220, align: "right" });
    doc.fillColor(muted).font("Helvetica").fontSize(10).text(paidDate, right - 220, 171, { width: 220, align: "right" });
    doc.roundedRect(right - 92, 198, 92, 30, 5).fill(green);
    doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(11).text("PAID", right - 92, 208, { width: 92, align: "center" });

    doc.roundedRect(left, 248, contentWidth, 105, 7).fillAndStroke("#f6f6f6", line);
    doc.fillColor(red).font("Helvetica-Bold").fontSize(9).text("RECEIVED FROM", left + 18, 266);
    doc.fillColor(ink).font("Helvetica-Bold").fontSize(15).text(String(payment.studentName || payment.name || "EngiLearn Student"), left + 18, 286, { width: contentWidth - 36 });
    doc.fillColor(muted).font("Helvetica").fontSize(9)
        .text(String(payment.studentEmail || "Email not added"), left + 18, 311, { width: contentWidth / 2 - 20 })
        .text(String(payment.studentMobile || "Mobile not added"), left + contentWidth / 2, 311, { width: contentWidth / 2 - 18, align: "right" });

    const detailsTop = 386;
    doc.fillColor(ink).font("Helvetica-Bold").fontSize(13).text("Payment details", left, detailsTop);
    doc.moveTo(left, detailsTop + 24).lineTo(right, detailsTop + 24).strokeColor(line).lineWidth(1).stroke();
    const academicLine = paymentAcademicLine(payment);
    const detailRows = [
        ["Product", payment.type || payment.product || "EngiLearn Access"],
        ...(academicLine ? [["Unlocked details", academicLine]] : []),
        ["Payment provider", payment.provider || "Razorpay"],
        ["Order ID", payment.providerOrderId || payment.orderId || payment.receipt || "Not available"],
        ["Payment ID / UTR", payment.providerPaymentId || payment.paymentId || payment.utr || "Not available"],
        ["Currency", payment.currency || "INR"]
    ];
    let rowY = detailsTop + 39;
    detailRows.forEach(([label, value]) => {
        doc.fillColor(muted).font("Helvetica").fontSize(9).text(label, left, rowY, { width: 150 });
        doc.fillColor(ink).font("Helvetica-Bold").fontSize(9).text(String(value), left + 170, rowY, { width: contentWidth - 170, align: "right" });
        doc.moveTo(left, rowY + 21).lineTo(right, rowY + 21).strokeColor("#eeeeee").lineWidth(0.7).stroke();
        rowY += 32;
    });

    const amount = Number(payment.amount || 0);
    doc.roundedRect(left, rowY + 8, contentWidth, 64, 7).fill(ink);
    doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(11).text("TOTAL PAID", left + 18, rowY + 27);
    doc.fontSize(21).text(`${payment.currency || "INR"} ${amount.toFixed(2)}`, right - 220, rowY + 20, { width: 202, align: "right" });

    doc.fillColor(muted).font("Helvetica").fontSize(8)
        .text("This is a computer-generated receipt for a payment verified by the EngiLearn backend.", left, 744, { width: contentWidth, align: "center" })
        .text("Support: engilearn.edu@gmail.com", left, 760, { width: contentWidth, align: "center" });
    doc.end();
}

app.get("/api/payments/:id/receipt.pdf", requireAuth, (req, res) => {
    const db = readDb();
    const payment = (db.payments || []).find((item) => matchesPaymentKey(item, req.params.id));
    if (!payment) return res.status(404).json({ message: "Payment receipt was not found" });
    const ownsPayment = Number(payment.userId) === Number(req.currentUser.id)
        || String(payment.studentEmail || "").toLowerCase() === String(req.currentUser.email || "").toLowerCase();
    if (normalizeRole(req.currentUser.role) !== "Admin" && !ownsPayment) {
        return res.status(403).json({ message: "You can download only your own payment receipt" });
    }
    if (!isVerifiedPayment(payment)) {
        return res.status(409).json({ message: "A PDF receipt is generated only after payment is completed" });
    }
    const paymentUser = (db.users || []).find((user) => Number(user.id) === Number(payment.userId) || cleanEmail(user.email) === cleanEmail(payment.studentEmail));
    const receiptPayment = {
        ...payment,
        studentId: payment.studentId || paymentUser?.studentId || paymentUser?.engilearnId || paymentUser?.rollNumber,
        branch: payment.branch || payment.branchName || paymentUser?.branch,
        branchName: payment.branchName || payment.branch || paymentUser?.branch,
        semester: payment.semester || payment.unlockedSemester || paymentUser?.semester
    };
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${receiptFileName(payment)}"`);
    res.setHeader("Cache-Control", "private, no-store");
    writePaymentReceiptPdf(res, receiptPayment);
});

function razorpayConfigured() {
    return Boolean(razorpayKeyId() && razorpayKeySecret());
}

function paymentProduct(req) {
    const product = String(req.body?.product || req.body?.type || "").trim().toLowerCase();
    if (["repeatedquestions", "repeated-questions"].includes(product)) {
        return {
            key: "repeatedQuestions",
            type: "Repeated Questions",
            description: "Most Repeated Questions Access",
            price: Math.max(1, Number(req.appSettings?.repeatedQuestions?.price || 100))
        };
    }
    if (["semesterpremium", "semester-premium", "premium"].includes(product)) {
        return {
            key: "semesterPremium",
            type: "Semester Premium",
            description: "Semester Premium Access",
            price: Math.max(1, Number(req.appSettings?.semesterPremium?.price || req.appSettings?.premium?.price || 100))
        };
    }
    return {
        key: "toolHub",
        type: "Tool Hub",
        description: "Tool Hub Access",
        price: Math.max(1, Number(req.body?.amount || req.body?.price || req.appSettings?.toolHub?.price || 100))
    };
}

function repeatedQuestionsPaymentScope(payment = {}) {
    const branch = canonicalPyqBranchKey(payment.branchId || payment.branch || payment.branchName || "");
    const semester = paymentSemesterValue(payment);
    if (!branch || branch === "all" || !/^[1-8]$/.test(semester)) return null;
    return {
        branch,
        semester,
        accessKey: `${branch}::sem-${semester}`
    };
}

function grantPaymentAccess(user, payment, verifiedAt, paymentId) {
    if (!user) return;
    const product = String(payment?.product || payment?.type || "").toLowerCase();
    if (product.includes("repeatedquestion")) {
        const scope = repeatedQuestionsPaymentScope(payment);
        if (!scope) return;
        user.repeatedQuestionsSemesterAccess = {
            ...(user.repeatedQuestionsSemesterAccess || {}),
            [scope.accessKey]: verifiedAt
        };
        payment.branchId = scope.branch;
        payment.semester = scope.semester;
        payment.unlockedSemester = scope.semester;
        payment.accessKey = scope.accessKey;
        // This boolean means the account owns at least one scope. Authorization
        // is always decided from repeatedQuestionsSemesterAccess, never globally.
        user.repeatedQuestionsAccess = true;
        user.repeatedQuestionsAccessGrantedAt = verifiedAt;
        user.repeatedQuestionsAccessUpdatedAt = verifiedAt;
        user.repeatedQuestionsPaymentId = paymentId;
        return;
    }
    if (product.includes("semester")) {
        user.premium = true;
        user.isPremium = true;
        user.premiumAccess = true;
        user.semesterPremiumAccess = true;
        user.premiumAccessGrantedAt = verifiedAt;
        user.semesterPremiumPaymentId = paymentId;
        return;
    }
    user.toolHubAccess = true;
    user.toolHubAccessGrantedAt = user.toolHubAccessGrantedAt || verifiedAt;
    user.toolHubAccessUpdatedAt = verifiedAt;
    user.toolHubPaymentId = user.toolHubPaymentId || paymentId;
}

app.post("/api/toolhub/checkout/order", requireAuth, async (req, res) => {
    if (!razorpayConfigured()) {
        return res.status(503).json({ message: "Real payment gateway is not configured. Add Razorpay merchant keys in backend environment settings." });
    }
    const db = readDb();
    req.appSettings = db.settings || {};
    const product = paymentProduct(req);
    const price = product.price;
    const requestedSemester = paymentSemesterValue(req.body || {});
    const requestedBranch = String(req.body?.branchName || req.body?.branch || req.currentUser.branch || "").trim();
    const requestedBranchId = canonicalPyqBranchKey(req.body?.branchId || req.body?.branch || req.body?.branchName || req.currentUser.branch || "");
    if (["repeatedQuestions", "semesterPremium"].includes(product.key)
        && (!requestedBranchId || requestedBranchId === "all" || !/^[1-8]$/.test(requestedSemester))) {
        return res.status(400).json({ message: "Select one specific branch and one semester (1-8) before buying premium access." });
    }
    const requestedSubject = String(req.body?.subjectName || req.body?.subject || "").trim();
    const receipt = `${product.key}_${Date.now()}`;
    try {
        const response = await fetch("https://api.razorpay.com/v1/orders", {
            method: "POST",
            headers: {
                Authorization: razorpayBasicAuthHeader(),
                "Content-Type": "application/json"
            },
            body: JSON.stringify({ amount: Math.round(price * 100), currency: "INR", receipt, notes: { product: product.description, branch: requestedBranch, semester: requestedSemester } })
        });
        const order = await response.json();
        if (!response.ok || !order.id) throw new Error(order.error?.description || "Razorpay order creation failed");
        db.payments = [{
            id: nextUniqueAccountId(db.payments || []),
            type: product.type,
            product: product.key,
            provider: "Razorpay",
            providerOrderId: order.id,
            receipt,
            slipNumber: receipt,
            userId: req.currentUser.id,
            studentName: String(req.currentUser.name || req.body.name || "Student").trim(),
            studentEmail: String(req.currentUser.email || req.body.email || "").trim().toLowerCase(),
            studentMobile: String(req.currentUser.mobile || req.currentUser.phone || req.body.mobile || "").trim(),
            studentId: String(req.currentUser.studentId || req.currentUser.engilearnId || req.currentUser.rollNumber || "").trim(),
            branch: requestedBranch,
            branchName: requestedBranch,
            branchId: requestedBranchId,
            semester: requestedSemester || String(req.currentUser.semester || "").replace(/\D+/g, ""),
            unlockedSemester: requestedSemester,
            accessKey: requestedBranchId && requestedSemester ? `${requestedBranchId}::sem-${requestedSemester}` : "",
            subject: requestedSubject,
            amount: price,
            currency: "INR",
            status: "Created",
            createdAt: new Date().toISOString()
        }, ...(db.payments || [])];
        await writeDbAndWait(db);
    res.status(201).json({
            keyId: razorpayKeyId(),
            orderId: order.id,
            amount: order.amount,
            currency: order.currency,
            product: product.key,
            description: product.description,
            payeeName: db.settings?.toolHub?.payeeName || "EngiLearn"
        });
    } catch (error) {
        res.status(502).json({ message: normalizeRazorpayError(error, "Could not create secure payment order") });
    }
});

async function fetchRazorpayPayment(paymentId) {
    const response = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
        method: "GET",
        headers: {
            Authorization: razorpayBasicAuthHeader()
        }
    });
    const payment = await response.json().catch(() => ({}));
    if (!response.ok) {
        throw new Error(normalizeRazorpayError({ message: payment.error?.description }, "Could not confirm payment with Razorpay"));
    }
    return payment;
}

app.post("/api/toolhub/checkout/verify", requireAuth, async (req, res) => {
    if (!razorpayConfigured()) return res.status(503).json({ message: "Real payment gateway is not configured" });
    const orderId = String(req.body.razorpay_order_id || "");
    const paymentId = String(req.body.razorpay_payment_id || "");
    const signature = String(req.body.razorpay_signature || "");
    const expected = crypto.createHmac("sha256", razorpayKeySecret()).update(`${orderId}|${paymentId}`).digest("hex");
    if (!orderId || !paymentId || !signature || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature.padEnd(expected.length).slice(0, expected.length)))) {
        return res.status(400).json({ message: "Payment signature verification failed", verified: false });
    }
    const db = readDb();
    const payment = (db.payments || []).find((item) => item.providerOrderId === orderId);
    if (!payment) return res.status(404).json({ message: "Payment order not found", verified: false });
    if (Number(payment.userId) !== Number(req.currentUser.id)) {
        return res.status(403).json({ message: "Payment order belongs to another account", verified: false });
    }
    let razorpayPayment;
    try {
        razorpayPayment = await fetchRazorpayPayment(paymentId);
    } catch (error) {
        return res.status(502).json({ message: error.message || "Payment could not be confirmed", verified: false });
    }
    if (String(razorpayPayment.order_id || "") !== orderId) {
        return res.status(400).json({ message: "Payment order mismatch", verified: false });
    }
    if (String(razorpayPayment.currency || "").toUpperCase() !== String(payment.currency || "INR").toUpperCase()) {
        return res.status(400).json({ message: "Payment currency mismatch", verified: false });
    }
    if (Number(razorpayPayment.amount || 0) < Math.round(Number(payment.amount || 0) * 100)) {
        return res.status(400).json({ message: "Payment amount mismatch", verified: false });
    }
    if (String(razorpayPayment.status || "").toLowerCase() !== "captured") {
        payment.status = `Gateway ${razorpayPayment.status || "Pending"}`;
        payment.providerPaymentId = paymentId;
        payment.gatewayStatus = razorpayPayment.status || "";
        await writeDbAndWait(db);
        return res.status(409).json({ message: "Payment is not captured yet. Please wait and try again.", verified: false });
    }
    payment.status = "Paid";
    payment.providerPaymentId = paymentId;
    payment.gatewayStatus = razorpayPayment.status;
    payment.verifiedAt = new Date().toISOString();
    payment.slipSavedAt = payment.verifiedAt;
    payment.slipNumber = payment.slipNumber || payment.receipt || payment.providerOrderId;
    const user = db.users.find((item) => Number(item.id) === Number(req.currentUser.id));
    if (user) {
        grantPaymentAccess(user, payment, payment.verifiedAt, paymentId);
    }
    await writeDbAndWait(db);
    res.json({
        message: String(payment.product || payment.type || "").toLowerCase().includes("repeatedquestion")
            ? "Payment verified. Most Repeated Questions unlocked."
            : String(payment.product || payment.type || "").toLowerCase().includes("semester")
                ? "Payment verified. Semester Premium unlocked."
                : "Payment verified. Tool Hub unlocked.",
        verified: true,
        paymentId,
        toolHubAccess: Boolean(user?.toolHubAccess),
        repeatedQuestionsAccess: Boolean(user?.repeatedQuestionsAccess),
        repeatedQuestionsSemesterAccess: user?.repeatedQuestionsSemesterAccess || {},
        accessKey: payment.accessKey || repeatedQuestionsPaymentScope(payment)?.accessKey || "",
        premiumAccess: Boolean(user?.premiumAccess || user?.semesterPremiumAccess),
        semesterPremiumAccess: Boolean(user?.semesterPremiumAccess),
        receiptKey: payment.id,
        receiptUrl: `/api/payments/${encodeURIComponent(payment.id)}/receipt.pdf`,
        user: user ? publicUser(user) : undefined
    });
});

function signupIdentifier(req) {
    const email = cleanEmail(req.body.email || req.body.identifier);
    const mobile = cleanMobile(req.body.mobile || req.body.phone || req.body.identifier);
    return { email, mobile };
}

function findSignupRequest(db, { email, mobile, role }) {
    return (db.signupRequests || []).find((item) => signupRequestMatchesIdentifier(item, { email, mobile, role }));
}

app.post("/api/auth/request-signup-otp", async (req, res) => {
    const db = await readAuthDb("request-signup-otp");
    const { email, mobile } = signupIdentifier(req);
    const name = String(req.body.name || (email ? email.split("@")[0] : "New User")).trim();
    const requestedRole = normalizeRole(req.body.role);

    if (!name) {
        return res.status(400).json({ message: "Name is required" });
    }

    if (!isValidEmail(email)) {
        return res.status(400).json({ message: "Enter a valid email address" });
    }

    if (!isValidMobile(mobile)) {
        return res.status(400).json({ message: "Enter a valid mobile number for real SMS OTP" });
    }

    if (!["Student", "Teacher"].includes(requestedRole)) {
        return res.status(403).json({ message: "Only student and teacher accounts can request signup approval." });
    }

    if (db.users.some((user) => (email && userMatchesIdentifier(user, email)) || (mobile && userMatchesIdentifier(user, mobile)))) {
        return res.status(400).json({ message: "Email or mobile already registered" });
    }

    const existingRequest = findSignupRequest(db, { email, mobile, role: requestedRole });
    if (existingRequest) {
        resetExpiredOtpWindow(existingRequest);
        const waitSeconds = otpCooldownSeconds(existingRequest);
        if (waitSeconds > 0) {
            await writeDbAndWait(db);
            return otpCooldownResponse(res, existingRequest);
        }
    }

    db.signupRequests = (db.signupRequests || []).filter((item) => {
        return !((email && cleanEmail(item.email) === email) || (mobile && cleanMobile(item.mobile || item.phone) === mobile));
    });
    await deleteMongoSignupRequestsByIdentifier({ email, mobile });

    const request = {
        id: nextUniqueAccountId(db.signupRequests || []),
        name,
        email,
        mobile,
        phone: mobile,
        branch: String(req.body.branch || "Computer Science & Engineering"),
        semester: String(req.body.semester || "3"),
        course: String(req.body.course || ""),
        admissionYear: String(req.body.admissionYear || "").trim(),
        about: String(req.body.about || "").trim(),
        photoUrl: String(req.body.photoUrl || req.body.profilePhoto || "").trim(),
        profilePhoto: String(req.body.photoUrl || req.body.profilePhoto || "").trim(),
        role: requestedRole,
        createdAt: new Date().toISOString()
    };

    const otp = await setOtp(request, "signup");
    if (!otpDeliveryOk(request)) {
        const response = otpDeliveryFailedBody(request);
        await clearOtp(request, "signup");
        return res.status(502).json(response);
    }

    db.signupRequests.push(request);
    await upsertMongoAuthRecord("signupRequests", request);
    await writeDbAndWait(db);
    res.status(201).json({
        message: "Signup OTP sent. Check your email or mobile number, then create your password.",
        request: publicUser(request),
        ...otpResponseExtra(request, otp)
    });
});

function isAccountApprovalRequired(settings, role) {
    return false;
}

function ensureAccountApprovalAllowed(db, user) {
    if (!user || normalizeRole(user.role) === "Admin") return true;
    if (user.isApproved === false || /^pending/i.test(String(user.approvalStatus || "")) || String(user.status || "").toLowerCase() === "pending") {
        user.isApproved = true;
        user.approvalStatus = "Approved";
        user.status = user.status === "Blocked" ? "Blocked" : "Active";
        user.approvedAt = user.approvedAt || new Date().toISOString();
        user.approvedBy = user.approvedBy || "System";
        user.activity = "Account activated automatically";
    }
    return true;
}
async function createSignup(req, res) {
    const db = await readAuthDb("signup");
    const { email, mobile } = signupIdentifier(req);
    const requestedRole = normalizeRole(req.body.role);
    const password = String(req.body.password || "");
    let request = findSignupRequest(db, { email, mobile, role: requestedRole });
    if (!request) {
        request = await readMongoSignupRequestByIdentifier({ email, mobile, role: requestedRole });
        if (request) {
            db.signupRequests = (db.signupRequests || []).filter((item) => item.id !== request.id);
            db.signupRequests.push(request);
        }
    }

    if (!request) {
        return res.status(404).json({ message: "Signup OTP session expired. Please request OTP again." });
    }

    const result = await verifyOtpForUser(request, req.body.otp, "signup");
    if (!result.ok) {
        await writeDbAndWait(db);
        return res.status(400).json({ message: result.message });
    }

    if (!isStrongPassword(password)) {
        return res.status(400).json({ message: "Password needs 8+ chars with uppercase, lowercase, number, and symbol" });
    }

    if (db.users.some((user) => (request.email && userMatchesIdentifier(user, request.email)) || (request.mobile && userMatchesIdentifier(user, request.mobile)))) {
        return res.status(400).json({ message: "Email or mobile already registered" });
    }

    const userId = nextUniqueAccountId(db.users);
    const studentAccountId = requestedRole === "Student" ? nextStudentAccountId(db) : "";
    const user = {
        id: userId,
        name: request.name,
        email: request.email,
        mobile: request.mobile,
        phone: request.mobile,
        identifier: request.email || request.mobile,
        authIdentifiers: [request.email, request.mobile].filter(Boolean),
        rollNumber: studentAccountId,
        studentId: studentAccountId,
        engilearnId: studentAccountId,
        teacherId: requestedRole === "Teacher" ? `TEACHER${Date.now()}` : "",
        branch: request.branch || "Computer Science & Engineering",
        semester: request.semester || "3",
        course: request.course || "",
        admissionYear: request.admissionYear || "",
        about: request.about || "",
        photoUrl: request.photoUrl || request.profilePhoto || "",
        profilePhoto: request.profilePhoto || request.photoUrl || "",
        passwordHash: await bcrypt.hash(password, 10),
        role: requestedRole,
        status: "Active",
        isVerified: true,
        isApproved: true,
        approvalStatus: "Approved",
        ownPasswordCreated: true,
        passwordCreated: true,
        isPasswordSet: true,
        hasPassword: true,
        firstLogin: false,
        activity: "Signup verified; account activated automatically",
        joined: new Date().toISOString()
    };

    db.users.push(user);
    await clearOtp(request, "signup");
    db.signupRequests = (db.signupRequests || []).filter((item) => item.id !== request.id);
    await upsertMongoAuthRecord("users", user);
    await backupAuthUser(user, "signup");
    await deleteMongoAuthRecord("signupRequests", request.id);
    await writeDbAndWait(db);
    await ensureDurableAuthUser(user, "signup");
    res.status(201).json({
        message: "Password created. Your account is active and ready to login.",
        user: publicUser(user)
    });
}

app.post("/api/auth/signup", createSignup);
app.post("/api/auth/register", createSignup);
app.post("/api/auth/complete-signup", createSignup);

app.post("/api/auth/verify-signup-otp", async (req, res) => {
    const db = await readAuthDb("verify-signup-otp");
    const identifier = req.body.identifier || req.body.email || req.body.mobile;
    const selectedRole = isAutomaticRoleValue(req.body.role) ? null : normalizeRole(req.body.role);
    const user = await findAuthUserByIdentifierWithBackup(db, identifier, selectedRole);
    await persistAuthLookupRepair(db);
    if (!user) return res.status(404).json({ message: "Account not found" });

    const result = await verifyOtpForUser(user, req.body.otp, "signup");
    if (!result.ok) {
        await writeDbAndWait(db);
        return res.status(400).json({ message: result.message });
    }
    user.isVerified = true;
    user.isApproved = true;
    user.approvalStatus = "Approved";
    user.status = "Active";
    user.activity = "Signup verified; account activated automatically";
    await clearOtp(user, "signup");
    await backupAuthUser(user, "verify-signup");
    await writeDbAndWait(db);
    res.json({
        message: "OTP verified. Your account is active and ready to login.",
        user: publicUser(user)
    });
});

app.post("/api/auth/resend-otp", async (req, res) => {
    const db = await readAuthDb("resend-otp");
    const identifier = req.body.identifier || req.body.email || req.body.mobile;
    const purpose = String(req.body.purpose || "signup").trim();
    const role = req.body.role ? normalizeRole(req.body.role) : null;
    const collection = purpose === "signup" ? (db.signupRequests || []) : db.users;
    const user = findUserByIdentifier(collection, identifier, role);
    if (!user) return res.status(404).json({ message: purpose === "signup" ? "Signup OTP request not found" : "Account not found" });
    if (!["signup", "login", "reset-password"].includes(purpose)) {
        return res.status(400).json({ message: "Invalid OTP purpose" });
    }
    resetExpiredOtpWindow(user);
    const waitSeconds = otpCooldownSeconds(user);
    if (waitSeconds > 0) {
        await writeDbAndWait(db);
        return otpCooldownResponse(res, user);
    }

    if (Number(user.otpResendCount || 0) >= OTP_MAX_RESENDS) {
        return res.status(429).json({ message: "OTP resend limit reached. Please try again later." });
    }

    const otp = await setOtp(user, purpose, { incrementResend: true, preferredChannel: identifierOtpChannel(identifier) });
    if (!otpDeliveryOk(user)) {
        const body = otpDeliveryFailedBody(user);
        await clearOtp(user, purpose);
        await writeDbAndWait(db);
        return res.status(502).json(body);
    }

    await writeDbAndWait(db);
    res.json({ message: "OTP resent successfully", expiresInMinutes: otpExpiresMinutes(), ...otpResponseExtra(user, otp) });
});

app.delete("/api/auth/cancel-signup-request", (req, res) => {
    const db = readDb();
    const identifier = req.body.identifier || req.body.email || req.body.mobile;
    const role = req.body.role ? normalizeRole(req.body.role) : null;
    const request = findUserByIdentifier(db.signupRequests || [], identifier, role);

    if (!request) {
        return res.status(404).json({ message: "Signup request not found" });
    }

    db.signupRequests = (db.signupRequests || []).filter((item) => item.id !== request.id);
    writeDb(db);
    res.json({ message: "Signup request cancelled" });
});

app.post("/api/auth/login", async (req, res) => {
    const db = await readAuthDb("login");
    const identifier = String(req.body.identifier || req.body.email || req.body.mobile || "").trim();
    const password = String(req.body.password || "");
    const selectedRole = isAutomaticRoleValue(req.body.role) ? null : normalizeRole(req.body.role);
    const user = await findAuthUserByIdentifierWithBackup(db, identifier, selectedRole);
    await persistAuthLookupRepair(db);

    if (!identifier || !password) {
        return res.status(400).json({ message: "Email/mobile number and password are required" });
    }

    if (requiresTwilioAdminLogin(user)) {
        return res.status(403).json({
            code: "TWILIO_OTP_LOGIN_REQUIRED",
            loginMethod: "twilio-sms-otp",
            message: "Academic Admin and Content Admin must use OTP login. A Twilio SMS OTP will be sent to the registered mobile number."
        });
    }

    if (user?.lockUntil && new Date(user.lockUntil).getTime() > Date.now()) {
        return res.status(423).json({ message: "Account locked after multiple failed attempts. Try again later." });
    }

    let passwordMatches = false;
    let storedPassword = "";
    if (user) {
        storedPassword = String(user.passwordHash || user.password || "");
        try {
            passwordMatches = storedPassword.startsWith("$2")
                ? await bcrypt.compare(password, storedPassword)
                : storedPassword.length > 0 && password === storedPassword;
        } catch (error) {
            console.error("[auth:login] Password compare failed", { identifier, role: selectedRole, error: error.message });
            passwordMatches = false;
        }
    }

    const mainAdminPassword = String(process.env.ADMIN001_PASSWORD || "Ankit@123");
    const mainAdminPasswordAllowed = password === mainAdminPassword;
    const identifierDigits = identifier.replace(/\D/g, "");
    const isMainAdminIdentifier = identifierDigits.endsWith("9691044918")
        || cleanEmail(identifier) === "ankitboss9691@gmail.com"
        || String(identifier || "").trim().toLowerCase() === "admin001";
    const isMainAdminPasswordRepair = user
        && mainAdminPasswordAllowed
        && (normalizeRole(user.role) === "Admin" || isMainAdminIdentifier)
        // Environment credentials are bootstrap-only. After a user-created
        // password is stored, MongoDB remains authoritative across restarts
        // and deployments and an old environment value cannot replace it.
        && (hasIncompletePasswordState(user) || !storedPassword);

    if (isMainAdminPasswordRepair) {
        if (!passwordMatches) {
            user.passwordHash = await bcrypt.hash(password, 10);
            passwordMatches = true;
            console.warn("[auth:login] Repaired main admin password hash", passwordStateSummary(user));
        }
        if (hasIncompletePasswordState(user)) {
            markPasswordCreated(user, "Main admin password flags repaired during login");
            console.warn("[auth:login] Repaired main admin password flags", passwordStateSummary(user));
        }
    }
    if (user && passwordMatches && hasIncompletePasswordState(user)) {
        console.warn("[auth:login] Repaired stale password setup flags", passwordStateSummary(user));
        markPasswordCreated(user, "Password setup flags repaired after successful password verification");
        await upsertMongoAuthRecord("users", user).catch((error) => {
            console.error("[auth:login] Mongo password flag repair failed:", error.message);
        });
        await backupAuthUser(user, "password-flag-repair");
        await writeDbAndWait(db);
    }

    if (user && !passwordMatches && hasIncompletePasswordState(user) && user.mustSetPassword) {
        console.warn("[auth:login] Password setup required", passwordStateSummary(user));
        return res.status(403).json({
            message: "Create your own password first. Use Forgot Password / OTP reset, then login with your new password.",
            code: "PASSWORD_SETUP_REQUIRED"
        });
    }

    if (!user || !passwordMatches) {
        if (user) {
            user.failedLoginAttempts = Number(user.failedLoginAttempts || user.loginAttempts || 0) + 1;
            user.loginAttempts = user.failedLoginAttempts;
            if (user.failedLoginAttempts >= LOGIN_LOCK_ATTEMPTS) {
                user.lockUntil = new Date(Date.now() + LOGIN_LOCK_MINUTES * 60 * 1000).toISOString();
                user.activity = "Account locked after failed login attempts";
            }
            logAudit(db, req, "Login failed", `Invalid password for ${user.email || user.mobile}`, user);
            await writeDbAndWait(db);
        }
        return res.status(401).json({ message: "Invalid login credentials" });
    }
    ensureAccountApprovalAllowed(db, user);

    if (user.status === "Blocked" || user.accountArchived === true) {
        return res.status(403).json({ message: "This account is blocked" });
    }

    user.activity = "Logged in";
    user.lastLogin = new Date().toISOString();
    logAudit(db, req, "Login successful", `${user.email || user.mobile} (${user.role})`, user);
    return issueAuthSession(res, db, user, "Login successful", req);
});

app.post("/api/auth/forgot-password", async (req, res) => {
    const db = await readAuthDb("forgot-password");
    const identifier = String(req.body.identifier || req.body.email || req.body.mobile || "").trim();
    const selectedRole = isAutomaticRoleValue(req.body.role) ? null : normalizeRole(req.body.role);
    const user = await findAuthUserByIdentifierWithBackup(db, identifier, selectedRole);
    await persistAuthLookupRepair(db);

    if (!identifier) {
        return res.status(400).json({ message: "Email or mobile number is required" });
    }

    if (!user) {
        return res.status(404).json({ message: "Account not found for selected role" });
    }

    resetExpiredOtpWindow(user);
    const waitSeconds = otpCooldownSeconds(user);
    if (waitSeconds > 0) {
        await writeDbAndWait(db);
        return otpCooldownResponse(res, user);
    }

    const adminEmailOtp = normalizeRole(user.role) === "Admin" && isValidEmail(cleanEmail(user.email));
    const preferredChannel = adminEmailOtp ? "email" : identifierOtpChannel(identifier);
    const otp = await setOtp(user, "reset-password", { preferredChannel });
    if (!otpDeliveryOk(user) && normalizeRole(user.role) !== "Admin") {
        const body = otpDeliveryFailedBody(user);
        await clearOtp(user, "reset-password");
        await writeDbAndWait(db);
        return res.status(502).json(body);
    }

    user.passwordResetVerified = false;
    user.activity = "Password reset OTP sent";
    db.passwordResetRequests = [{
        id: nextId(db.passwordResetRequests || []),
        userId: user.id,
        role: user.role,
        identifier,
        createdAt: new Date().toISOString(),
        expiresAt: user.otpExpiresAt
    }, ...(db.passwordResetRequests || [])].slice(0, 100);
    await writeDbAndWait(db);

    res.json({
        message: preferredChannel === "sms"
            ? "Password reset OTP sent to your registered mobile number."
            : "Password reset OTP sent to your registered email address.",
        expiresAt: user.otpExpiresAt,
        ...otpResponseExtra(user, otp)
    });
});

app.post("/api/auth/verify-reset-otp", async (req, res) => {
    const db = await readAuthDb("verify-reset-otp");
    const identifier = String(req.body.identifier || req.body.email || req.body.mobile || "").trim();
    const selectedRole = isAutomaticRoleValue(req.body.role) ? null : normalizeRole(req.body.role);
    const user = await findAuthUserByIdentifierWithBackup(db, identifier, selectedRole);
    await persistAuthLookupRepair(db);
    if (!user) {
        console.warn("[auth:verify-reset-otp] Account not found", { identifier, role: selectedRole });
        return res.status(404).json({ message: "Account not found" });
    }

    const result = await verifyOtpForUser(user, req.body.otp, "reset-password");
    if (!result.ok) {
        console.warn("[auth:verify-reset-otp] OTP rejected", { ...passwordStateSummary(user), reason: result.message });
        await writeDbAndWait(db);
        return res.status(400).json({ message: result.message });
    }

    user.passwordResetVerified = true;
    await clearOtp(user, "reset-password");
    console.info("[auth:verify-reset-otp] OTP verified", passwordStateSummary(user));
    await writeDbAndWait(db);
    res.json({ message: "OTP verified. You can reset your password now." });
});

app.post("/api/auth/reset-password", async (req, res) => {
    const db = await readAuthDb("reset-password");
    const identifier = String(req.body.identifier || req.body.email || req.body.mobile || "").trim();
    const resetToken = String(req.body.token || req.body.resetToken || "").trim();
    const newPassword = String(req.body.newPassword || req.body.password || "");
    const selectedRole = isAutomaticRoleValue(req.body.role) ? null : normalizeRole(req.body.role);
    const user = (await findAuthUserByIdentifierWithBackup(db, identifier, selectedRole))
        || (resetToken ? db.users.find((item) => item.resetPasswordHash && (!selectedRole || normalizeRole(item.role) === selectedRole)) : null);
    await persistAuthLookupRepair(db);

    if (!identifier) {
        return res.status(400).json({ message: "Email or mobile number is required" });
    }

    if (!user) {
        return res.status(404).json({ message: "Account not found for selected role" });
    }

    if (newPassword.length < 6) {
        return res.status(400).json({ message: "New password must be at least 6 characters" });
    }

    if (!user.passwordResetVerified) {
        return res.status(403).json({ message: "Verify reset OTP before changing password" });
    }

    user.passwordHash = await bcrypt.hash(newPassword, 10);
    markPasswordCreated(user, "Password reset");
    await clearOtp(user, "reset-password");
    user.loginAttempts = 0;
    user.failedLoginAttempts = 0;
    delete user.refreshTokenHash;
    delete user.lockUntil;
    console.info("[auth:reset-password] Password reset completed", passwordStateSummary(user));
    db.sessions = (db.sessions || []).filter((session) => String(session.userId) !== String(user.id));
    await upsertMongoAuthRecord("users", user).catch((error) => {
        console.error("[auth:reset-password] Mongo password persistence failed:", error.message);
    });
    await backupAuthUser(user, "reset-password");
    await writeDbAndWait(db);
    await ensureDurableAuthUser(user, "reset-password");

    res.json({
        message: "Password reset successful. Login with your new password.",
        canLoginWithNewPassword: true,
        user: publicUser(user)
    });
});

app.post("/api/auth/send-login-otp", async (req, res) => {
    const db = await readAuthDb("send-login-otp");
    const identifier = String(req.body.identifier || req.body.email || req.body.mobile || "").trim();
    const selectedRole = isAutomaticRoleValue(req.body.role) ? null : normalizeRole(req.body.role);
    const isResend = Boolean(req.body.resend);
    const user = await findAuthUserByIdentifierWithBackup(db, identifier, selectedRole);
    await persistAuthLookupRepair(db);
    if (!user) {
        const email = cleanEmail(identifier);
        const mobile = cleanMobile(identifier);
        const pendingSignup = findSignupRequest(db, { email, mobile, role: selectedRole })
            || await readMongoSignupRequestByIdentifier({ email, mobile, role: selectedRole });
        if (pendingSignup) {
            return res.status(409).json({
                message: "Signup is not complete. Open Create Account, verify the signup OTP, and create your password.",
                pendingSignup: true,
                action: "complete_signup"
            });
        }
        return res.status(404).json({ message: "Account not found" });
    }
    ensureAccountApprovalAllowed(db, user);
    if (user.status === "Blocked" || user.accountArchived === true) return res.status(403).json({ message: "This account is blocked" });
    const twilioAdminLogin = requiresTwilioAdminLogin(user);
    if (twilioAdminLogin && (SMS_PROVIDER !== "twilio" || !smsProviderConfigured())) {
        return res.status(503).json({
            code: "TWILIO_SMS_REQUIRED",
            message: "Twilio SMS OTP is required for Academic Admin and Content Admin login, but Twilio is not configured."
        });
    }
    if (twilioAdminLogin && !isValidMobile(normalizeSmsRecipient(user.mobile))) {
        return res.status(400).json({
            code: "ADMIN_MOBILE_REQUIRED",
            message: "A valid registered mobile number is required for this admin account."
        });
    }
    resetExpiredOtpWindow(user);
    const waitSeconds = otpCooldownSeconds(user);
    if (waitSeconds > 0) {
        await writeDbAndWait(db);
        return otpCooldownResponse(res, user);
    }

    if (isResend && Number(user.otpResendCount || 0) >= OTP_MAX_RESENDS) return res.status(429).json({ message: "OTP resend limit reached" });

    const adminEmailOtp = normalizeRole(user.role) === "Admin" && isValidEmail(cleanEmail(user.email));
    const preferredChannel = twilioAdminLogin && !adminEmailOtp ? "sms" : adminEmailOtp ? "email" : identifierOtpChannel(identifier);
    const otp = await setOtp(user, "login", { incrementResend: isResend, preferredChannel });
    const sentEmailOtp = Boolean(user.otpDelivery?.email?.sent);
    const sentSmsOtp = Boolean(user.otpDelivery?.sms?.sent);
    const deliverySucceeded = twilioAdminLogin && !adminEmailOtp
        ? sentSmsOtp && user.otpDelivery?.sms?.provider === "twilio"
        : otpDeliveryOk(user);
    if (!deliverySucceeded) {
        const body = otpDeliveryFailedBody(user);
        await clearOtp(user, "login");
        await writeDbAndWait(db);
        return res.status(502).json(body);
    }

    await writeDbAndWait(db);
    res.json({
        message: twilioAdminLogin
            ? (twilioAdminLogin && !adminEmailOtp ? "Twilio SMS login OTP sent to your registered mobile number." : "Admin login OTP sent to your registered email address.")
            : sentEmailOtp
            ? "Login OTP sent to your registered email address."
            : sentSmsOtp
            ? "Login OTP sent to your registered mobile number."
            : "Login OTP sent to your registered email or mobile.",
        expiresInMinutes: otpExpiresMinutes(),
        ...otpResponseExtra(user, otp)
    });
});

app.post("/api/auth/verify-login-otp", async (req, res) => {
    const db = await readAuthDb("verify-login-otp", { forceRefresh: true });
    const identifier = String(req.body.identifier || req.body.email || req.body.mobile || "").trim();
    const selectedRole = isAutomaticRoleValue(req.body.role) ? null : normalizeRole(req.body.role);
    const user = await findAuthUserByIdentifierWithBackup(db, identifier, selectedRole);
    await persistAuthLookupRepair(db);
    if (!user) return res.status(404).json({ message: "Account not found" });
    ensureAccountApprovalAllowed(db, user);
    if (user.status === "Blocked" || user.accountArchived === true) return res.status(403).json({ message: "This account is blocked" });
    // Delivery metadata lives with the durable challenge too. Use it here so
    // an older account snapshot cannot reject the OTP that was just sent.
    const loginChallenge = await readOtpChallenge(user, "login");
    if (loginChallenge?.otpDelivery) user.otpDelivery = loginChallenge.otpDelivery;
    const verifiedAdminEmailOtp = normalizeRole(user.role) === "Admin" && emailDeliveryOk(user);
    if (requiresTwilioAdminLogin(user) && !verifiedAdminEmailOtp && !(smsDeliveryOk(user) && user.otpDelivery?.sms?.provider === "twilio")) {
        await clearOtp(user, "login");
        await writeDbAndWait(db);
        return res.status(403).json({
            code: "TWILIO_SMS_REQUIRED",
            message: "Academic Admin and Content Admin must verify a Twilio SMS OTP before login."
        });
    }

    const result = await verifyOtpForUser(user, req.body.otp, "login");
    if (!result.ok) {
        await writeDbAndWait(db);
        return res.status(400).json({ message: result.message });
    }

    await clearOtp(user, "login");
    return issueAuthSession(res, db, user, "OTP login successful");
});

app.post("/api/auth/refresh-token", async (req, res) => {
    const refreshToken = req.cookies?.[COOKIE_NAME];
    if (!refreshToken) return res.status(401).json({ message: "Refresh token missing" });

    let payload;
    try {
        payload = jwt.verify(refreshToken, REFRESH_TOKEN_SECRET);
    } catch (error) {
        clearRefreshCookie(res);
        return res.status(401).json({ message: "Refresh token expired or invalid" });
    }

    let db;
    try {
        db = await readMongoAdminUsersDb({ includeSupabaseBackup: false }) || readDb();
    } catch (error) {
        console.error("[refresh-token] Mongo auth-state read failed:", error.message);
        return res.status(503).json({ message: "Could not check your login right now. Please retry." });
    }
    const refreshHash = hashToken(refreshToken);
    const user = db.users.find((item) => Number(item.id) === Number(payload.id)
        && item.refreshTokenHash === refreshHash)
        || db.users.find((item) => item.refreshTokenHash === refreshHash);
    if (!user) {
        clearRefreshCookie(res);
        return res.status(401).json({ message: "Invalid refresh token" });
    }
    logAudit(db, req, "Refresh token rotated", user.email || user.mobile, user);
    return issueAuthSession(res, db, user, "Token refreshed", req);
});

app.get("/api/auth/me", requireAuth, (req, res) => {
    if (!req.currentUser) {
        return res.status(404).json({ message: "User not found" });
    }

    res.json({ user: publicUser(req.currentUser) });
});

app.get("/api/auth/verify", requireAuth, (req, res) => {
    const user = req.currentUser;

    if (!user || user.status === "Blocked" || user.accountArchived === true) {
        return res.status(401).json({ message: "Token user is not active" });
    }

    res.json({ valid: true, user: publicUser(user) });
});

app.get("/api/user/profile", requireAuth, (req, res) => {
    const user = req.currentUser;
    if (!user || user.status === "Blocked" || user.accountArchived === true) {
        return res.status(404).json({ message: "User profile not found" });
    }
    res.json({ user: publicUser(user) });
});

app.get("/api/admin/dashboard", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const pendingRequests = [];
    res.json({
        admin: publicUser(req.currentUser),
        stats: {
            users: db.users.length,
            students: db.users.filter((user) => user.role === "Student").length,
            teachers: db.users.filter((user) => user.role === "Teacher").length,
            lectures: db.lectures.length,
            assignments: db.assignments.length,
            pendingRequests: pendingRequests.length
        },
        recentUsers: db.users.slice(-10).reverse().map(publicUser),
        pendingRequests: pendingRequests.map(publicUser)
    });
});

app.post("/api/auth/logout", (req, res) => {
    const db = readDb();
    const accessToken = tokenFromRequest(req);
    const token = req.cookies?.[COOKIE_NAME];
    let userId = null;
    try {
        userId = token ? jwt.verify(token, REFRESH_TOKEN_SECRET).id : null;
    } catch (error) {
        userId = null;
    }
    if (!userId && req.headers.authorization) {
        try {
            const bearer = req.headers.authorization.replace(/^Bearer\s+/i, "");
            userId = jwt.verify(bearer, JWT_SECRET).id;
        } catch (error) {
            userId = null;
        }
    }
    const user = db.users.find((item) => item.id === userId);
    if (user) delete user.refreshTokenHash;
    if (accessToken) {
        const decoded = jwt.decode(accessToken);
        db.tokenBlacklist = [{
            id: nextId(db.tokenBlacklist || []),
            tokenHash: hashToken(accessToken),
            userId,
            expiresAt: decoded?.exp ? new Date(decoded.exp * 1000).toISOString() : new Date(Date.now() + 15 * 60 * 1000).toISOString(),
            createdAt: new Date().toISOString()
        }, ...(db.tokenBlacklist || [])].slice(0, 500);
    }
    db.sessions = (db.sessions || []).filter((session) => session.userId !== userId);
    logAudit(db, req, "Logout", user ? user.email || user.mobile : "Unknown user", user);
    writeDb(db);
    clearRefreshCookie(res);
    res.json({ message: "Logout successful" });
});

app.get("/api/lms/options", requireAuth, (req, res) => {
    const db = readDb();
    res.json({
        branches: [...new Set(db.subjects.map((item) => item.branch).filter(Boolean))],
        semesters: [...new Set(db.subjects.map((item) => String(item.semester)).filter(Boolean))],
        courses: db.courses,
        subjects: db.subjects
    });
});

app.get("/api/admin/analytics", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const watched = [...db.watchHistory].sort((a, b) => Number(b.progress || 0) - Number(a.progress || 0));
    const mostWatched = [...db.lectures].sort((a, b) => Number(b.views || 0) - Number(a.views || 0)).slice(0, 5);
    const pendingRequests = [];
    const todayKey = new Date().toISOString().slice(0, 10);
    const visits = db.visits || [];
    res.json({
        totalStudents: db.users.filter((user) => user.role === "Student").length,
        totalAdmins: db.users.filter((user) => user.role === "Admin").length,
        totalVideos: db.lectures.length,
        totalAssignments: db.assignments.length,
        totalSubjects: db.subjects.length,
        blockedStudents: db.users.filter((user) => user.role === "Student" && user.status === "Blocked").length,
        pendingRequests: pendingRequests.length,
        totalVisits: visits.length,
        uniqueVisitors: new Set(visits.map((visit) => visit.visitorId).filter(Boolean)).size,
        todayVisits: visits.filter((visit) => String(visit.createdAt || "").slice(0, 10) === todayKey).length,
        mostWatched,
        activity: watched.slice(0, 20),
        logs: (db.adminLogs || []).slice(0, 30)
    });
});

app.get("/api/admin/lms", requireAuth, requireAdmin, async (req, res) => {
    const db = await readPersistentDb("admin-lms");
    const mainAdmin = isMainAdmin(req.currentUser);
    res.json({
        users: db.users.map(publicUser),
        admins: db.users.filter((user) => user.role === "Admin").map(publicUser),
        pendingRequests: [],
        subjects: db.subjects,
        lectures: db.lectures,
        assignments: db.assignments,
        submissions: db.submissions,
        watchHistory: db.watchHistory,
        bookmarks: db.bookmarks,
        content: db.content,
        payments: db.payments,
        exams: db.exams,
        aiTools: sortAiTools(db.aiTools),
        notifications: db.notifications,
        liveClasses: db.liveClasses,
        courses: db.courses,
        contacts: db.contacts || [],
        visits: db.visits || [],
        settings: db.settings,
        logs: mainAdmin
            ? (db.adminLogs || [])
            : (db.adminLogs || []).filter((log) => Number(log.adminId) === Number(req.currentUser.id) || String(log.adminName) === String(req.currentUser.name))
    });
});

app.post("/api/admin/subjects", requireAuth, requireAdmin, async (req, res) => {
    const db = readDb();
    const subject = {
        id: nextId(db.subjects),
        name: String(req.body.name || "").trim(),
        branch: String(req.body.branch || "").trim(),
        semester: String(req.body.semester || "").trim(),
        course: String(req.body.course || "").trim(),
        teacher: String(req.body.teacher || "").trim()
    };

    if (!subject.name || !subject.branch || !subject.semester || !subject.course) {
        return res.status(400).json({ message: "Subject, branch, semester, and course are required" });
    }

    db.subjects.push(subject);
    logAdmin(db, req.currentUser, "Subject added", subject.name);
    await writeDbAndWait(db);
    res.status(201).json({ subject });
});

app.put("/api/admin/subjects/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const subject = db.subjects.find((item) => item.id === Number(req.params.id));
    if (!subject) return res.status(404).json({ message: "Subject not found" });
    Object.assign(subject, req.body);
    logAdmin(db, req.currentUser, "Subject updated", subject.name);
    writeDb(db);
    res.json({ subject });
});

app.delete("/api/admin/subjects/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    db.subjects = db.subjects.filter((item) => item.id !== Number(req.params.id));
    logAdmin(db, req.currentUser, "Subject deleted", `ID ${req.params.id}`);
    writeDb(db);
    res.json({ message: "Subject deleted" });
});

app.post("/api/admin/lectures", requireAuth, requireAdmin, upload.fields([{ name: "videoFile", maxCount: 1 }, { name: "resourceFile", maxCount: 1 }, { name: "thumbnail", maxCount: 1 }]), async (req, res) => {
    const db = readDb();
    const videoFile = req.files?.videoFile?.[0];
    const resourceFile = req.files?.resourceFile?.[0];
    const thumbnail = req.files?.thumbnail?.[0];
    const lecture = {
        id: nextId(db.lectures),
        title: String(req.body.title || "").trim(),
        description: String(req.body.description || "").trim(),
        subject: String(req.body.subject || "").trim(),
        chapter: String(req.body.chapter || "").trim(),
        teacherName: String(req.body.teacherName || "").trim(),
        branch: String(req.body.branch || "").trim(),
        semester: String(req.body.semester || "").trim(),
        course: String(req.body.course || "").trim(),
        sourceType: videoFile ? "mp4" : String(req.body.sourceType || "youtube"),
        videoUrl: videoFile ? `/uploads/${videoFile.filename}` : String(req.body.videoUrl || "").trim(),
        notesUrl: resourceFile ? `/uploads/${resourceFile.filename}` : String(req.body.notesUrl || "").trim(),
        thumbnailUrl: thumbnail ? `/uploads/${thumbnail.filename}` : String(req.body.thumbnailUrl || "").trim(),
        resourceMeta: filePayload(resourceFile),
        videoMeta: filePayload(videoFile),
        views: 0,
        isSubscriber: boolValue(req.body.isSubscriber, false),
        isActive: boolValue(req.body.isActive, true),
        createdAt: new Date().toISOString()
    };

    if (!lecture.title || !lecture.subject || !lecture.branch || !lecture.semester || !lecture.course || !lecture.videoUrl) {
        return res.status(400).json({ message: "Title, subject, branch, semester, course, and video are required" });
    }

    db.lectures.push(lecture);
    logAdmin(db, req.currentUser, "Lecture uploaded", lecture.title);
    await writeDbAndWait(db);
    res.status(201).json({ lecture });
});

app.put("/api/admin/lectures/:id", requireAuth, requireAdmin, upload.fields([{ name: "videoFile", maxCount: 1 }, { name: "resourceFile", maxCount: 1 }, { name: "thumbnail", maxCount: 1 }]), (req, res) => {
    const db = readDb();
    const lecture = db.lectures.find((item) => item.id === Number(req.params.id));
    if (!lecture) return res.status(404).json({ message: "Lecture not found" });
    const videoFile = req.files?.videoFile?.[0];
    const resourceFile = req.files?.resourceFile?.[0];
    const thumbnail = req.files?.thumbnail?.[0];
    Object.assign(lecture, req.body, {
        videoUrl: videoFile ? `/uploads/${videoFile.filename}` : (req.body.videoUrl || lecture.videoUrl),
        notesUrl: resourceFile ? `/uploads/${resourceFile.filename}` : (req.body.notesUrl || lecture.notesUrl),
        thumbnailUrl: thumbnail ? `/uploads/${thumbnail.filename}` : (req.body.thumbnailUrl || lecture.thumbnailUrl),
        isSubscriber: boolValue(req.body.isSubscriber, lecture.isSubscriber === true),
        isActive: boolValue(req.body.isActive, lecture.isActive !== false),
        updatedAt: new Date().toISOString()
    });
    logAdmin(db, req.currentUser, "Lecture updated", lecture.title);
    writeDb(db);
    res.json({ lecture });
});

app.delete("/api/admin/lectures/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    db.lectures = db.lectures.filter((item) => item.id !== Number(req.params.id));
    db.watchHistory = db.watchHistory.filter((item) => item.lectureId !== Number(req.params.id));
    db.bookmarks = db.bookmarks.filter((item) => item.lectureId !== Number(req.params.id));
    logAdmin(db, req.currentUser, "Lecture deleted", `ID ${req.params.id}`);
    writeDb(db);
    res.json({ message: "Lecture deleted" });
});

app.post("/api/admin/assignments", requireAuth, requireAdmin, upload.single("file"), async (req, res) => {
    const db = readDb();
    const assignment = {
        id: nextId(db.assignments),
        title: String(req.body.title || "").trim(),
        subject: String(req.body.subject || "").trim(),
        branch: String(req.body.branch || "").trim(),
        semester: String(req.body.semester || "").trim(),
        course: String(req.body.course || "").trim(),
        deadline: String(req.body.deadline || "").trim(),
        description: String(req.body.description || "").trim(),
        fileUrl: req.file ? `/uploads/${req.file.filename}` : String(req.body.fileUrl || "").trim(),
        fileMeta: filePayload(req.file),
        createdAt: new Date().toISOString()
    };
    if (!assignment.title || !assignment.subject || !assignment.deadline) {
        return res.status(400).json({ message: "Assignment title, subject, and deadline are required" });
    }
    db.assignments.push(assignment);
    logAdmin(db, req.currentUser, "Assignment added", assignment.title);
    await writeDbAndWait(db);
    res.status(201).json({ assignment });
});

app.delete("/api/admin/assignments/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    db.assignments = db.assignments.filter((item) => item.id !== Number(req.params.id));
    db.submissions = db.submissions.filter((item) => item.assignmentId !== Number(req.params.id));
    logAdmin(db, req.currentUser, "Assignment deleted", `ID ${req.params.id}`);
    writeDb(db);
    res.json({ message: "Assignment deleted" });
});

app.post("/api/admin/notifications", requireAuth, requireAdmin, async (req, res) => {
    const db = readDb();
    const targetUserId = req.body.targetUserId ? Number(req.body.targetUserId) : null;
    const targetUser = targetUserId ? db.users.find((user) => Number(user.id) === targetUserId) : null;
    const requestedAudience = String(req.body.audience || "All Students").trim();
    const personal = requestedAudience === "Personal" || Boolean(targetUserId || req.body.targetEmail);
    if (personal && !targetUser && !req.body.targetEmail) {
        return res.status(404).json({ message: "Target account not found for personal notification" });
    }
    const notification = {
        id: nextId(db.notifications),
        title: String(req.body.title || "").trim(),
        audience: personal ? "Personal" : requestedAudience,
        branch: personal ? String(targetUser?.branch || "") : String(req.body.branch || ""),
        semester: personal ? String(targetUser?.semester || "") : String(req.body.semester || ""),
        targetUserId: personal ? Number(targetUser?.id || targetUserId || 0) : null,
        targetEmail: personal ? cleanEmail(req.body.targetEmail || targetUser?.email || "") : "",
        targetName: personal ? String(targetUser?.name || req.body.targetName || "").trim() : "",
        status: "Sent",
        message: String(req.body.message || "").trim(),
        createdAt: new Date().toISOString()
    };
    if (!notification.title || !notification.message) {
        return res.status(400).json({ message: "Notification title and message are required" });
    }
    db.notifications.unshift(notification);
    if (!personal) db.settings.announcement = notification.message;
    logAdmin(db, req.currentUser, personal ? "Personal notification sent" : "Notification sent", personal ? `${notification.title} -> ${notification.targetEmail || notification.targetUserId}` : notification.title);
    await writeDbAndWait(db);
    res.status(201).json({ notification });
});


app.post("/api/admin/live-classes", requireAuth, requireAdmin, async (req, res) => {
    const db = readDb();
    const liveClass = {
        id: nextId(db.liveClasses),
        title: String(req.body.title || "").trim(),
        subject: String(req.body.subject || "").trim(),
        branch: String(req.body.branch || "").trim(),
        semester: String(req.body.semester || "").trim(),
        course: String(req.body.course || "").trim(),
        teacherName: String(req.body.teacherName || "").trim(),
        startsAt: String(req.body.startsAt || "").trim(),
        meetingUrl: String(req.body.meetingUrl || "").trim(),
        status: "Scheduled"
    };
    if (!liveClass.title || !liveClass.meetingUrl || !liveClass.startsAt) {
        return res.status(400).json({ message: "Live class title, meeting link, and time are required" });
    }
    db.liveClasses.push(liveClass);
    logAdmin(db, req.currentUser, "Live class scheduled", liveClass.title);
    await writeDbAndWait(db);
    res.status(201).json({ liveClass });
});

app.delete("/api/admin/live-classes/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    db.liveClasses = db.liveClasses.filter((item) => item.id !== Number(req.params.id));
    writeDb(db);
    res.json({ message: "Live class deleted" });
});

app.post("/api/admin/ai-tools", requireAuth, requireAdmin, async (req, res) => {
    const db = readDb();
    const tool = normalizeAiTool({
        ...req.body,
        id: nextId(db.aiTools || []),
        createdAt: new Date().toISOString()
    });

    if (!tool.name || !tool.category) {
        return res.status(400).json({ message: "Tool name and category are required" });
    }

    db.aiTools = [tool, ...(db.aiTools || [])];
    logAdmin(db, req.currentUser, "AI tool added", tool.name);
    await writeDbAndWait(db);
    res.status(201).json({ tool });
});

app.put("/api/admin/ai-tools/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const index = (db.aiTools || []).findIndex((item) => item.id === Number(req.params.id));
    if (index === -1) return res.status(404).json({ message: "AI tool not found" });

    db.aiTools[index] = normalizeAiTool({
        ...db.aiTools[index],
        ...req.body,
        id: db.aiTools[index].id,
        updatedAt: new Date().toISOString()
    });
    logAdmin(db, req.currentUser, "AI tool updated", db.aiTools[index].name);
    writeDb(db);
    res.json({ tool: db.aiTools[index] });
});

app.patch("/api/admin/ai-tools/:id/toggle", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const tool = (db.aiTools || []).find((item) => item.id === Number(req.params.id));
    if (!tool) return res.status(404).json({ message: "AI tool not found" });

    const field = req.body.field === "isVisible" ? "isVisible" : "isActive";
    tool[field] = !boolValue(tool[field], true);
    const normalized = normalizeAiTool({ ...tool, updatedAt: new Date().toISOString() });
    Object.assign(tool, normalized);
    logAdmin(db, req.currentUser, field === "isVisible" ? "AI tool visibility changed" : "AI tool activation changed", tool.name);
    writeDb(db);
    res.json({ tool });
});

app.delete("/api/admin/ai-tools/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const tool = (db.aiTools || []).find((item) => item.id === Number(req.params.id));
    if (!tool) return res.status(404).json({ message: "AI tool not found" });

    db.aiTools = db.aiTools.filter((item) => item.id !== Number(req.params.id));
    logAdmin(db, req.currentUser, "AI tool removed", tool.name);
    writeDb(db);
    res.json({ message: "AI tool deleted" });
});

app.put("/api/admin/profile", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const admin = db.users.find((user) => user.id === req.currentUser.id);

    if (!admin) {
        return res.status(404).json({ message: "Admin not found" });
    }

    const email = String(req.body.email || admin.email || "").trim().toLowerCase();
    if (!email.includes("@")) {
        return res.status(400).json({ message: "Valid email required" });
    }

    if (db.users.some((user) => user.id !== admin.id && String(user.email).toLowerCase() === email)) {
        return res.status(400).json({ message: "Email already exists" });
    }

    admin.name = String(req.body.name || admin.name || "Admin").trim();
    admin.email = email;
    admin.adminId = String(req.body.adminId || admin.adminId || "ADMIN001").trim().toUpperCase();
    admin.phone = String(req.body.phone || "").trim();
    admin.department = String(req.body.department || "").trim();
    admin.designation = String(req.body.designation || "Administrator").trim();
    admin.permissions = String(req.body.permissions || "").trim();
    admin.about = String(req.body.about || "").trim();
    admin.activity = "Admin profile updated";
    admin.profileUpdatedAt = new Date().toISOString();

    logAdmin(db, admin, "Admin profile updated", admin.email);
    writeDb(db);
    res.json({ message: "Admin profile saved", user: publicUser(admin) });
});
app.patch("/api/admin/settings", requireAuth, requireAdmin, async (req, res) => {
    const db = await readAuthDb("admin-settings");
    const { currentPassword, newPassword, ...settingsBody } = req.body;
    const wantsThemeChange = Object.prototype.hasOwnProperty.call(settingsBody, "themeEngine");
    const wantsAccountApprovalChange = Object.prototype.hasOwnProperty.call(settingsBody, "accountApproval");
    const isMainAdmin = String(req.currentUser.adminId || "").toUpperCase() === "ADMIN001"
        || String(req.currentUser.adminType || "").toLowerCase() === "main";

    if (wantsThemeChange && !isMainAdmin) {
        return res.status(403).json({ message: "Only Main Admin can update website themes" });
    }
    if (wantsAccountApprovalChange && !isMainAdmin) {
        return res.status(403).json({ message: "Only Main Admin can change account approval status" });
    }

    db.settings = {
        ...db.settings,
        ...settingsBody,
        sections: {
            ...(db.settings?.sections || {}),
            ...(settingsBody.sections || {})
        },
        visibility: {
            ...(db.settings?.visibility || {}),
            ...(settingsBody.visibility || {})
        },
        aiToolCategories: {
            ...(db.settings?.aiToolCategories || {}),
            ...(settingsBody.aiToolCategories || {})
        },
        accountApproval: {
            ...(db.settings?.accountApproval || {}),
            ...(settingsBody.accountApproval || {})
        },
        subscription: {
            ...(db.settings?.subscription || {}),
            ...(settingsBody.subscription || {})
        },
        toolHub: {
            ...(db.settings?.toolHub || {}),
            ...(settingsBody.toolHub || {})
        },
        repeatedQuestions: {
            ...(db.settings?.repeatedQuestions || {}),
            ...(settingsBody.repeatedQuestions || {})
        },
        themeEngine: {
            ...(db.settings?.themeEngine || {}),
            ...(settingsBody.themeEngine || {})
        }
    };
    db.settings.sections.videos = boolValue(db.settings.sections.videos, true);
    db.settings.sections.pyq = boolValue(db.settings.sections.pyq, true);
    db.settings.sections.tools = boolValue(db.settings.sections.tools, true);
    db.settings.sections.prompts = boolValue(db.settings.sections.prompts, true);
    db.settings.visibility.videos = boolValue(db.settings.visibility.videos, true);
    db.settings.visibility.pyq = boolValue(db.settings.visibility.pyq, true);
    db.settings.visibility.tools = boolValue(db.settings.visibility.tools, true);
    db.settings.visibility.prompts = boolValue(db.settings.visibility.prompts, true);
    db.settings.accountApproval = normalizeAccountApprovalSettings({ enabled: false, teacherEnabled: false });
    (db.users || []).forEach(normalizeUser);
    db.settings.subscription.videos = boolValue(db.settings.subscription.videos, true);
    db.settings.toolHub = {
        visible: boolValue(db.settings.toolHub?.visible, true),
        accessMode: db.settings.toolHub?.accessMode === "free" ? "free" : "paid",
        price: Number(db.settings.toolHub?.price || 100),
        qrImage: String(db.settings.toolHub?.qrImage || ""),
        upiId: String(db.settings.toolHub?.upiId || ""),
        payeeName: String(db.settings.toolHub?.payeeName || "EngiLearn"),
        instructions: String(db.settings.toolHub?.instructions || "Pay and contact admin to unlock Tool Hub access.")
    };
    db.settings.advertising = {
        enabled: boolValue(db.settings.advertising?.enabled, false),
        visible: boolValue(db.settings.advertising?.visible, true),
        placement: String(db.settings.advertising?.placement || "home"),
        title: String(db.settings.advertising?.title || ""),
        message: String(db.settings.advertising?.message || ""),
        linkUrl: String(db.settings.advertising?.linkUrl || ""),
        imageUrl: String(db.settings.advertising?.imageUrl || "")
    };
    db.settings.repeatedQuestions = {
        visible: boolValue(db.settings.repeatedQuestions?.visible, true),
        accessMode: db.settings.repeatedQuestions?.accessMode === "free" ? "free" : "paid",
        price: Math.max(0, Number(db.settings.repeatedQuestions?.price ?? 100))
    };
    db.settings.themeEngine = {
        activeTheme: String(db.settings.themeEngine?.activeTheme || "nothing-os"),
        defaultTheme: String(db.settings.themeEngine?.defaultTheme || db.settings.themeEngine?.activeTheme || "nothing-os"),
        allowUserPreference: boolValue(db.settings.themeEngine?.allowUserPreference, true),
        allowPreview: boolValue(db.settings.themeEngine?.allowPreview, true),
        updatedAt: new Date().toISOString(),
        customThemes: Array.isArray(db.settings.themeEngine?.customThemes) ? db.settings.themeEngine.customThemes : []
    };

    if (currentPassword && newPassword) {
        const admin = db.users.find((user) => user.id === req.currentUser.id);
        const ok = await bcrypt.compare(String(currentPassword), admin.passwordHash || "");
        if (!ok) return res.status(400).json({ message: "Current password is wrong" });
        admin.passwordHash = await bcrypt.hash(String(newPassword), 10);
        markPasswordCreated(admin, "Password changed");
        logAdmin(db, req.currentUser, "Password changed", admin.email);
    }
    await ensureDurableAuthSettings(db);
    res.json({ settings: db.settings });
});

app.get("/api/admin/users", requireAuth, requireAdmin, async (req, res) => {
    const db = await readAuthDb("admin-users");
    if (isMongoReady()) {
        try {
            const mongoDb = await readMongoAdminUsersDb();
            if (Array.isArray(mongoDb?.users) && mongoDb.users.length >= (db.users || []).length) {
                if (mongoDb.users.length > (db.users || []).length) {
                    await persistAuthDbToMongoImmediate(mongoDb);
                    await backupAuthSnapshot(mongoDb, "admin-users-recovery");
                    const runtimeDb = readDb();
                    runtimeDb.users = mongoDb.users.map(cloneAuthValue);
                    ensureCollections(runtimeDb);
                    lastAuthDbRefreshAt = 0;
                }
                return res.json({ users: mongoDb.users.map(publicUser) });
            }
        } catch (error) {
            console.error("[admin-users] Mongo user list read failed:", error.message);
        }
    }
    res.json({ users: db.users.map(publicUser) });
});

app.post("/api/admin/users", requireAuth, requireAdmin, async (req, res) => {
    const db = await readAuthDb("admin-create-user");
    const email = String(req.body.email || "").trim().toLowerCase();
    const role = normalizeRole(req.body.role);
    const adminId = String(req.body.adminId || "").trim().toUpperCase();

    if (!email.includes("@")) {
        return res.status(400).json({ message: "Valid email required" });
    }

    if (role === "Admin" && !DEFAULT_ADMIN_EMAILS.has(email) && !DEFAULT_ADMIN_IDS.has(adminId.toLowerCase())) {
        return res.status(403).json({ message: "Only ADMIN001, ADMIN002, and ADMIN003 can be admin accounts" });
    }

    if (db.users.some((user) => user.email === email)) {
        return res.status(400).json({ message: "Email already exists" });
    }

    const userId = nextUniqueAccountId(db.users);
    const studentAccountId = role === "Student" ? nextStudentAccountId(db) : "";
    const requestedRollNumber = String(req.body.rollNumber || "").trim().toUpperCase();
    const adminPhone = cleanMobile(req.body.phone || "");
    if (adminPhone && !isValidMobile(adminPhone)) {
        return res.status(400).json({ message: "Enter a valid 10-digit mobile number" });
    }
    const user = {
        id: userId,
        name: String(req.body.name || email.split("@")[0]).trim(),
        email,
        passwordHash: passwordSetupHash(),
        mustSetPassword: true,
        ownPasswordCreated: false,
        passwordCreated: false,
        isPasswordSet: false,
        hasPassword: false,
        firstLogin: true,
        role,
        adminId,
        teacherId: String(req.body.teacherId || "").trim().toUpperCase(),
        rollNumber: role === "Student" ? (isGeneratedStudentId(requestedRollNumber) ? studentAccountId : requestedRollNumber) : requestedRollNumber,
        studentId: role === "Student" ? (isGeneratedStudentId(requestedRollNumber) ? studentAccountId : requestedRollNumber) : "",
        engilearnId: role === "Student" ? (isGeneratedStudentId(requestedRollNumber) ? studentAccountId : requestedRollNumber) : "",
        branch: String(req.body.branch || "Computer Science & Engineering").trim(),
        semester: String(req.body.semester || "3").trim(),
        course: String(req.body.course || "").trim(),
        phone: adminPhone,
        admissionYear: String(req.body.admissionYear || "").trim(),
        about: String(req.body.about || "").trim(),
        photoUrl: String(req.body.photoUrl || req.body.profilePhoto || "").trim(),
        profilePhoto: String(req.body.photoUrl || req.body.profilePhoto || "").trim(),
        status: req.body.status === "Blocked" ? "Blocked" : "Active",
        isVerified: true,
        isApproved: true,
        approvalStatus: "Approved",
        activity: String(req.body.activity || "Created by admin; user must create own password with OTP"),
        joined: new Date().toISOString()
    };

    db.users.push(user);
    normalizeUser(user);
    await backupAuthUser(user, "admin-create");
    await writeDbAndWait(db);
    await ensureDurableAuthUser(user, "admin-create");
    res.status(201).json({ user: publicUser(user) });
});

app.get("/api/admin/requests", requireAuth, requireAdmin, async (req, res) => {
    res.json({ requests: [] });
});

app.patch("/api/admin/users/:id/approve", requireAuth, requireAdmin, async (req, res) => {
    const db = await readAuthDb("admin-approve-user");
    const user = db.users.find((item) => item.id === Number(req.params.id));
    if (!user) return res.status(404).json({ message: "User not found" });
    user.isApproved = true;
    user.approvalStatus = "Approved";
    user.status = "Active";
    user.activity = "Approved by admin";
    user.approvedAt = new Date().toISOString();
    logAdmin(db, req.currentUser, "Approved account request", user.email);
    await backupAuthUser(user, "admin-approve");
    await writeDbAndWait(db);
    await ensureDurableAuthUser(user, "admin-approve");
    res.json({ message: "Account approved", user: publicUser(user) });
});

app.delete("/api/admin/users/:id/reject", requireAuth, requireAdmin, async (req, res) => {
    const db = await readAuthDb("admin-reject-user");
    const user = db.users.find((item) => item.id === Number(req.params.id));
    if (!user) return res.status(404).json({ message: "User not found" });
    user.status = "Blocked";
    user.accountArchived = true;
    user.archivedAt = new Date().toISOString();
    user.archivedBy = req.currentUser?.email || "admin";
    user.activity = "Account request rejected and archived by admin";
    db.sessions = (db.sessions || []).filter((session) => session.userId !== user.id);
    logAdmin(db, req.currentUser, "Rejected and archived account request", user.email);
    await backupAuthUser(user, "admin-reject");
    await writeDbAndWait(db);
    await ensureDurableAuthUser(user, "admin-reject");
    res.json({ message: "Account request archived; user and payment data retained in MongoDB" });
});

app.put("/api/admin/users/:id", requireAuth, requireAdmin, async (req, res) => {
    const db = await readAuthDb("admin-update-user");
    const user = db.users.find((item) => item.id === Number(req.params.id));

    if (!user) {
        return res.status(404).json({ message: "User not found" });
    }

    user.name = String(req.body.name || user.name).trim();
    user.email = String(req.body.email || user.email).trim().toLowerCase();
    const requestedRole = normalizeRole(req.body.role || user.role);
    const requestedAdminId = String(req.body.adminId || user.adminId || "").trim().toUpperCase();
    if (requestedRole === "Admin" && !DEFAULT_ADMIN_EMAILS.has(user.email) && !DEFAULT_ADMIN_IDS.has(requestedAdminId.toLowerCase())) {
        return res.status(403).json({ message: "Only ADMIN001, ADMIN002, and ADMIN003 can be admin accounts" });
    }
    const lockedStudentId = immutableStudentIdentity(user);
    user.role = requestedRole;
    user.adminId = requestedAdminId;
    user.teacherId = String(req.body.teacherId || user.teacherId || "").trim().toUpperCase();
    user.rollNumber = String(req.body.rollNumber || user.rollNumber || "").trim().toUpperCase();
    restoreImmutableStudentIdentity(user, lockedStudentId);
    user.branch = String(req.body.branch || user.branch || "").trim();
    user.semester = String(req.body.semester || user.semester || "").trim();
    user.course = String(req.body.course || user.course || "").trim();
    user.phone = String(req.body.phone || user.phone || "").trim();
    user.admissionYear = String(req.body.admissionYear || user.admissionYear || "").trim();
    user.about = String(req.body.about || user.about || "").trim();
    if (req.body.status === "Blocked") user.status = "Blocked";
    else if (req.body.status === "Active") {
        user.status = "Active";
        user.accountArchived = false;
        delete user.archivedAt;
        delete user.archivedBy;
    }
    user.activity = String(req.body.activity || user.activity || "");

    if (req.body.password) {
        requireOwnPassword(user, "Admin edited account; user must create own password with OTP");
    }

    normalizeUser(user);
    await backupAuthUser(user, "admin-update");
    await writeDbAndWait(db);
    await ensureDurableAuthUser(user, "admin-update");
    res.json({ user: publicUser(user) });
});

app.patch("/api/admin/users/:id/password", requireAuth, requireAdmin, async (req, res) => {
    const db = await readAuthDb("admin-user-password");
    const user = db.users.find((item) => item.id === Number(req.params.id));
    const password = String(req.body.password || req.body.newPassword || "");

    if (!user) {
        return res.status(404).json({ message: "User not found" });
    }

    if (password.length < 6) {
        return res.status(400).json({ message: "Password must be at least 6 characters" });
    }

    requireOwnPassword(user, "Admin requested password setup; user must create own password with OTP");
    user.loginAttempts = 0;
    delete user.lockUntil;
    logAdmin(db, req.currentUser, "Requested user password setup", user.email);
    await backupAuthUser(user, "admin-password-setup");
    await writeDbAndWait(db);
    await ensureDurableAuthUser(user, "admin-password-setup");
    res.json({ message: "User must create a new password with OTP", user: publicUser(user) });
});

app.patch("/api/admin/users/:id/status", requireAuth, requireAdmin, async (req, res) => {
    const db = await readAuthDb("admin-user-status");
    const user = db.users.find((item) => item.id === Number(req.params.id));

    if (!user) {
        return res.status(404).json({ message: "User not found" });
    }

    if (user.accountArchived === true) {
        return res.status(400).json({ message: "Archived accounts can only be restored from account details" });
    }
    if (user.role === "Admin") {
        if (!isMainAdmin(req.currentUser)) {
            return res.status(403).json({ message: "Only Main Admin can block or unblock admin accounts" });
        }
        if (String(user.adminId || "").toUpperCase() === "ADMIN001") {
            return res.status(403).json({ message: "Main Admin cannot be blocked" });
        }
    }

    user.status = user.status === "Blocked" ? "Active" : "Blocked";
    user.activity = user.status === "Blocked" ? "User blocked" : "User unblocked";
    logAdmin(db, req.currentUser, user.status === "Blocked" ? "Blocked account" : "Unblocked account", `${user.name} (${user.role})`);
    await backupAuthUser(user, "admin-status");
    await writeDbAndWait(db);
    await ensureDurableAuthUser(user, "admin-status");
    res.json({ user: publicUser(user) });
});

app.patch("/api/admin/users/:id/access", requireAuth, requireAdmin, async (req, res) => {
    const db = await readAuthDb("admin-user-access");
    const user = db.users.find((item) => item.id === Number(req.params.id));
    if (!user) return res.status(404).json({ message: "User not found" });
    if (user.role === "Admin" && !isMainAdmin(req.currentUser)) {
        return res.status(403).json({ message: "Only Main Admin can change admin access grants" });
    }

    const allowed = ["toolHubAccess", "repeatedQuestionsAccess", "subscriberVideoAccess"];
    const changed = [];
    allowed.forEach((field) => {
        if (!Object.prototype.hasOwnProperty.call(req.body || {}, field)) return;
        const enabled = boolValue(req.body[field], false);
        const updatedAt = new Date().toISOString();
        user[field] = enabled;
        user[`${field}UpdatedAt`] = updatedAt;
        user[`${field}GrantedAt`] = enabled ? updatedAt : "";
        changed.push(`${field}: ${enabled ? "enabled" : "disabled"}`);
    });
    if (!changed.length) return res.status(400).json({ message: "No access field selected" });

    user.activity = "Access grants updated";
    logAdmin(db, req.currentUser, "Updated account access grants", `${user.name} - ${changed.join(", ")}`);
    await backupAuthUser(user, "admin-access");
    await writeDbAndWait(db);
    await ensureDurableAuthUser(user, "admin-access");
    res.json({ message: "Access grants updated", user: publicUser(user) });
});

app.delete("/api/admin/users/:id", requireAuth, requireAdmin, async (req, res) => {
    const db = await readAuthDb("admin-delete-user");
    const user = db.users.find((item) => item.id === Number(req.params.id));
    if (!user) return res.status(404).json({ message: "User not found" });
    if (user.role === "Admin") return res.status(403).json({ message: "Admin accounts cannot be deleted from this action" });

    user.status = "Blocked";
    user.accountArchived = true;
    user.archivedAt = new Date().toISOString();
    user.archivedBy = req.currentUser?.email || "admin";
    user.activity = "Account archived by admin";
    db.sessions = (db.sessions || []).filter((session) => session.userId !== user.id);
    logAdmin(db, req.currentUser, "Archived user account", `${user.name} (${user.role})`);
    await backupAuthUser(user, "admin-archive");
    await writeDbAndWait(db);
    await ensureDurableAuthUser(user, "admin-archive");
    res.json({ message: "User archived; account and payment data retained in MongoDB" });
});

app.get("/api/content", async (req, res) => {
    try {
        res.type("application/json").send(await publicContentPayloadFresh());
    } catch (error) {
        console.error("Public content payload failed:", error.message);
        res.type("application/json").send(publicContentPayload());
    }
});

function safeResolveDownloadPath(rootDir, relativePath) {
    const root = path.resolve(rootDir);
    const decoded = (() => {
        try {
            return decodeURIComponent(String(relativePath || ""));
        } catch (error) {
            return String(relativePath || "");
        }
    })();
    const cleaned = decoded.replace(/^[/\\]+/, "").replace(/[\\/]+/g, path.sep);
    const resolved = path.resolve(root, cleaned);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return "";
    return resolved;
}

function pyqDownloadFileName(item, filePath) {
    const raw = String(item?.fileName || item?.filename || path.basename(filePath) || "rgpv-pyq.pdf");
    const safe = raw.replace(/[<>:"/\\|?*\x00-\x1F]+/g, "-").replace(/\s+/g, " ").trim();
    return /\.pdf$/i.test(safe) ? safe : `${safe || "rgpv-pyq"}.pdf`;
}

function resolvePyqDownloadPath(item) {
    const candidates = [
        item?.datasetRelativePath,
        item?.fileUrl,
        item?.filePath,
        item?.url
    ].map((value) => String(value || "").trim()).filter(Boolean);

    for (const candidate of candidates) {
        const withoutOrigin = candidate.replace(/^https?:\/\/[^/]+/i, "");
        if (withoutOrigin.startsWith("/pyq-files/") || withoutOrigin.startsWith("pyq-files/")) {
            const relativePath = withoutOrigin.replace(/^\/?pyq-files[\\/]/i, "");
            const filePath = safeResolveDownloadPath(PYQ_LIBRARY_DIR, relativePath);
            if (filePath && fs.existsSync(filePath)) return filePath;
        }
        if (withoutOrigin.startsWith("/uploads/") || withoutOrigin.startsWith("uploads/")) {
            const relativePath = withoutOrigin.replace(/^\/?uploads[\\/]/i, "");
            const filePath = safeResolveDownloadPath(UPLOAD_DIR, relativePath);
            if (filePath && fs.existsSync(filePath)) return filePath;
        }
        if (!withoutOrigin.startsWith("/") && !/^[a-z]+:/i.test(withoutOrigin)) {
            const filePath = safeResolveDownloadPath(PYQ_LIBRARY_DIR, withoutOrigin);
            if (filePath && fs.existsSync(filePath)) return filePath;
        }
    }

    return "";
}

function resolvePyqRemoteUrl(item) {
    const candidates = [
        item?.downloadUrl,
        item?.sourceUrl,
        item?.remoteUrl,
        item?.fileUrl,
        item?.filePath,
        item?.url
    ].map((value) => String(value || "").trim()).filter(Boolean);

    for (const candidate of candidates) {
        if (!/^https?:\/\//i.test(candidate)) continue;
        try {
            const parsed = new URL(candidate);
            if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.href;
        } catch (error) {
            // Ignore malformed external source URLs.
        }
    }
    return "";
}

function findPyqContentByIdOrPath(db, requestedIdOrPath) {
    const requested = String(requestedIdOrPath || "").replace(/^upload-/i, "").trim();
    const normalizedPath = requested.replace(/^https?:\/\/[^/]+/i, "").replace(/^\/?pyq-files[\\/]/i, "").replace(/\\/g, "/");
    return (db.content || []).find((content) => {
        if (!String(content.type || "").toLowerCase().includes("pyq")) return false;
        if (String(content.id) === requested) return true;
        return [content.datasetRelativePath, content.fileUrl, content.filePath, content.url]
            .map((value) => String(value || "").trim())
            .some((value) => value.replace(/^https?:\/\/[^/]+/i, "").replace(/^\/?pyq-files[\\/]/i, "").replace(/\\/g, "/") === normalizedPath);
    });
}

let staticPyqIndexCache = null;
function findStaticPyqContentByIdOrPath(requestedIdOrPath) {
    if (!staticPyqIndexCache) {
        const indexPath = path.join(FRONTEND_DIR, "assets", "data", "pyq-index.json");
        try {
            const parsed = JSON.parse(fs.readFileSync(indexPath, "utf8"));
            staticPyqIndexCache = Array.isArray(parsed) ? parsed : [];
        } catch (error) {
            staticPyqIndexCache = [];
        }
    }
    return findPyqContentByIdOrPath({ content: staticPyqIndexCache }, requestedIdOrPath);
}

async function findPublicPayloadPyqContentByIdOrPath(requestedIdOrPath) {
    const payload = await publicContentPayloadFresh();
    try {
        return findPyqContentByIdOrPath(JSON.parse(payload), requestedIdOrPath);
    } catch (error) {
        console.error("Public PYQ payload lookup failed:", error.message);
        return null;
    }
}
async function findMongoPyqContentByIdOrPath(requestedIdOrPath) {
    if (!isMongoReady()) return null;
    const requested = String(requestedIdOrPath || "").replace(/^upload-/i, "").trim();
    const normalizedPath = requested.replace(/^https?:\/\/[^/]+/i, "").replace(/^\/?pyq-files[\\/]/i, "").replace(/\\/g, "/");
    const pathVariants = Array.from(new Set([
        normalizedPath,
        `/pyq-files/${normalizedPath}`,
        `pyq-files/${normalizedPath}`
    ].filter(Boolean)));
    const or = [
        { appId: requested },
        { id: requested },
        ...pathVariants.flatMap((value) => ([
            { datasetRelativePath: value },
            { fileUrl: value },
            { filePath: value },
            { url: value }
        ]))
    ];
    const numericId = Number(requested);
    if (Number.isFinite(numericId)) {
        or.push({ appId: numericId }, { id: numericId });
    }
    return mongoose.connection.db.collection("content").findOne({
        $and: [
            { $or: or },
            { type: /pyq/i }
        ]
    });
}

async function sendPyqPdf(req, res, item) {
    const filePath = resolvePyqDownloadPath(item);
    const fileName = pyqDownloadFileName(item, filePath || item?.fileName || item?.url || "rgpv-pyq.pdf");
    const shouldDownload = req.query.download === "1" || req.query.download === "true";
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `${shouldDownload ? "attachment" : "inline"}; filename="${fileName.replace(/["\r\n]/g, "")}"`);

    if (filePath) {
        return res.sendFile(filePath, (error) => {
            if (error && !res.headersSent) {
                res.status(500).json({ message: "Unable to open PYQ PDF" });
            }
        });
    }

    const remoteUrl = resolvePyqRemoteUrl(item);
    if (!remoteUrl) {
        return res.status(404).json({ message: "PYQ PDF file not found" });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
        const upstream = await fetch(remoteUrl, {
            signal: controller.signal,
            headers: {
                "User-Agent": "Mozilla/5.0 EngiLearn PYQ Viewer",
                "Accept": "application/pdf,*/*;q=0.8"
            }
        });
        clearTimeout(timeout);
        if (!upstream.ok) {
            return res.status(upstream.status === 403 ? 502 : upstream.status).json({ message: "PYQ PDF source is unavailable" });
        }
        const buffer = Buffer.from(await upstream.arrayBuffer());
        res.setHeader("Content-Length", String(buffer.length));
        return res.send(buffer);
    } catch (error) {
        clearTimeout(timeout);
        return res.status(502).json({ message: "Unable to open PYQ PDF source" });
    }
}

app.get("/api/pyq/:id/download", async (req, res) => {
    let db = readDb();
    let item = findPyqContentByIdOrPath(db, req.params.id);
    if (!item && isMongoReady()) {
        item = await findMongoPyqContentByIdOrPath(req.params.id);
    }
    if (!item && isMongoReady()) {
        item = await findPublicPayloadPyqContentByIdOrPath(req.params.id);
    }
    if (!item && isMongoReady()) {
        const mongoDb = await readMongoSnapshotDb();
        if (mongoDb) {
            db = mongoDb;
            item = findPyqContentByIdOrPath(db, req.params.id);
        }
    }
    if (!item) item = findStaticPyqContentByIdOrPath(req.params.id);
    if (!item) {
        return res.status(404).json({ message: "PYQ record not found" });
    }
    return sendPyqPdf(req, res, item);
});

app.get("/pyq-files/*", async (req, res) => {
    const relativePath = String(req.params[0] || "");
    let db = readDb();
    let item = findPyqContentByIdOrPath(db, relativePath);
    if (!item && isMongoReady()) {
        item = await findMongoPyqContentByIdOrPath(relativePath);
    }
    if (!item && isMongoReady()) {
        item = await findPublicPayloadPyqContentByIdOrPath(relativePath);
    }
    if (!item && isMongoReady()) {
        const mongoDb = await readMongoSnapshotDb();
        if (mongoDb) {
            db = mongoDb;
            item = findPyqContentByIdOrPath(db, relativePath);
        }
    }
    if (item) return sendPyqPdf(req, res, item);
    const filePath = safeResolveDownloadPath(PYQ_LIBRARY_DIR, relativePath);
    if (filePath && fs.existsSync(filePath)) {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `inline; filename="${pyqDownloadFileName({ fileName: path.basename(filePath) }, filePath).replace(/["\r\n]/g, "")}"`);
        return res.sendFile(filePath);
    }
    return res.status(404).json({ message: "PYQ PDF file not found" });
});

app.get("/api/lectures", (req, res) => {
    const db = readDb();
    res.json({
        lectures: db.lectures.filter((lecture) => lecture.isActive !== false).map((lecture) => ({
            ...lecture,
            isSubscriber: lecture.isSubscriber === true,
            isActive: lecture.isActive !== false,
            resourceMeta: lecture.resourceMeta || null,
            videoMeta: lecture.videoMeta || null
        })),
        subjects: db.subjects,
        courses: db.courses
    });
});

app.get("/api/ai-tools", (req, res) => {
    const db = readDb();
    const isAdmin = tokenFromRequest(req) && (() => {
        try {
            const decoded = jwt.verify(tokenFromRequest(req), JWT_SECRET);
            const user = db.users.find((item) => item.id === decoded.id);
            return user?.role === "Admin";
        } catch (error) {
            return false;
        }
    })();
    const tools = sortAiTools((db.aiTools || [])
        .map(normalizeAiTool)
        .filter((tool) => isAdmin || (
            tool.isActive
            && tool.isVisible
            && db.settings?.aiToolCategories?.[tool.category] !== false
        )));

    res.json({ tools });
});

app.get("/api/public/settings", async (req, res) => {
    const db = await readPersistentDb("public-settings");
    res.json({
        settings: {
            announcement: db.settings?.announcement || "",
            sections: db.settings?.sections || { videos: true, pyq: true, tools: true, prompts: true },
            visibility: db.settings?.visibility || { videos: true, pyq: true, tools: true, prompts: true },
            aiToolCategories: db.settings?.aiToolCategories || {},
            subscription: db.settings?.subscription || { videos: true },
            accountApproval: db.settings?.accountApproval || { enabled: false, teacherEnabled: false },
            toolHub: db.settings?.toolHub || { visible: true, accessMode: "paid", price: 100, qrImage: "", upiId: "", payeeName: "EngiLearn", instructions: "Payment is required before Tool Hub access is unlocked." },
            repeatedQuestions: db.settings?.repeatedQuestions || { visible: true, accessMode: "paid", price: 100 },
            advertising: db.settings?.advertising || { enabled: false, visible: true, placement: "home", title: "", message: "", linkUrl: "", imageUrl: "" },
            themeEngine: db.settings?.themeEngine || {
                activeTheme: "nothing-os",
                defaultTheme: "nothing-os",
                allowUserPreference: true,
                allowPreview: true,
                customThemes: []
            }
        }
    });
});

app.get("/api/admin/content", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    res.json({ content: db.content });
});

app.get("/api/admin/pyq/status", requireAuth, requireAdmin, requirePyqAdmin, (req, res) => {
    const db = readDb();
    const imported = (db.content || []).filter((item) => String(item.type || "").toLowerCase().includes("pyq"));
    res.json({
        dataset: datasetStatus(PYQ_LIBRARY_DIR),
        imported: {
            papers: imported.length,
            branches: new Set(imported.flatMap((item) => item.branchIds || [item.branchId]).filter(Boolean)).size,
            subjects: new Set(imported.map((item) => item.subject).filter(Boolean)).size,
            subjectCodes: new Set(imported.map((item) => item.subjectCode).filter(Boolean)).size,
            semesters: [...new Set(imported.map((item) => String(item.semester || "")).filter(Boolean))].sort((a, b) => Number(a) - Number(b)),
            years: [...new Set(imported.map((item) => String(item.year || "")).filter(Boolean))].sort((a, b) => Number(b) - Number(a))
        }
    });
});

app.post("/api/admin/pyq/import", requireAuth, requireAdmin, requirePyqAdmin, (req, res) => {
    const db = readDb();
    const nonPyqContent = (db.content || []).filter((item) => !String(item.type || "").toLowerCase().includes("pyq"));
    const removed = (db.content || []).length - nonPyqContent.length;
    const result = importPyqDataset(PYQ_LIBRARY_DIR, nextId(nonPyqContent), req.currentUser.name || "Content Admin");
    db.content = [...nonPyqContent, ...result.records];
    logAdmin(db, req.currentUser, "RGPV PYQ dataset imported", `Removed ${removed} old PYQ records and imported ${result.records.length} structured papers`);
    writeDb(db);
    res.json({
        message: `Imported ${result.records.length} PYQ papers and removed ${removed} old PYQ records.`,
        removed,
        ...result.summary
    });
});

app.post("/api/admin/pyq", requireAuth, requireAdmin, requirePyqAdmin, upload.single("file"), async (req, res) => {
    const db = readDb();
    const file = filePayload(req.file);
    const branchId = String(req.body.branchId || "cse").trim().toLowerCase();
    const item = {
        id: nextId(db.content || []),
        title: String(req.body.title || `${req.body.subject || "RGPV"} ${req.body.session || ""} ${req.body.year || ""}`).trim(),
        type: "PYQ",
        branch: String(req.body.branch || "Computer Science & Engineering").trim(),
        branchId,
        branchIds: [branchId],
        branchNames: [String(req.body.branch || "Computer Science & Engineering").trim()],
        semester: String(req.body.semester || "").replace(/[^\d]/g, ""),
        subject: String(req.body.subject || "").trim(),
        subjectCode: String(req.body.subjectCode || "").trim(),
        year: String(req.body.year || "").trim(),
        session: String(req.body.session || "").trim(),
        topic: String(req.body.topic || "Uploaded by Content Admin").trim(),
        tags: ["rgpv", "pyq", String(req.body.subjectCode || "").trim(), String(req.body.year || "").trim()].filter(Boolean),
        ...file,
        fileUrl: file.filePath || String(req.body.fileUrl || "").trim(),
        source: "Admin PYQ upload",
        isActive: true,
        createdBy: req.currentUser.name,
        createdAt: new Date().toISOString()
    };
    if (!item.subject || !item.subjectCode || !item.semester || !item.year || !item.fileUrl) {
        return res.status(400).json({ message: "Subject, subject code, semester, year, and PDF file are required" });
    }
    const duplicate = findPyqDuplicate(db, item);
    if (duplicate) {
        return res.status(409).json({ message: "This branch, semester, subject code, year, and session PYQ already exists" });
    }
    db.content.push(item);
    logAdmin(db, req.currentUser, "PYQ uploaded", `${item.subjectCode} ${item.subject} Semester ${item.semester} ${item.year}`);
    await writeDbAndWait(db);
    res.status(201).json({ item });
});

app.put("/api/admin/pyq/:id", requireAuth, requireAdmin, requirePyqAdmin, (req, res) => {
    const db = readDb();
    const item = (db.content || []).find((content) => content.id === Number(req.params.id));
    if (!item || !String(item.type || "").toLowerCase().includes("pyq")) {
        return res.status(404).json({ message: "PYQ record not found" });
    }

    const branchId = String(req.body.branchId || item.branchId || "cse").trim().toLowerCase();
    const updated = {
        ...item,
        title: String(req.body.title || `${req.body.subject || item.subject || "RGPV"} ${req.body.session || item.session || ""} ${req.body.year || item.year || ""}`).trim(),
        branch: String(req.body.branch || item.branch || "Computer Science & Engineering").trim(),
        branchId,
        branchIds: [branchId],
        branchNames: [String(req.body.branch || item.branch || "Computer Science & Engineering").trim()],
        semester: String(req.body.semester || item.semester || "").replace(/[^\d]/g, ""),
        subject: String(req.body.subject || item.subject || "").trim(),
        subjectCode: String(req.body.subjectCode || item.subjectCode || "").trim(),
        year: String(req.body.year || item.year || "").trim(),
        session: String(req.body.session || item.session || "").trim(),
        topic: String(req.body.topic || item.topic || "Uploaded by Content Admin").trim(),
        tags: ["rgpv", "pyq", String(req.body.subjectCode || item.subjectCode || "").trim(), String(req.body.year || item.year || "").trim()].filter(Boolean),
        updatedBy: req.currentUser.name,
        updatedAt: new Date().toISOString()
    };
    if (!updated.subject || !updated.subjectCode || !updated.semester || !updated.year) {
        return res.status(400).json({ message: "Subject, subject code, semester, and year are required" });
    }
    const duplicate = findPyqDuplicate(db, updated, item.id);
    if (duplicate) {
        return res.status(409).json({ message: "This branch, semester, subject code, year, and session PYQ already exists" });
    }

    Object.assign(item, updated);
    logAdmin(db, req.currentUser, "PYQ updated", `${item.subjectCode} ${item.subject} Semester ${item.semester} ${item.year}`);
    writeDb(db);
    res.json({ item });
});

app.delete("/api/admin/pyq/:id", requireAuth, requireAdmin, requirePyqAdmin, (req, res) => {
    const db = readDb();
    const item = (db.content || []).find((content) => content.id === Number(req.params.id));
    if (!item || !String(item.type || "").toLowerCase().includes("pyq")) {
        return res.status(404).json({ message: "PYQ record not found" });
    }
    db.content = db.content.filter((content) => content.id !== item.id);
    logAdmin(db, req.currentUser, "PYQ deleted", `${item.subjectCode || ""} ${item.subject || item.title}`);
    writeDb(db);
    res.json({ message: "PYQ record deleted" });
});

function repeatedQuestionPayload(body = {}, current = {}) {
    const branchId = String(body.branchId || current.branchId || "cse").trim().toLowerCase();
    const branch = String(body.branch || current.branch || "Computer Science & Engineering").trim();
    const question = String(body.question || body.topic || current.question || current.topic || "").trim();
    const years = [...new Set((Array.isArray(body.years) ? body.years : String(body.years || current.years || "")
        .split(/[,\s]+/))
        .map((year) => Number(String(year).replace(/[^\d]/g, "")))
        .filter((year) => year >= 2000 && year <= 2100))]
        .sort((a, b) => b - a);
    const repeatCount = Math.max(1, Number(body.repeatCount || current.repeatCount || years.length || 1));
    const unit = String(body.unit || current.unit || "extra").trim().toLowerCase().replace(/\s+/g, "-");
    const unitLabel = String(body.unitLabel || current.unitLabel || (/^\d+$/.test(unit) ? `Unit ${unit}` : "Extra Questions")).trim();
    return {
        title: String(body.title || current.title || `${body.subject || current.subject || "Subject"} repeated question`).trim(),
        type: "Repeated Question",
        branch,
        branchId,
        branchIds: [branchId],
        branchNames: [branch],
        semester: String(body.semester || current.semester || "").replace(/[^\d]/g, ""),
        subject: String(body.subject || current.subject || "").trim(),
        subjectCode: String(body.subjectCode || current.subjectCode || "").trim(),
        year: String(years[0] || body.year || current.year || "All"),
        years,
        unit,
        unitLabel,
        repeatCount,
        question,
        topic: question,
        description: String(body.description || current.description || "").trim(),
        source: String(body.source || current.source || "Admin managed"),
        isActive: body.isActive === false || String(body.isActive).toLowerCase() === "false" ? false : true
    };
}

function repeatedQuestionDuplicate(db, candidate, ignoredId = null) {
    const normalizedQuestion = String(candidate.question || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    return (db.content || []).find((item) => (
        item.id !== ignoredId
        && String(item.type || "").toLowerCase() === "repeated question"
        && String(item.branchId || "").toLowerCase() === String(candidate.branchId || "").toLowerCase()
        && String(item.semester || "") === String(candidate.semester || "")
        && String(item.subjectCode || "").toLowerCase().replace(/[^a-z0-9]/g, "") === String(candidate.subjectCode || "").toLowerCase().replace(/[^a-z0-9]/g, "")
        && String(item.unit || "") === String(candidate.unit || "")
        && String(item.question || item.topic || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim() === normalizedQuestion
    ));
}

app.post("/api/admin/repeated-questions", requireAuth, requireAdmin, requirePyqAdmin, async (req, res) => {
    const db = readDb();
    const item = {
        id: nextId(db.content || []),
        ...repeatedQuestionPayload(req.body),
        createdBy: req.currentUser.name,
        createdAt: new Date().toISOString()
    };
    if (!item.branchId || !item.semester || !item.subject || !item.subjectCode || !item.question) {
        return res.status(400).json({ message: "Branch, semester, subject, subject code, and question are required" });
    }
    if (repeatedQuestionDuplicate(db, item)) {
        return res.status(409).json({ message: "This repeated question already exists" });
    }
    db.content.push(item);
    logAdmin(db, req.currentUser, "Repeated question added", `${item.subjectCode} ${item.unitLabel}: ${item.question.slice(0, 80)}`);
    await writeDbAndWait(db);
    res.status(201).json({ item });
});

app.put("/api/admin/repeated-questions/:id", requireAuth, requireAdmin, requirePyqAdmin, (req, res) => {
    const db = readDb();
    const item = (db.content || []).find((content) => content.id === Number(req.params.id));
    if (!item || String(item.type || "").toLowerCase() !== "repeated question") {
        return res.status(404).json({ message: "Repeated question not found" });
    }
    const updated = {
        ...item,
        ...repeatedQuestionPayload(req.body, item),
        updatedBy: req.currentUser.name,
        updatedAt: new Date().toISOString()
    };
    if (!updated.branchId || !updated.semester || !updated.subject || !updated.subjectCode || !updated.question) {
        return res.status(400).json({ message: "Branch, semester, subject, subject code, and question are required" });
    }
    if (repeatedQuestionDuplicate(db, updated, item.id)) {
        return res.status(409).json({ message: "This repeated question already exists" });
    }
    Object.assign(item, updated);
    logAdmin(db, req.currentUser, "Repeated question updated", `${item.subjectCode} ${item.unitLabel}: ${item.question.slice(0, 80)}`);
    writeDb(db);
    res.json({ item });
});

app.delete("/api/admin/repeated-questions/:id", requireAuth, requireAdmin, requirePyqAdmin, (req, res) => {
    const db = readDb();
    const item = (db.content || []).find((content) => content.id === Number(req.params.id));
    if (!item || String(item.type || "").toLowerCase() !== "repeated question") {
        return res.status(404).json({ message: "Repeated question not found" });
    }
    db.content = db.content.filter((content) => content.id !== item.id);
    logAdmin(db, req.currentUser, "Repeated question deleted", `${item.subjectCode || ""} ${item.question || item.topic || ""}`.slice(0, 140));
    writeDb(db);
    res.json({ message: "Repeated question deleted" });
});

app.post("/api/admin/content", requireAuth, requireAdmin, async (req, res) => {
    const db = readDb();
    if (String(req.body.type || "").toLowerCase().includes("pyq") && !isPyqManager(req.currentUser)) {
        return res.status(403).json({ message: "Admin access required for PYQ management" });
    }
    const branchIds = parsePyqBranchList(req.body.branchIds);
    const branchNames = parsePyqBranchList(req.body.branchNames);
    const branchId = String(req.body.branchId || branchIds[0] || req.body.branch || "").trim();
    const item = {
        id: nextId(db.content),
        title: String(req.body.title || "").trim(),
        type: String(req.body.type || "Notes"),
        branch: String(req.body.branch || ""),
        branchId,
        branchIds: branchIds.length ? branchIds : (branchId ? [branchId] : []),
        branchNames: branchNames.length ? branchNames : (req.body.branch ? [String(req.body.branch)] : []),
        semester: String(req.body.semester || ""),
        subject: String(req.body.subject || ""),
        subjectCode: String(req.body.subjectCode || ""),
        year: String(req.body.year || ""),
        session: String(req.body.session || ""),
        topic: String(req.body.topic || ""),
        tags: Array.isArray(req.body.tags) ? req.body.tags : String(req.body.tags || "").split(",").map((tag) => tag.trim()).filter(Boolean),
        fileName: String(req.body.fileName || ""),
        filePath: String(req.body.filePath || req.body.fileUrl || ""),
        fileUrl: String(req.body.fileUrl || req.body.filePath || ""),
        createdAt: new Date().toISOString()
    };

    if (!item.title || !item.branch || !item.subject) {
        return res.status(400).json({ message: "Title, branch, and subject are required" });
    }
    if (String(item.type || "").toLowerCase().includes("pyq")) {
        item.semester = String(item.semester || "").replace(/[^\d]/g, "");
        const duplicate = findPyqDuplicate(db, item);
        if (duplicate) {
            return res.status(409).json({ message: "This branch, semester, subject code, year, and session PYQ already exists" });
        }
    }

    db.content.push(item);
    await writeDbAndWait(db);
    res.status(201).json({ item });
});

app.put("/api/admin/content/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const item = db.content.find((content) => content.id === Number(req.params.id));

    if (!item) {
        return res.status(404).json({ message: "Content item not found" });
    }
    if ((String(item.type || "").toLowerCase().includes("pyq") || String(req.body.type || "").toLowerCase().includes("pyq"))
        && !isPyqManager(req.currentUser)) {
        return res.status(403).json({ message: "Admin access required for PYQ management" });
    }

    const branchIds = Object.prototype.hasOwnProperty.call(req.body, "branchIds")
        ? parsePyqBranchList(req.body.branchIds)
        : parsePyqBranchList(item.branchIds);
    const branchNames = Object.prototype.hasOwnProperty.call(req.body, "branchNames")
        ? parsePyqBranchList(req.body.branchNames)
        : parsePyqBranchList(item.branchNames);
    const branchId = String(req.body.branchId || branchIds[0] || item.branchId || req.body.branch || item.branch || "").trim();

    Object.assign(item, {
        title: String(req.body.title || item.title).trim(),
        type: String(req.body.type || item.type),
        branch: String(req.body.branch || item.branch),
        branchId,
        branchIds: branchIds.length ? branchIds : (branchId ? [branchId] : []),
        branchNames: branchNames.length ? branchNames : (req.body.branch || item.branch ? [String(req.body.branch || item.branch)] : []),
        semester: String(req.body.semester || item.semester),
        subject: String(req.body.subject || item.subject),
        subjectCode: String(req.body.subjectCode || item.subjectCode || ""),
        year: String(req.body.year || item.year || ""),
        session: String(req.body.session || item.session || ""),
        topic: String(req.body.topic || item.topic),
        tags: Array.isArray(req.body.tags) ? req.body.tags : item.tags,
        fileName: String(req.body.fileName || item.fileName || ""),
        filePath: String(req.body.filePath || req.body.fileUrl || item.filePath || ""),
        fileUrl: String(req.body.fileUrl || req.body.filePath || item.fileUrl || "")
    });
    if (String(item.type || "").toLowerCase().includes("pyq")) {
        item.semester = String(item.semester || "").replace(/[^\d]/g, "");
        const duplicate = findPyqDuplicate(db, item, item.id);
        if (duplicate) {
            return res.status(409).json({ message: "This branch, semester, subject code, year, and session PYQ already exists" });
        }
    }

    writeDb(db);
    res.json({ item });
});

app.delete("/api/admin/content/:id", requireAuth, requireAdmin, (req, res) => {
    const db = readDb();
    const item = db.content.find((content) => content.id === Number(req.params.id));
    if (item && String(item.type || "").toLowerCase().includes("pyq") && !isPyqManager(req.currentUser)) {
        return res.status(403).json({ message: "Admin access required for PYQ management" });
    }
    db.content = db.content.filter((item) => item.id !== Number(req.params.id));
    writeDb(db);
    res.json({ message: "Content deleted" });
});

app.get("/api/admin/records/:type", requireAuth, requireAdmin, (req, res) => {
    const collection = collectionMap[req.params.type];
    if (!collection) {
        return res.status(404).json({ message: "Unknown admin module" });
    }

    const db = readDb();
    res.json({ records: db[collection] || [] });
});

app.post("/api/admin/records/:type", requireAuth, requireAdmin, async (req, res) => {
    const collection = collectionMap[req.params.type];
    if (!collection) {
        return res.status(404).json({ message: "Unknown admin module" });
    }

    const db = readDb();
    const records = db[collection] || [];
    const record = {
        id: nextId(records),
        ...req.body,
        createdAt: new Date().toISOString()
    };

    db[collection] = [...records, record];
    await writeDbAndWait(db);
    res.status(201).json({ record });
});

app.put("/api/admin/records/:type/:id", requireAuth, requireAdmin, (req, res) => {
    const collection = collectionMap[req.params.type];
    if (!collection) {
        return res.status(404).json({ message: "Unknown admin module" });
    }

    const db = readDb();
    const records = db[collection] || [];
    const index = records.findIndex((record) => record.id === Number(req.params.id));

    if (index === -1) {
        return res.status(404).json({ message: "Record not found" });
    }

    records[index] = {
        ...records[index],
        ...req.body,
        id: records[index].id,
        updatedAt: new Date().toISOString()
    };
    db[collection] = records;
    writeDb(db);
    res.json({ record: records[index] });
});

app.delete("/api/admin/records/:type/:id", requireAuth, requireAdmin, (req, res) => {
    const collection = collectionMap[req.params.type];
    if (!collection) {
        return res.status(404).json({ message: "Unknown admin module" });
    }

    const db = readDb();
    db[collection] = (db[collection] || []).filter((record) => record.id !== Number(req.params.id));
    writeDb(db);
    res.json({ message: "Record deleted" });
});

app.put("/api/student/profile", requireAuth, requireStudent, (req, res) => {
    const db = readDb();
    const user = db.users.find((item) => item.id === req.currentUser.id);

    if (!user) {
        return res.status(404).json({ message: "Student not found" });
    }

    const email = String(req.body.email || user.email || "").trim().toLowerCase();
    if (!email.includes("@")) {
        return res.status(400).json({ message: "Valid email required" });
    }

    if (db.users.some((item) => item.id !== user.id && String(item.email).toLowerCase() === email)) {
        return res.status(400).json({ message: "Email already exists" });
    }

    const lockedStudentId = immutableStudentIdentity(user);
    user.name = String(req.body.name || user.name || "Student").trim();
    user.email = email;
    restoreImmutableStudentIdentity(user, lockedStudentId);
    user.phone = String(req.body.phone || "").trim();
    user.branch = String(req.body.branch || user.branch || "Computer Science & Engineering").trim();
    user.semester = String(req.body.semester || user.semester || "3").trim();
    user.course = String(req.body.course || user.course || "").trim();
    user.admissionYear = String(req.body.admissionYear || "").trim();
    user.about = String(req.body.about || "").trim();
    user.photoUrl = String(req.body.photoUrl || req.body.profilePhoto || "").trim();
    user.profilePhoto = user.photoUrl;
    user.linkedin = String(req.body.linkedin || "").trim();
    user.facebook = String(req.body.facebook || "").trim();
    user.instagram = String(req.body.instagram || "").trim();
    user.activity = "Profile updated";
    user.profileUpdatedAt = new Date().toISOString();

    writeDb(db);
    res.json({ message: "Profile saved", user: publicUser(user) });
});
app.get("/api/student/dashboard", requireAuth, requireStudent, (req, res) => {
    const db = readDb();
    const user = normalizeUser(req.currentUser);
    const lectures = db.lectures.filter((item) => studentScope(user, item));
    const assignments = db.assignments.filter((item) => studentScope(user, item));
    const liveClasses = db.liveClasses.filter((item) => studentScope(user, item));
    const notifications = db.notifications.filter((item) => {
        if (item.audience === "All Students") return true;
        if (item.audience === "Personal") {
            const sameUser = Number(item.targetUserId) === Number(user.id);
            const sameEmail = cleanEmail(item.targetEmail) && cleanEmail(item.targetEmail) === cleanEmail(user.email);
            return sameUser || sameEmail;
        }
        return studentScope(user, item);
    });
    const watchHistory = db.watchHistory.filter((item) => item.userId === user.id);
    const bookmarks = db.bookmarks.filter((item) => item.userId === user.id);
    const submissions = db.submissions.filter((item) => item.userId === user.id);
    const paymentSlips = (db.payments || []).filter((payment) => {
        const sameUser = Number(payment.userId) === Number(user.id);
        const sameEmail = cleanEmail(payment.studentEmail) && cleanEmail(payment.studentEmail) === cleanEmail(user.email);
        return (sameUser || sameEmail) && isVerifiedPayment(payment);
    }).sort((a, b) => new Date(b.verifiedAt || b.paidAt || b.createdAt || 0) - new Date(a.verifiedAt || a.paidAt || a.createdAt || 0));
    res.json({
        user: publicUser(user),
        announcement: db.settings?.announcement || "",
        lectures,
        assignments,
        liveClasses,
        notifications,
        watchHistory,
        bookmarks,
        submissions,
        paymentSlips,
        progress: {
            completed: watchHistory.filter((item) => Number(item.progress) >= 95).length,
            total: lectures.length,
            percent: lectures.length ? Math.round((watchHistory.filter((item) => Number(item.progress) >= 95).length / lectures.length) * 100) : 0
        }
    });
});

app.get("/api/student/lectures/:id", requireAuth, requireStudent, (req, res) => {
    const db = readDb();
    const lecture = db.lectures.find((item) => item.id === Number(req.params.id));
    if (!lecture || !studentScope(req.currentUser, lecture)) {
        return res.status(404).json({ message: "Lecture not found for your course" });
    }
    lecture.views = Number(lecture.views || 0) + 1;
    let history = db.watchHistory.find((item) => item.userId === req.currentUser.id && item.lectureId === lecture.id);
    if (!history) {
        history = {
            id: nextId(db.watchHistory),
            userId: req.currentUser.id,
            lectureId: lecture.id,
            progress: 0,
            lastPosition: 0,
            lastWatchedAt: new Date().toISOString()
        };
        db.watchHistory.push(history);
    } else {
        history.lastWatchedAt = new Date().toISOString();
    }
    writeDb(db);
    res.json({ lecture, history });
});

app.post("/api/student/lectures/:id/progress", requireAuth, requireStudent, (req, res) => {
    const db = readDb();
    const lectureId = Number(req.params.id);
    const lecture = db.lectures.find((item) => item.id === lectureId);
    if (!lecture || !studentScope(req.currentUser, lecture)) {
        return res.status(404).json({ message: "Lecture not found for your course" });
    }
    let history = db.watchHistory.find((item) => item.userId === req.currentUser.id && item.lectureId === lectureId);
    if (!history) {
        history = { id: nextId(db.watchHistory), userId: req.currentUser.id, lectureId };
        db.watchHistory.push(history);
    }
    history.progress = Math.max(Number(history.progress || 0), Number(req.body.progress || 0));
    history.lastPosition = Number(req.body.lastPosition || history.lastPosition || 0);
    history.lastWatchedAt = new Date().toISOString();
    writeDb(db);
    res.json({ history });
});

app.post("/api/student/lectures/:id/bookmark", requireAuth, requireStudent, (req, res) => {
    const db = readDb();
    const lectureId = Number(req.params.id);
    const existing = db.bookmarks.find((item) => item.userId === req.currentUser.id && item.lectureId === lectureId);
    if (existing) {
        db.bookmarks = db.bookmarks.filter((item) => item.id !== existing.id);
        writeDb(db);
        return res.json({ bookmarked: false });
    }
    const bookmark = { id: nextId(db.bookmarks), userId: req.currentUser.id, lectureId, createdAt: new Date().toISOString() };
    db.bookmarks.push(bookmark);
    writeDb(db);
    res.json({ bookmarked: true, bookmark });
});

app.post("/api/student/assignments/:id/submit", requireAuth, requireStudent, upload.single("file"), (req, res) => {
    const db = readDb();
    const assignment = db.assignments.find((item) => item.id === Number(req.params.id));
    if (!assignment || !studentScope(req.currentUser, assignment)) {
        return res.status(404).json({ message: "Assignment not found for your course" });
    }
    const previous = db.submissions.find((item) => item.userId === req.currentUser.id && item.assignmentId === assignment.id);
    const submission = previous || {
        id: nextId(db.submissions),
        userId: req.currentUser.id,
        studentName: req.currentUser.name,
        assignmentId: assignment.id
    };
    Object.assign(submission, {
        text: String(req.body.text || "").trim(),
        fileUrl: req.file ? `/uploads/${req.file.filename}` : (submission.fileUrl || ""),
        fileMeta: filePayload(req.file),
        submittedAt: new Date().toISOString(),
        status: "Submitted"
    });
    if (!previous) db.submissions.push(submission);
    writeDb(db);
    res.status(previous ? 200 : 201).json({ submission });
});

function teacherScope(teacher, item) {
    return (!item.branch || item.branch === teacher.branch)
        && (!item.semester || String(item.semester) === String(teacher.semester))
        && (!item.course || item.course === teacher.course);
}

app.get("/api/teacher/dashboard", requireAuth, requireTeacher, (req, res) => {
    const db = readDb();
    const teacher = normalizeUser(req.currentUser);
    const students = db.users.filter((user) => user.role === "Student" && teacherScope(teacher, user)).map(publicUser);
    const subjects = db.subjects.filter((item) => teacherScope(teacher, item));
    const lectures = db.lectures.filter((item) => teacherScope(teacher, item));
    const assignments = db.assignments.filter((item) => teacherScope(teacher, item));
    const submissions = db.submissions.filter((submission) => assignments.some((assignment) => assignment.id === submission.assignmentId));
    const attendance = (db.attendance || []).filter((item) => students.some((student) => student.id === item.studentId));
    const marks = (db.marks || []).filter((item) => students.some((student) => student.id === item.studentId));

    res.json({
        teacher: publicUser(teacher),
        students,
        subjects,
        lectures,
        assignments,
        submissions,
        attendance,
        marks,
        stats: {
            students: students.length,
            subjects: subjects.length,
            assignments: assignments.length,
            submissions: submissions.length
        }
    });
});

app.post("/api/teacher/assignments", requireAuth, requireTeacher, upload.single("file"), async (req, res) => {
    const db = readDb();
    const teacher = normalizeUser(req.currentUser);
    const assignment = {
        id: nextId(db.assignments),
        title: String(req.body.title || "").trim(),
        subject: String(req.body.subject || "").trim(),
        branch: String(req.body.branch || teacher.branch).trim(),
        semester: String(req.body.semester || teacher.semester).trim(),
        course: String(req.body.course || teacher.course).trim(),
        teacherName: teacher.name,
        deadline: String(req.body.deadline || "").trim(),
        description: String(req.body.description || "").trim(),
        fileUrl: req.file ? `/uploads/${req.file.filename}` : String(req.body.fileUrl || "").trim(),
        fileMeta: filePayload(req.file),
        createdAt: new Date().toISOString()
    };

    if (!assignment.title || !assignment.subject || !assignment.deadline) {
        return res.status(400).json({ message: "Assignment title, subject, and deadline are required" });
    }

    if (!teacherScope(teacher, assignment)) {
        return res.status(403).json({ message: "Teacher can only create assignments for assigned branch/course" });
    }

    db.assignments.push(assignment);
    await writeDbAndWait(db);
    res.status(201).json({ assignment });
});

app.post("/api/teacher/attendance", requireAuth, requireTeacher, async (req, res) => {
    const db = readDb();
    const teacher = normalizeUser(req.currentUser);
    const student = db.users.find((user) => user.id === Number(req.body.studentId) && user.role === "Student");

    if (!student || !teacherScope(teacher, student)) {
        return res.status(404).json({ message: "Assigned student not found" });
    }

    const attendance = {
        id: nextId(db.attendance || []),
        studentId: student.id,
        studentName: student.name,
        teacherId: teacher.id,
        subject: String(req.body.subject || "").trim(),
        date: String(req.body.date || new Date().toISOString().slice(0, 10)),
        status: String(req.body.status || "Present").trim(),
        createdAt: new Date().toISOString()
    };

    db.attendance = [attendance, ...(db.attendance || [])];
    await writeDbAndWait(db);
    res.status(201).json({ attendance });
});

app.post("/api/teacher/marks", requireAuth, requireTeacher, async (req, res) => {
    const db = readDb();
    const teacher = normalizeUser(req.currentUser);
    const student = db.users.find((user) => user.id === Number(req.body.studentId) && user.role === "Student");

    if (!student || !teacherScope(teacher, student)) {
        return res.status(404).json({ message: "Assigned student not found" });
    }

    const marks = {
        id: nextId(db.marks || []),
        studentId: student.id,
        studentName: student.name,
        teacherId: teacher.id,
        subject: String(req.body.subject || "").trim(),
        exam: String(req.body.exam || "Internal").trim(),
        score: Number(req.body.score || 0),
        maxScore: Number(req.body.maxScore || 100),
        createdAt: new Date().toISOString()
    };

    db.marks = [marks, ...(db.marks || [])];
    await writeDbAndWait(db);
    res.status(201).json({ marks });
});

app.use("/frontend", express.static(FRONTEND_DIR, STATIC_CACHE_OPTIONS));
app.get(["/frontend", "/frontend/"], (req, res) => {
    res.sendFile(path.join(FRONTEND_DIR, "index.html"));
});
app.use(express.static(FRONTEND_DIR, STATIC_CACHE_OPTIONS));
app.get("/", (req, res) => {
    res.sendFile(path.join(FRONTEND_DIR, "index.html"));
});

app.use((error, req, res, next) => {
    if (error?.message === "CORS origin not allowed") {
        return res.status(403).json({ message: "Origin not allowed" });
    }
    if (error?.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ message: "Uploaded file is too large" });
    }
    if (error?.type === "entity.too.large") {
        return res.status(413).json({ message: "Request data is too large" });
    }
    if (error instanceof SyntaxError && error.status === 400) {
        return res.status(400).json({ message: "Invalid request data" });
    }
    console.error(`[${req.requestId || "no-request-id"}] Request failed:`, error?.message || error);
    res.status(500).json({ message: "Internal server error", requestId: req.requestId || null });
});

app.use((req, res) => {
    res.status(404).json({ message: "Route not found" });
});

function listenBackend(onReady) {
    const server = app.listen(PORT, onReady);
    server.keepAliveTimeout = Number(process.env.KEEP_ALIVE_TIMEOUT_MS || 65000);
    server.headersTimeout = Number(process.env.HEADERS_TIMEOUT_MS || 66000);
    server.requestTimeout = Number(process.env.REQUEST_TIMEOUT_MS || 120000);
    server.maxRequestsPerSocket = Number(process.env.MAX_REQUESTS_PER_SOCKET || 1000);
    server.on("error", (error) => {
        if (error.code === "EADDRINUSE") {
            console.error(`Port ${PORT} is already in use. Close the old backend terminal or stop the existing Node process, then start again.`);
            process.exit(1);
        }
        console.error("Backend listen error:", error.message);
        process.exit(1);
    });
    return server;
}

async function startServer() {
    ensureDb();

    if (REQUIRE_MONGO) {
        const mongoConnected = await connectDB();
        if (!mongoConnected) {
            console.error("MongoDB is required, but connection failed. Server stopped to prevent local JSON storage.");
            process.exit(1);
        }
        httpServer = listenBackend(() => {
            console.log(`EngiLearn backend running on http://localhost:${PORT}`);
            hydrateDbFromMongo().catch((error) => {
                console.error("MongoDB hydrate failed after startup:", error.message);
            });
        });
        return;
    }

    httpServer = listenBackend(() => {
        console.log(`EngiLearn backend running on http://localhost:${PORT}`);
        connectDB()
            .then(async () => {
                await hydrateDbFromMongo();
            })
            .catch((error) => {
                console.error("Database startup failed:", error.message);
            });
    });
}

if (require.main === module) {
    startServer();
} else {
    ensureDb();
}

async function shutdown(signal) {
    console.log(`${signal} received. Closing EngiLearn backend...`);
    if (httpServer) {
        await new Promise((resolve) => httpServer.close(resolve));
    }
    await mongoose.connection.close().catch(() => {});
    process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

app.startServer = startServer;
module.exports = app;
