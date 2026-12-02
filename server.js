const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");
const nodemailer = require("nodemailer");

const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const BOOKINGS_FILE = path.join(DATA_DIR, "bookings.json");
const AUDIT_FILE = path.join(DATA_DIR, "audit.jsonl");
const PORT = process.env.PORT === "0" ? 0 : Number(process.env.PORT) || 3000;
const BCRYPT_ROUNDS = 12;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const GOOGLE_FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;
const sessions = new Map();
const googleFlows = new Map();
const loginAttempts = new Map();
const accountLoginAttempts = new Map();
const registrationAttempts = new Map();
const passwordResetAttempts = new Map();
const totpAttempts = new Map();
const googleTotpAttempts = new Map();
const passwordResetTokens = new Map();
const pendingTotpSetups = new Map();
const pendingTotpLogins = new Map();
const pendingRegistrations = new Set();
const ROLE_PERMISSIONS = {
  student: new Set([
    "account:totp:manage",
    "bookings:read:own",
    "bookings:create",
    "bookings:cancel:own",
    "certificate:read:own"
  ]),
  lab: new Set([
    "account:totp:manage",
    "bookings:read:all",
    "bookings:decide",
    "certificate:read:all",
    "certificate:issue"
  ]),
  chair: new Set(["account:totp:manage", "bookings:read:all", "reports:read"])
};
const EQUIPMENT = [
  { id: "oscilloscope", name: "Osiloskop Rigol DS1054Z", room: "Axborot texnologiyalari lab. 204", status: "available" },
  { id: "3d-printer", name: "3D-printer Ultimaker 3", room: "Sanoat texnologiyalari lab. 112", status: "available" },
  { id: "microscope", name: "Elektron mikroskop Lab-500", room: "Biologiya lab. 305", status: "active" }
];
let users = [];
let bookings = [];
let dummyPasswordHash;
let persistQueue = Promise.resolve();
let bookingsPersistQueue = Promise.resolve();
let auditPersistQueue = Promise.resolve();

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(value));
}

function recordAuditEvent({ action, outcome, actor, targetId, resource, method, reason, decision }) {
  const record = {
    timestamp: new Date().toISOString(),
    action,
    outcome
  };
  if (actor) {
    record.actorId = actor.id;
    record.actorRole = actor.role;
  }
  if (targetId) record.targetId = targetId;
  if (resource) record.resource = resource;
  if (method) record.method = method;
  if (reason) record.reason = reason;
  if (decision) record.decision = decision;

  const operation = auditPersistQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.appendFile(AUDIT_FILE, `${JSON.stringify(record)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
  });
  auditPersistQueue = operation.catch(error => {
    console.error("Audit log write failed:", error.message);
  });
  return operation;
}

function getCookie(request, name) {
  const cookies = request.headers.cookie || "";
  const item = cookies.split(";").map(value => value.trim()).find(value => value.startsWith(`${name}=`));
  return item ? item.slice(name.length + 1) : "";
}

function sessionCookie(token, maxAge = SESSION_TTL_MS / 1000) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  const expires = new Date(Date.now() + Math.max(0, maxAge) * 1000).toUTCString();
  return `lab_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}; Expires=${expires}${secure}`;
}

function googleFlowCookie(name, value, maxAge = GOOGLE_FLOW_TTL_MS / 1000) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${name}=${value}; HttpOnly; SameSite=Lax; Path=/api/auth/google/callback; Max-Age=${maxAge}${secure}`;
}

function totpChallengeCookie(value, maxAge = 5 * 60) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `lab_totp_challenge=${value}; HttpOnly; SameSite=Lax; Path=/api/auth/totp/google-confirm; Max-Age=${maxAge}${secure}`;
}

function getSessionUser(request, response) {
  const token = getCookie(request, "lab_session");
  const session = sessions.get(token);
  if (!session) {
    if (token) response.setHeader("Set-Cookie", sessionCookie("", 0));
    return null;
  }
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    response.setHeader("Set-Cookie", sessionCookie("", 0));
    return null;
  }
  return users.find(user => user.id === session.userId) || null;
}

function hasPermission(user, permission) {
  const permissions = ROLE_PERMISSIONS[user.role];
  return Boolean(permissions && permissions.has(permission));
}

async function authorize(request, response, requiredPermissions) {
  const user = getSessionUser(request, response);
  if (!user) {
    await recordAuditEvent({
      action: "authorization.denied",
      outcome: "denied",
      reason: "unauthenticated",
      resource: new URL(request.url, "http://localhost").pathname,
      method: request.method
    });
    sendJson(response, 401, { error: "Davom etish uchun tizimga kiring." });
    return null;
  }
  const permissions = Array.isArray(requiredPermissions) ? requiredPermissions : [requiredPermissions];
  if (!permissions.some(permission => hasPermission(user, permission))) {
    await recordAuditEvent({
      action: "authorization.denied",
      outcome: "denied",
      actor: user,
      reason: "forbidden",
      resource: new URL(request.url, "http://localhost").pathname,
      method: request.method
    });
    sendJson(response, 403, { error: "Bu amalni bajarish uchun ruxsatingiz yo‘q." });
    return null;
  }
  return user;
}

function canAccessBooking(user, booking) {
  return hasPermission(user, "bookings:read:all") ||
    (hasPermission(user, "bookings:read:own") && booking.studentId === user.id);
}

function isValidISODate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function serverTodayISO() {
  return new Date().toISOString().slice(0, 10);
}

function isCertificateValid(user, today = serverTodayISO()) {
  const certificate = user.certificate;
  return Boolean(certificate && certificate.completed === true &&
    isValidISODate(certificate.expiryDate) && certificate.expiryDate >= today);
}

function publicCertificate(certificate) {
  if (!certificate) return null;
  return {
    completed: certificate.completed === true,
    expiryDate: certificate.expiryDate,
    completedAt: certificate.completedAt || null
  };
}

function hasBookingConflict(equipmentId, date, startTime, endTime) {
  return bookings.some(booking =>
    booking.equipmentId === equipmentId &&
    booking.date === date &&
    booking.status !== "rejected" &&
    startTime < booking.endTime &&
    endTime > booking.startTime
  );
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    totpEnabled: Boolean(user.totpSecretEncrypted)
  };
}

function createSession(request, response, user) {
  const previousToken = getCookie(request, "lab_session");
  if (previousToken) sessions.delete(previousToken);

  const now = Date.now();
  for (const [token, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(token);
  }
  const token = crypto.randomBytes(32).toString("base64url");
  const expiresAt = now + SESSION_TTL_MS;
  sessions.set(token, { userId: user.id, expiresAt });
  response.setHeader("Set-Cookie", sessionCookie(token, Math.ceil((expiresAt - Date.now()) / 1000)));
}

function getGoogleOAuthConfig() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_REDIRECT_URI;
  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error("Google OAuth sozlamalari to‘liq emas.");
  }

  let redirect;
  try {
    redirect = new URL(redirectUri);
  } catch {
    throw new Error("Google OAuth qaytish manzili noto‘g‘ri.");
  }
  const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(redirect.hostname);
  if ((redirect.protocol !== "https:" && !(redirect.protocol === "http:" && localHost)) ||
      redirect.pathname !== "/api/auth/google/callback" || redirect.search || redirect.hash) {
    throw new Error("Google OAuth qaytish manzili HTTPS va callback yo‘liga mos bo‘lishi kerak.");
  }
  return { clientId, clientSecret, redirectUri };
}

function googleOAuthClient(config) {
  const { OAuth2Client } = require("google-auth-library");
  return new OAuth2Client(config.clientId, config.clientSecret, config.redirectUri);
}

function clearGoogleFlowCookie(response, cookieName) {
  response.setHeader("Set-Cookie", googleFlowCookie(cookieName, "", 0));
}

function redirectAuthError(response, message, cookieName) {
  if (cookieName) clearGoogleFlowCookie(response, cookieName);
  response.writeHead(303, {
    Location: `/?authError=${encodeURIComponent(message)}`,
    "Cache-Control": "no-store"
  });
  response.end();
}

async function authenticateGoogleIdentity(identity) {
  const userBySubject = users.find(user => user.googleSubject === identity.sub);
  if (userBySubject) return userBySubject;

  const email = normalizeEmail(identity.email);
  if (!validEmail(email)) throw new Error("Google hisobida yaroqli email manzili topilmadi.");
  if (pendingRegistrations.has(email)) throw new Error("Bu email uchun boshqa ro‘yxatdan o‘tish jarayoni davom etmoqda.");

  const existing = users.find(user => user.email === email);
  if (existing) {
    if (existing.role !== "student" || existing.googleSubject) {
      throw new Error("Bu Google hisobi mavjud hisobga avtomatik bog‘lanmaydi.");
    }
    existing.googleSubject = identity.sub;
    try {
      await persistUsers();
    } catch (error) {
      delete existing.googleSubject;
      throw error;
    }
    return existing;
  }

  pendingRegistrations.add(email);
  try {
    const user = {
      id: crypto.randomUUID(),
      name: (identity.name || email.split("@")[0]).trim().slice(0, 100),
      email,
      role: "student",
      googleSubject: identity.sub
    };
    users.push(user);
    try {
      await persistUsers();
    } catch (error) {
      users = users.filter(item => item.id !== user.id);
      throw error;
    }
    return user;
  } finally {
    pendingRegistrations.delete(email);
  }
}

async function startGoogleAuth(response) {
  let config;
  try {
    config = getGoogleOAuthConfig();
  } catch {
    await recordAuditEvent({
      action: "auth.google_login",
      outcome: "blocked",
      reason: "oauth_unconfigured",
      resource: "/api/auth/google/start",
      method: "GET"
    });
    redirectAuthError(response, "Google orqali kirish sozlanmagan. Server sozlamalarini tekshiring.");
    return;
  }
  const now = Date.now();
  for (const [state, flow] of googleFlows) {
    if (flow.expiresAt <= now) googleFlows.delete(state);
  }
  if (googleFlows.size >= 1000) {
    redirectAuthError(response, "Google orqali kirish vaqtincha band. Keyinroq urinib ko‘ring.");
    return;
  }

  const state = crypto.randomBytes(32).toString("base64url");
  const nonce = crypto.randomBytes(32).toString("base64url");
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const cookieName = `google_oauth_${state}`;
  const cookieValue = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  googleFlows.set(state, {
    nonce,
    codeVerifier,
    cookieName,
    cookieValue,
    expiresAt: now + GOOGLE_FLOW_TTL_MS
  });

  try {
    const authorizationUrl = googleOAuthClient(config).generateAuthUrl({
      response_type: "code",
      scope: ["openid", "email", "profile"],
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256"
    });
    response.writeHead(302, {
      Location: authorizationUrl,
      "Cache-Control": "no-store",
      "Set-Cookie": googleFlowCookie(cookieName, cookieValue)
    });
    response.end();
  } catch {
    googleFlows.delete(state);
    redirectAuthError(response, "Google orqali kirishni boshlash imkonsiz bo‘ldi.");
  }
}

async function finishGoogleAuth(request, response, url) {
  const state = url.searchParams.get("state") || "";
  const cookieName = /^[A-Za-z0-9_-]{43}$/.test(state) ? `google_oauth_${state}` : "";
  const flow = googleFlows.get(state);
  const cookieValue = cookieName ? getCookie(request, cookieName) : "";
  if (!flow || flow.expiresAt <= Date.now() || !cookieValue ||
      !/^[A-Za-z0-9_-]{43}$/.test(cookieValue) ||
      !crypto.timingSafeEqual(Buffer.from(cookieValue), Buffer.from(flow.cookieValue))) {
    if (flow && flow.expiresAt <= Date.now()) googleFlows.delete(state);
    await recordAuditEvent({
      action: "auth.google_login",
      outcome: "denied",
      reason: "invalid_oauth_state",
      resource: "/api/auth/google/callback",
      method: "GET"
    });
    redirectAuthError(response, "Google orqali kirish seansi yaroqsiz yoki muddati tugagan.", cookieName);
    return;
  }
  googleFlows.delete(state);

  const providerError = url.searchParams.get("error");
  if (providerError) {
    await recordAuditEvent({
      action: "auth.google_login",
      outcome: "denied",
      reason: "provider_cancelled",
      resource: "/api/auth/google/callback",
      method: "GET"
    });
    redirectAuthError(response, "Google orqali kirish bekor qilindi.", cookieName);
    return;
  }
  const code = url.searchParams.get("code");
  if (!code) {
    await recordAuditEvent({
      action: "auth.google_login",
      outcome: "denied",
      reason: "missing_authorization_code",
      resource: "/api/auth/google/callback",
      method: "GET"
    });
    redirectAuthError(response, "Google javobida avtorizatsiya kodi topilmadi.", cookieName);
    return;
  }

  let actor;
  try {
    const config = getGoogleOAuthConfig();
    const client = googleOAuthClient(config);
    const { tokens } = await client.getToken({ code, codeVerifier: flow.codeVerifier });
    if (!tokens.id_token) throw new Error("Google ID token qaytarmadi.");
    const ticket = await client.verifyIdToken({
      idToken: tokens.id_token,
      audience: config.clientId
    });
    const payload = ticket.getPayload();
    if (!payload || payload.nonce !== flow.nonce || !payload.sub || !payload.email ||
        payload.email_verified !== true) {
      throw new Error("Google ID token tekshiruvi muvaffaqiyatsiz.");
    }
    const user = await authenticateGoogleIdentity(payload);
    actor = user;
    if (user.totpSecretEncrypted) {
      const now = Date.now();
      for (const [hash, challenge] of pendingTotpLogins) {
        if (challenge.expiresAt <= now) pendingTotpLogins.delete(hash);
      }
      if (pendingTotpLogins.size >= 1000) {
        redirectAuthError(response, "Kirish vaqtincha band. Keyinroq urinib ko‘ring.", cookieName);
        return;
      }
      const challengeToken = crypto.randomBytes(32).toString("base64url");
      const challengeHash = crypto.createHash("sha256").update(challengeToken).digest("hex");
      pendingTotpLogins.set(challengeHash, { userId: user.id, expiresAt: now + 5 * 60 * 1000 });
      await recordAuditEvent({
        action: "auth.google_login",
        outcome: "challenged",
        actor: user,
        reason: "totp_required"
      });
      response.writeHead(303, {
        Location: "/?totpLogin=1",
        "Cache-Control": "no-store",
        "Set-Cookie": [
          googleFlowCookie(cookieName, "", 0),
          totpChallengeCookie(challengeToken)
        ]
      });
      response.end();
      return;
    }
    await recordAuditEvent({ action: "auth.google_login", outcome: "success", actor: user });
    createSession(request, response, user);
    response.setHeader("Set-Cookie", [
      response.getHeader("Set-Cookie"),
      googleFlowCookie(cookieName, "", 0)
    ]);
    response.writeHead(303, { Location: "/", "Cache-Control": "no-store" });
    response.end();
  } catch (error) {
    await recordAuditEvent({
      action: "auth.google_login",
      outcome: "denied",
      actor,
      reason: "google_auth_failed",
      resource: "/api/auth/google/callback",
      method: "GET"
    });
    redirectAuthError(
      response,
      error.message === "Bu Google hisobi mavjud hisobga avtomatik bog‘lanmaydi."
        ? error.message
        : "Google orqali kirish bajarilmadi. Qayta urinib ko‘ring.",
      cookieName
    );
  }
}

async function readJson(request) {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
      const error = new Error("So‘rov hajmi juda katta.");
      error.statusCode = 413;
      throw error;
    }
  }
  try {
    return JSON.parse(body);
  } catch {
    const error = new Error("So‘rov formati noto‘g‘ri.");
    error.statusCode = 400;
    throw error;
  }
}

function validateSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === request.headers.host;
  } catch {
    return false;
  }
}

function normalizeEmail(email) {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

function validEmail(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function getAttemptBucket(request) {
  return request.socket.remoteAddress || "unknown";
}

function recordFailedLogin(request, email) {
  recordAttempt(loginAttempts, getAttemptBucket(request), 10, 15 * 60 * 1000);
  recordAttempt(accountLoginAttempts, getAccountAttemptKey(email), 5, 15 * 60 * 1000);
}

function recordAttempt(attempts, key, limit, windowMs) {
  const now = Date.now();
  const current = attempts.get(key);
  const bucket = !current || current.windowStartedAt + windowMs <= now
    ? { count: 0, windowStartedAt: now, blockedUntil: 0 }
    : current;
  bucket.count += 1;
  if (bucket.count >= limit) bucket.blockedUntil = now + windowMs;
  attempts.set(key, bucket);
}

function isAttemptBlocked(attempts, key, limit, windowMs) {
  const bucket = attempts.get(key);
  if (!bucket) return false;
  if (bucket.blockedUntil > Date.now()) return true;
  if (bucket.windowStartedAt + windowMs <= Date.now()) {
    attempts.delete(key);
    return false;
  }
  return bucket.count >= limit;
}

function getAccountAttemptKey(email) {
  return crypto.createHash("sha256").update(email).digest("hex");
}

function isRateLimited(request, email) {
  return isAttemptBlocked(loginAttempts, getAttemptBucket(request), 10, 15 * 60 * 1000) ||
    isAttemptBlocked(accountLoginAttempts, getAccountAttemptKey(email), 5, 15 * 60 * 1000);
}

function getTotpEncryptionKey() {
  const encoded = process.env.TOTP_ENCRYPTION_KEY || "";
  const key = Buffer.from(encoded, "base64");
  if (key.length !== 32 || key.toString("base64").replace(/=+$/, "") !== encoded.replace(/=+$/, "")) {
    throw new Error("TOTP_ENCRYPTION_KEY must be a base64-encoded 32-byte key.");
  }
  return key;
}

function encryptTotpSecret(secret, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), ciphertext].map(part => part.toString("base64url")).join(".");
}

function decryptTotpSecret(encrypted, key) {
  const [iv, tag, ciphertext, extra] = encrypted.split(".");
  if (!iv || !tag || !ciphertext || extra) throw new Error("Stored TOTP secret is invalid.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(iv, "base64url"), Buffer.from(tag, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertext, "base64url")),
    decipher.final()
  ]).toString("utf8");
}

function encodeBase32(buffer) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let value = 0;
  let encoded = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      encoded += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) encoded += alphabet[(value << (5 - bits)) & 31];
  return encoded;
}

function decodeBase32(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let buffer = 0;
  const decoded = [];
  for (const character of value) {
    const digit = alphabet.indexOf(character);
    if (digit < 0) throw new Error("Stored TOTP secret is invalid.");
    buffer = (buffer << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      decoded.push((buffer >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(decoded);
}

function createTotpCode(secret, timestamp = Date.now()) {
  const counter = Math.floor(timestamp / 30000);
  const message = Buffer.alloc(8);
  message.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  message.writeUInt32BE(counter >>> 0, 4);
  const digest = crypto.createHmac("sha1", decodeBase32(secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = ((digest[offset] & 127) << 24) |
    ((digest[offset + 1] & 255) << 16) |
    ((digest[offset + 2] & 255) << 8) |
    (digest[offset + 3] & 255);
  return String(binary % 1000000).padStart(6, "0");
}

function getVerifiedTotpStep(secret, code, timestamp = Date.now()) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return null;
  const supplied = Buffer.from(code);
  const currentStep = Math.floor(timestamp / 30000);
  let verifiedStep = null;
  for (const step of [-1, 0, 1]) {
    const expected = Buffer.from(createTotpCode(secret, (currentStep + step) * 30000));
    if (crypto.timingSafeEqual(supplied, expected)) verifiedStep = currentStep + step;
  }
  return verifiedStep;
}

function createMailTransport() {
  const { SMTP_HOST, SMTP_USER, SMTP_PASSWORD, SMTP_FROM } = process.env;
  const port = Number(process.env.SMTP_PORT || 587);
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASSWORD || !SMTP_FROM || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("SMTP sozlamalari to‘liq emas.");
  }
  const baseUrl = process.env.APP_BASE_URL || "";
  let appUrl;
  try {
    appUrl = new URL(baseUrl);
  } catch {
    throw new Error("APP_BASE_URL noto‘g‘ri sozlangan.");
  }
  const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(appUrl.hostname);
  if ((appUrl.protocol !== "https:" && !(appUrl.protocol === "http:" && localHost)) ||
      appUrl.pathname !== "/" || appUrl.search || appUrl.hash || appUrl.username || appUrl.password) {
    throw new Error("APP_BASE_URL HTTPS manzil bo‘lishi kerak (localhost bundan mustasno).");
  }
  const secure = process.env.SMTP_SECURE === "true";
  return {
    transporter: nodemailer.createTransport({
      host: SMTP_HOST,
      port,
      secure,
      requireTLS: !secure,
      auth: { user: SMTP_USER, pass: SMTP_PASSWORD }
    }),
    from: SMTP_FROM,
    baseUrl: appUrl.origin
  };
}

function allowRegistration(request) {
  const key = getAttemptBucket(request);
  const now = Date.now();
  const current = registrationAttempts.get(key);
  const bucket = !current || current.windowStartedAt + 15 * 60 * 1000 <= now
    ? { count: 0, windowStartedAt: now }
    : current;
  bucket.count += 1;
  registrationAttempts.set(key, bucket);
  return bucket.count <= 5;
}

function persistUsers() {
  const operation = persistQueue.then(async () => {
    const contents = JSON.stringify(users, null, 2);
    await fs.mkdir(DATA_DIR, { recursive: true });
    const temporary = `${USERS_FILE}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporary, contents, { mode: 0o600 });
    await fs.rename(temporary, USERS_FILE);
  });
  persistQueue = operation.catch(() => {});
  return operation;
}

function persistBookings() {
  const operation = bookingsPersistQueue.then(async () => {
    const contents = JSON.stringify(bookings, null, 2);
    await fs.mkdir(DATA_DIR, { recursive: true });
    const temporary = `${BOOKINGS_FILE}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporary, contents, { mode: 0o600 });
    await fs.rename(temporary, BOOKINGS_FILE);
  });
  bookingsPersistQueue = operation.catch(() => {});
  return operation;
}

async function provisionStaffFromEnvironment() {
  const staff = [
    { role: "lab", email: process.env.LABORANT_EMAIL, name: process.env.LABORANT_NAME || "Laborant", password: process.env.LABORANT_PASSWORD },
    { role: "chair", email: process.env.CHAIR_EMAIL, name: process.env.CHAIR_NAME || "Kafedra mudiri", password: process.env.CHAIR_PASSWORD }
  ];

  for (const account of staff) {
    if (!account.email && !account.password) continue;
    const email = normalizeEmail(account.email);
    if (!validEmail(email) || !account.name.trim() || typeof account.password !== "string" ||
        Buffer.byteLength(account.password, "utf8") < 12 || Buffer.byteLength(account.password, "utf8") > 72) {
      throw new Error(`Staff account configuration for ${account.role} is incomplete or invalid.`);
    }

    const existing = users.find(user => user.email === email);
    if (existing) {
      if (existing.role !== account.role) throw new Error(`Configured email ${email} is already assigned another role.`);
      continue;
    }

    users.push({
      id: crypto.randomUUID(),
      name: account.name.trim().slice(0, 100),
      email,
      role: account.role,
      passwordHash: await bcrypt.hash(account.password, BCRYPT_ROUNDS)
    });
    await persistUsers();
  }
}

async function handleApi(request, response, url) {
  const googleCallback = url.pathname === "/api/auth/google/callback" && request.method === "GET";
  if (!googleCallback && !validateSameOrigin(request)) {
    sendJson(response, 403, { error: "So‘rov manbasi ruxsat etilmagan." });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/auth/google/start") {
    await startGoogleAuth(response);
    return;
  }

  if (googleCallback) {
    await finishGoogleAuth(request, response, url);
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/auth/me") {
    const user = getSessionUser(request, response);
    sendJson(response, 200, { user: user ? publicUser(user) : null });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/bookings") {
    const user = await authorize(request, response, ["bookings:read:own", "bookings:read:all"]);
    if (!user) return;
    const result = hasPermission(user, "bookings:read:all")
      ? bookings
      : bookings.filter(booking => canAccessBooking(user, booking));
    sendJson(response, 200, { bookings: result });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/bookings") {
    const user = await authorize(request, response, "bookings:create");
    if (!user) return;
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(response, 400, { error: "So‘rov formati noto‘g‘ri." });
      return;
    }

    const equipment = EQUIPMENT.find(item => item.id === body.equipmentId);
    const date = body.date;
    const startTime = body.startTime;
    const endTime = body.endTime;
    if (!equipment || equipment.status !== "available" ||
        !isValidISODate(date) || date < serverTodayISO() ||
        typeof startTime !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime) ||
        typeof endTime !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(endTime) ||
        endTime <= startTime) {
      sendJson(response, 400, { error: "Jihoz, sana yoki vaqt ma’lumotlari yaroqsiz." });
      return;
    }
    if (!isCertificateValid(user)) {
      await recordAuditEvent({
        action: "booking.create",
        outcome: "denied",
        actor: user,
        reason: "active_certificate_required",
        resource: "variant21.abac"
      });
      sendJson(response, 403, { error: "Faol xavfsizlik sertifikati talab qilinadi." });
      return;
    }
    if (hasBookingConflict(equipment.id, date, startTime, endTime)) {
      sendJson(response, 409, { error: "Bu jihoz tanlangan vaqtda band." });
      return;
    }

    const booking = {
      id: crypto.randomUUID(),
      studentId: user.id,
      equipmentId: equipment.id,
      date,
      startTime,
      endTime,
      status: "pending"
    };
    bookings.push(booking);
    try {
      await persistBookings();
    } catch (error) {
      bookings = bookings.filter(item => item.id !== booking.id);
      throw error;
    }
    await recordAuditEvent({
      action: "booking.create",
      outcome: "success",
      actor: user,
      targetId: booking.id,
      resource: equipment.id
    });
    sendJson(response, 201, { booking });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/certificates/me") {
    const user = await authorize(request, response, "certificate:read:own");
    if (!user) return;
    sendJson(response, 200, { certificate: publicCertificate(user.certificate) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/students") {
    const user = await authorize(request, response, "certificate:read:all");
    if (!user) return;
    const students = users
      .filter(item => item.role === "student")
      .map(item => ({
        id: item.id,
        name: item.name,
        email: item.email,
        certificate: publicCertificate(item.certificate)
      }));
    sendJson(response, 200, { students });
    return;
  }

  const certificateMatch = url.pathname.match(/^\/api\/students\/([^/]+)\/instruction-certificate$/);
  if (request.method === "POST" && certificateMatch) {
    const user = await authorize(request, response, "certificate:issue");
    if (!user) return;
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body) || body.completed !== true) {
      sendJson(response, 400, { error: "Instruktaj yakunlanganini tasdiqlash talab qilinadi." });
      return;
    }
    const student = users.find(item => item.id === certificateMatch[1] && item.role === "student");
    if (!student) {
      sendJson(response, 404, { error: "Talaba topilmadi." });
      return;
    }

    const next = new Date();
    next.setFullYear(next.getFullYear() + 1);
    const certificate = {
      completed: true,
      expiryDate: next.toISOString().slice(0, 10),
      completedAt: new Date().toISOString(),
      issuedBy: user.id
    };
    const previousCertificate = student.certificate;
    student.certificate = certificate;
    try {
      await persistUsers();
    } catch (error) {
      if (previousCertificate) student.certificate = previousCertificate;
      else delete student.certificate;
      throw error;
    }
    await recordAuditEvent({
      action: "certificate.issue",
      outcome: "success",
      actor: user,
      targetId: student.id
    });
    sendJson(response, 200, { certificate: publicCertificate(certificate) });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/reports/bookings") {
    const user = await authorize(request, response, "reports:read");
    if (!user) return;
    const counts = {
      total: bookings.length,
      pending: bookings.filter(booking => booking.status === "pending").length,
      approved: bookings.filter(booking => booking.status === "approved").length,
      rejected: bookings.filter(booking => booking.status === "rejected").length
    };
    const equipment = EQUIPMENT.map(item => {
      const equipmentBookings = bookings.filter(booking => booking.equipmentId === item.id);
      return {
        equipmentId: item.id,
        name: item.name,
        room: item.room,
        total: equipmentBookings.length,
        approved: equipmentBookings.filter(booking => booking.status === "approved").length
      };
    });
    sendJson(response, 200, { counts, equipment });
    return;
  }

  const bookingMatch = url.pathname.match(/^\/api\/bookings\/([^/]+)$/);
  if (bookingMatch && request.method === "PATCH") {
    const user = await authorize(request, response, "bookings:decide");
    if (!user) return;
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        !["approved", "rejected"].includes(body.decision)) {
      sendJson(response, 400, { error: "Qaror yaroqsiz." });
      return;
    }
    const booking = bookings.find(item => item.id === bookingMatch[1]);
    if (!booking) {
      sendJson(response, 404, { error: "Bandlash topilmadi." });
      return;
    }
    if (booking.status !== "pending") {
      sendJson(response, 409, { error: "Faqat kutilayotgan bandlashni hal qilish mumkin." });
      return;
    }
    const previousStatus = booking.status;
    booking.status = body.decision;
    try {
      await persistBookings();
    } catch (error) {
      booking.status = previousStatus;
      throw error;
    }
    await recordAuditEvent({
      action: "booking.decide",
      outcome: "success",
      actor: user,
      targetId: booking.id,
      decision: booking.status
    });
    sendJson(response, 200, { booking });
    return;
  }

  if (bookingMatch && request.method === "DELETE") {
    const user = await authorize(request, response, "bookings:cancel:own");
    if (!user) return;
    const bookingIndex = bookings.findIndex(item => item.id === bookingMatch[1]);
    const booking = bookingIndex >= 0 ? bookings[bookingIndex] : null;
    if (!booking || !canAccessBooking(user, booking)) {
      await recordAuditEvent({
        action: "booking.cancel",
        outcome: "denied",
        actor: user,
        targetId: bookingMatch[1],
        reason: "not_found_or_not_owner"
      });
      sendJson(response, 404, { error: "Bandlash topilmadi." });
      return;
    }
    if (booking.status === "rejected") {
      sendJson(response, 409, { error: "Rad etilgan bandlashni bekor qilib bo‘lmaydi." });
      return;
    }
    bookings.splice(bookingIndex, 1);
    try {
      await persistBookings();
    } catch (error) {
      bookings.splice(bookingIndex, 0, booking);
      throw error;
    }
    await recordAuditEvent({
      action: "booking.cancel",
      outcome: "success",
      actor: user,
      targetId: booking.id
    });
    sendJson(response, 200, { success: true });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/totp/google-confirm") {
    const challengeToken = getCookie(request, "lab_totp_challenge");
    const challengeHash = /^[A-Za-z0-9_-]{43}$/.test(challengeToken)
      ? crypto.createHash("sha256").update(challengeToken).digest("hex")
      : "";
    const challenge = pendingTotpLogins.get(challengeHash);
    if (!challenge || challenge.expiresAt <= Date.now()) {
      pendingTotpLogins.delete(challengeHash);
      await recordAuditEvent({
        action: "auth.totp_login",
        outcome: "denied",
        reason: "invalid_challenge",
        resource: "/api/auth/totp/google-confirm",
        method: request.method
      });
      sendJson(response, 401, { error: "Kirish tasdiqlash seansi yaroqsiz yoki muddati tugagan." }, {
        "Set-Cookie": totpChallengeCookie("", 0)
      });
      return;
    }
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(response, 400, { error: "So‘rov formati noto‘g‘ri." });
      return;
    }
    if (isAttemptBlocked(googleTotpAttempts, challenge.userId, 5, 15 * 60 * 1000)) {
      sendJson(response, 429, { error: "Kod urinishlari ko‘p. Keyinroq qayta urinib ko‘ring." });
      return;
    }
    const user = users.find(item => item.id === challenge.userId);
    if (!user || !user.totpSecretEncrypted) {
      pendingTotpLogins.delete(challengeHash);
      sendJson(response, 401, { error: "Kirish tasdiqlash seansi yaroqsiz." }, {
        "Set-Cookie": totpChallengeCookie("", 0)
      });
      return;
    }
    let secret;
    try {
      secret = decryptTotpSecret(user.totpSecretEncrypted, getTotpEncryptionKey());
    } catch (error) {
      console.error("TOTP verification configuration error:", error.message);
      sendJson(response, 503, { error: "Ikki bosqichli tasdiqlash vaqtincha mavjud emas." });
      return;
    }
    const verifiedStep = getVerifiedTotpStep(secret, body.code);
    if (verifiedStep === null || (typeof user.totpLastUsedStep === "number" && verifiedStep <= user.totpLastUsedStep)) {
      recordAttempt(googleTotpAttempts, challenge.userId, 5, 15 * 60 * 1000);
      await recordAuditEvent({
        action: "auth.totp_login",
        outcome: "denied",
        actor: user,
        reason: "invalid_code",
        resource: "/api/auth/totp/google-confirm",
        method: request.method
      });
      sendJson(response, 401, { error: "Tasdiqlash kodi noto‘g‘ri." });
      return;
    }
    const previousStep = user.totpLastUsedStep;
    user.totpLastUsedStep = verifiedStep;
    try {
      await persistUsers();
    } catch (error) {
      user.totpLastUsedStep = previousStep;
      throw error;
    }
    pendingTotpLogins.delete(challengeHash);
    googleTotpAttempts.delete(challenge.userId);
    await recordAuditEvent({ action: "auth.totp_login", outcome: "success", actor: user });
    createSession(request, response, user);
    response.setHeader("Set-Cookie", [
      response.getHeader("Set-Cookie"),
      totpChallengeCookie("", 0)
    ]);
    sendJson(response, 200, { user: publicUser(user) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/password-reset/request") {
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(response, 400, { error: "So‘rov formati noto‘g‘ri." });
      return;
    }

    const email = normalizeEmail(body.email);
    const ipKey = `ip:${getAttemptBucket(request)}`;
    const emailKey = `email:${getAccountAttemptKey(email)}`;
    if (isAttemptBlocked(passwordResetAttempts, ipKey, 5, 15 * 60 * 1000) ||
        isAttemptBlocked(passwordResetAttempts, emailKey, 3, 15 * 60 * 1000)) {
      sendJson(response, 429, { error: "So‘rovlar ko‘p. 15 daqiqadan keyin qayta urinib ko‘ring." });
      return;
    }
    recordAttempt(passwordResetAttempts, ipKey, 5, 15 * 60 * 1000);
    recordAttempt(passwordResetAttempts, emailKey, 3, 15 * 60 * 1000);

    let mail;
    try {
      mail = createMailTransport();
    } catch (error) {
      console.error("Password reset mail configuration error:", error.message);
      sendJson(response, 503, { error: "Parolni tiklash xizmati hozir sozlanmagan." });
      return;
    }

    const user = validEmail(email) ? users.find(item => item.email === email) : null;
    if (user) {
      const now = Date.now();
      for (const [hash, entry] of passwordResetTokens) {
        if (entry.expiresAt <= now || entry.userId === user.id) passwordResetTokens.delete(hash);
      }
      const token = crypto.randomBytes(32).toString("base64url");
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      passwordResetTokens.set(tokenHash, { userId: user.id, expiresAt: now + 30 * 60 * 1000, used: false });
      const resetUrl = `${mail.baseUrl}/?resetToken=${encodeURIComponent(token)}`;
      try {
        await mail.transporter.sendMail({
          from: mail.from,
          to: user.email,
          subject: "Parolni tiklash",
          text: `Parolingizni tiklash uchun 30 daqiqa ichida ushbu havolani oching:\n\n${resetUrl}\n\nAgar bu so‘rovni siz yubormagan bo‘lsangiz, xabarni e’tiborsiz qoldiring.`,
          html: `<p>Parolingizni tiklash uchun 30 daqiqa ichida <a href="${resetUrl}">ushbu havolani oching</a>.</p><p>Agar bu so‘rovni siz yubormagan bo‘lsangiz, xabarni e’tiborsiz qoldiring.</p>`
        });
      } catch (error) {
        passwordResetTokens.delete(tokenHash);
        console.error("Password reset email delivery failed:", error.message);
        sendJson(response, 503, { error: "Tiklash xatini yuborib bo‘lmadi. Keyinroq qayta urinib ko‘ring." });
        return;
      }
    }
    sendJson(response, 200, {
      message: "Agar hisob mavjud bo‘lsa, parolni tiklash havolasi emailga yuborildi."
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/password-reset/confirm") {
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(response, 400, { error: "So‘rov formati noto‘g‘ri." });
      return;
    }
    const token = typeof body.token === "string" ? body.token : "";
    const password = body.password;
    if (!/^[A-Za-z0-9_-]{43}$/.test(token) || typeof password !== "string" ||
        Buffer.byteLength(password, "utf8") < 12 || Buffer.byteLength(password, "utf8") > 72) {
      sendJson(response, 400, { error: "Tiklash havolasi yoki yangi parol yaroqsiz. Parol 12–72 bayt bo‘lishi kerak." });
      return;
    }

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const entry = passwordResetTokens.get(tokenHash);
    if (!entry || entry.expiresAt <= Date.now()) {
      passwordResetTokens.delete(tokenHash);
      sendJson(response, 400, { error: "Tiklash havolasi yaroqsiz yoki muddati tugagan." });
      return;
    }
    if (entry.used) {
      sendJson(response, 400, { error: "Tiklash havolasi yaroqsiz yoki muddati tugagan." });
      return;
    }
    const user = users.find(item => item.id === entry.userId);
    if (!user) {
      passwordResetTokens.delete(tokenHash);
      sendJson(response, 400, { error: "Tiklash havolasi yaroqsiz yoki muddati tugagan." });
      return;
    }

    entry.used = true;
    const previousHash = user.passwordHash;
    try {
      user.passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
      await persistUsers();
    } catch (error) {
      user.passwordHash = previousHash;
      entry.used = false;
      throw error;
    }
    for (const [hash, reset] of passwordResetTokens) {
      if (reset.userId === user.id) passwordResetTokens.delete(hash);
    }
    for (const [sessionToken, session] of sessions) {
      if (session.userId === user.id) sessions.delete(sessionToken);
    }
    sendJson(response, 200, { message: "Parol yangilandi. Yangi parol bilan tizimga kiring." });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/totp/setup") {
    const user = await authorize(request, response, "account:totp:manage");
    if (!user) return;
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(response, 400, { error: "So‘rov formati noto‘g‘ri." });
      return;
    }
    if (!user.passwordHash || typeof body.password !== "string" ||
        !await bcrypt.compare(body.password, user.passwordHash)) {
      sendJson(response, 401, { error: "Joriy parol noto‘g‘ri yoki hisobda parol o‘rnatilmagan." });
      return;
    }
    if (user.totpSecretEncrypted) {
      sendJson(response, 409, { error: "Ikki bosqichli tasdiqlash allaqachon yoqilgan." });
      return;
    }

    try {
      getTotpEncryptionKey();
    } catch (error) {
      console.error("TOTP configuration error:", error.message);
      sendJson(response, 503, { error: "Ikki bosqichli tasdiqlash serverda sozlanmagan." });
      return;
    }
    const secret = encodeBase32(crypto.randomBytes(20));
    const label = encodeURIComponent(`Laboratoriya bandlash tizimi:${user.email}`);
    const issuer = encodeURIComponent("Laboratoriya bandlash tizimi");
    pendingTotpSetups.set(user.id, { secret, expiresAt: Date.now() + 10 * 60 * 1000 });
    sendJson(response, 200, {
      secret,
      otpauthUrl: `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=6&period=30`
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/totp/confirm") {
    const user = await authorize(request, response, "account:totp:manage");
    if (!user) return;
    const body = await readJson(request);
    const pending = pendingTotpSetups.get(user.id);
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        !pending || pending.expiresAt <= Date.now()) {
      pendingTotpSetups.delete(user.id);
      sendJson(response, 400, { error: "TOTP sozlash muddati tugagan. Qaytadan boshlang." });
      return;
    }
    if (isAttemptBlocked(totpAttempts, user.id, 5, 15 * 60 * 1000)) {
      sendJson(response, 429, { error: "Kod urinishlari ko‘p. 15 daqiqadan keyin qayta urinib ko‘ring." });
      return;
    }
    let key;
    try {
      key = getTotpEncryptionKey();
    } catch (error) {
      console.error("TOTP configuration error:", error.message);
      sendJson(response, 503, { error: "Ikki bosqichli tasdiqlash serverda sozlanmagan." });
      return;
    }
    const verifiedStep = getVerifiedTotpStep(pending.secret, body.code);
    if (verifiedStep === null) {
      recordAttempt(totpAttempts, user.id, 5, 15 * 60 * 1000);
      sendJson(response, 401, { error: "Tasdiqlash kodi noto‘g‘ri." });
      return;
    }
    const encryptedSecret = encryptTotpSecret(pending.secret, key);
    user.totpSecretEncrypted = encryptedSecret;
    user.totpLastUsedStep = verifiedStep;
    try {
      await persistUsers();
    } catch (error) {
      delete user.totpSecretEncrypted;
      delete user.totpLastUsedStep;
      throw error;
    }
    pendingTotpSetups.delete(user.id);
    totpAttempts.delete(user.id);
    await recordAuditEvent({ action: "auth.totp_enable", outcome: "success", actor: user });
    sendJson(response, 200, { user: publicUser(user) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/totp/disable") {
    const user = await authorize(request, response, "account:totp:manage");
    if (!user) return;
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body) || !user.totpSecretEncrypted) {
      sendJson(response, 400, { error: "Ikki bosqichli tasdiqlash yoqilmagan." });
      return;
    }
    if (isAttemptBlocked(totpAttempts, user.id, 5, 15 * 60 * 1000)) {
      sendJson(response, 429, { error: "Kod urinishlari ko‘p. 15 daqiqadan keyin qayta urinib ko‘ring." });
      return;
    }
    let key;
    try {
      key = getTotpEncryptionKey();
    } catch (error) {
      console.error("TOTP configuration error:", error.message);
      sendJson(response, 503, { error: "Ikki bosqichli tasdiqlash serverda sozlanmagan." });
      return;
    }
    const validPassword = user.passwordHash && typeof body.password === "string" &&
      await bcrypt.compare(body.password, user.passwordHash);
    const secret = decryptTotpSecret(user.totpSecretEncrypted, key);
    const verifiedStep = getVerifiedTotpStep(secret, body.code);
    if (!validPassword || verifiedStep === null ||
        (typeof user.totpLastUsedStep === "number" && verifiedStep <= user.totpLastUsedStep)) {
      recordAttempt(totpAttempts, user.id, 5, 15 * 60 * 1000);
      sendJson(response, 401, { error: "Parol yoki tasdiqlash kodi noto‘g‘ri." });
      return;
    }
    const encryptedSecret = user.totpSecretEncrypted;
    const previousStep = user.totpLastUsedStep;
    delete user.totpSecretEncrypted;
    delete user.totpLastUsedStep;
    try {
      await persistUsers();
    } catch (error) {
      user.totpSecretEncrypted = encryptedSecret;
      user.totpLastUsedStep = previousStep;
      throw error;
    }
    totpAttempts.delete(user.id);
    await recordAuditEvent({ action: "auth.totp_disable", outcome: "success", actor: user });
    sendJson(response, 200, { user: publicUser(user) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/register") {
    if (!allowRegistration(request)) {
      sendJson(response, 429, { error: "Ro‘yxatdan o‘tish urinishlari ko‘p. 15 daqiqadan keyin qayta urinib ko‘ring." });
      return;
    }
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(response, 400, { error: "So‘rov formati noto‘g‘ri." });
      return;
    }
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const email = normalizeEmail(body.email);
    const password = body.password;
    if (!name || name.length > 100 || !validEmail(email) ||
        typeof password !== "string" || Buffer.byteLength(password, "utf8") < 12 ||
        Buffer.byteLength(password, "utf8") > 72) {
      sendJson(response, 400, { error: "Ism, email yoki parol talablarga mos emas. Parol 12–72 bayt bo‘lishi kerak." });
      return;
    }
    if (users.some(user => user.email === email) || pendingRegistrations.has(email)) {
      sendJson(response, 409, { error: "Bu email bilan hisob mavjud." });
      return;
    }

    pendingRegistrations.add(email);
    try {
      const user = {
        id: crypto.randomUUID(),
        name,
        email,
        role: "student",
        passwordHash: await bcrypt.hash(password, BCRYPT_ROUNDS)
      };
      users.push(user);
      try {
        await persistUsers();
      } catch (error) {
        users = users.filter(item => item.id !== user.id);
        throw error;
      }
      await recordAuditEvent({
        action: "auth.register",
        outcome: "success",
        actor: user,
        targetId: user.id
      });
      createSession(request, response, user);
      sendJson(response, 201, { user: publicUser(user) });
    } finally {
      pendingRegistrations.delete(email);
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/login") {
    const body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      sendJson(response, 400, { error: "So‘rov formati noto‘g‘ri." });
      return;
    }
    const email = normalizeEmail(body.email);
    if (isRateLimited(request, email)) {
      await recordAuditEvent({
        action: "auth.login",
        outcome: "blocked",
        reason: "rate_limited",
        resource: "/api/auth/login",
        method: request.method
      });
      sendJson(response, 429, { error: "Juda ko‘p urinish. 15 daqiqadan keyin qayta urinib ko‘ring." });
      return;
    }
    const user = users.find(item => item.email === email);
    const password = typeof body.password === "string" ? body.password : "";
    const matches = await bcrypt.compare(password, user && user.passwordHash ? user.passwordHash : dummyPasswordHash);
    if (!user || !matches) {
      recordFailedLogin(request, email);
      await recordAuditEvent({
        action: "auth.login",
        outcome: "denied",
        actor: user,
        reason: "invalid_credentials",
        resource: "/api/auth/login",
        method: request.method
      });
      sendJson(response, 401, { error: "Email yoki parol noto‘g‘ri." });
      return;
    }

    if (user.totpSecretEncrypted) {
      if (typeof body.totpCode !== "string" || !body.totpCode) {
        await recordAuditEvent({
          action: "auth.login",
          outcome: "challenged",
          actor: user,
          reason: "totp_required",
          resource: "/api/auth/login",
          method: request.method
        });
        sendJson(response, 401, { error: "Ikki bosqichli tasdiqlash kodi kerak.", requiresTotp: true });
        return;
      }
      let secret;
      try {
        secret = decryptTotpSecret(user.totpSecretEncrypted, getTotpEncryptionKey());
      } catch (error) {
        console.error("TOTP verification configuration error:", error.message);
        sendJson(response, 503, { error: "Ikki bosqichli tasdiqlash vaqtincha mavjud emas." });
        return;
      }
      if (isAttemptBlocked(accountLoginAttempts, getAccountAttemptKey(email), 5, 15 * 60 * 1000)) {
        sendJson(response, 429, { error: "Juda ko‘p urinish. 15 daqiqadan keyin qayta urinib ko‘ring." });
        return;
      }
      const verifiedStep = getVerifiedTotpStep(secret, body.totpCode);
      if (verifiedStep === null ||
          (typeof user.totpLastUsedStep === "number" && verifiedStep <= user.totpLastUsedStep)) {
        recordFailedLogin(request, email);
        await recordAuditEvent({
          action: "auth.login",
          outcome: "denied",
          actor: user,
          reason: "invalid_totp",
          resource: "/api/auth/login",
          method: request.method
        });
        sendJson(response, 401, { error: "Email, parol yoki tasdiqlash kodi noto‘g‘ri." });
        return;
      }
      const previousStep = user.totpLastUsedStep;
      user.totpLastUsedStep = verifiedStep;
      try {
        await persistUsers();
      } catch (error) {
        user.totpLastUsedStep = previousStep;
        throw error;
      }
    }
    loginAttempts.delete(getAttemptBucket(request));
    accountLoginAttempts.delete(getAccountAttemptKey(email));
    await recordAuditEvent({ action: "auth.login", outcome: "success", actor: user });
    createSession(request, response, user);
    sendJson(response, 200, { user: publicUser(user) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/logout") {
    const user = getSessionUser(request, response);
    if (user) await recordAuditEvent({ action: "auth.logout", outcome: "success", actor: user });
    sessions.delete(getCookie(request, "lab_session"));
    sendJson(response, 200, { success: true }, {
      "Set-Cookie": sessionCookie("", 0)
    });
    return;
  }

  sendJson(response, 404, { error: "API manzili topilmadi." });
}

const STATIC_FILES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"]
};

async function handleRequest(request, response) {
  const url = new URL(request.url, `http://${request.headers.host || "localhost"}`);
  if (url.pathname.startsWith("/api/")) {
    await handleApi(request, response, url);
    return;
  }
  const file = STATIC_FILES[url.pathname];
  if (!file || request.method !== "GET") {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }
  const content = await fs.readFile(path.join(ROOT, file[0]));
  response.writeHead(200, {
    "Content-Type": file[1],
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-cache"
  });
  response.end(content);
}

async function start() {
  dummyPasswordHash = await bcrypt.hash("unknown-account-password", BCRYPT_ROUNDS);
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    users = JSON.parse(await fs.readFile(USERS_FILE, "utf8"));
    if (!Array.isArray(users)) throw new Error("User data must be an array.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    users = [];
    await persistUsers();
  }
  try {
    bookings = JSON.parse(await fs.readFile(BOOKINGS_FILE, "utf8"));
    if (!Array.isArray(bookings)) throw new Error("Booking data must be an array.");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    bookings = [];
    await persistBookings();
  }
  if (users.some(user => user.totpSecretEncrypted)) getTotpEncryptionKey();
  await provisionStaffFromEnvironment();

  const server = http.createServer((request, response) => {
    handleRequest(request, response).catch(error => {
      console.error("Request failed:", error);
      if (!response.headersSent) sendJson(response, error.statusCode || 500, {
        error: error.statusCode ? error.message : "Server xatoligi. Keyinroq qayta urinib ko‘ring."
      });
      else response.destroy();
    });
  });
  server.listen(PORT, () => {
    const address = server.address();
    const port = address && typeof address === "object" ? address.port : PORT;
    console.log(`Laboratory booking app running at http://localhost:${port}`);
  });
}

start().catch(error => {
  console.error("Server startup failed:", error);
  process.exitCode = 1;
});
