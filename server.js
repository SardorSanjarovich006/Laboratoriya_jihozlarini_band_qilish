const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const bcrypt = require("bcryptjs");

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const USERS_FILE = path.join(DATA_DIR, "users.json");
const PORT = Number(process.env.PORT) || 3000;
const BCRYPT_ROUNDS = 12;
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const GOOGLE_FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;
const sessions = new Map();
const googleFlows = new Map();
const loginAttempts = new Map();
const registrationAttempts = new Map();
const pendingRegistrations = new Set();
let users = [];
let dummyPasswordHash;
let persistQueue = Promise.resolve();

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  response.end(JSON.stringify(value));
}

function getCookie(request, name) {
  const cookies = request.headers.cookie || "";
  const item = cookies.split(";").map(value => value.trim()).find(value => value.startsWith(`${name}=`));
  return item ? item.slice(name.length + 1) : "";
}

function sessionCookie(token, maxAge = SESSION_TTL_MS / 1000) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `lab_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

function googleFlowCookie(name, value, maxAge = GOOGLE_FLOW_TTL_MS / 1000) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${name}=${value}; HttpOnly; SameSite=Lax; Path=/api/auth/google/callback; Max-Age=${maxAge}${secure}`;
}

function getSessionUser(request) {
  const token = getCookie(request, "lab_session");
  const session = sessions.get(token);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    return null;
  }
  return users.find(user => user.id === session.userId) || null;
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email, role: user.role };
}

function createSession(response, user) {
  const token = crypto.randomBytes(32).toString("base64url");
  sessions.set(token, { userId: user.id, expiresAt: Date.now() + SESSION_TTL_MS });
  response.setHeader("Set-Cookie", sessionCookie(token));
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
    redirectAuthError(response, "Google orqali kirish seansi yaroqsiz yoki muddati tugagan.", cookieName);
    return;
  }
  googleFlows.delete(state);

  const providerError = url.searchParams.get("error");
  if (providerError) {
    redirectAuthError(response, "Google orqali kirish bekor qilindi.", cookieName);
    return;
  }
  const code = url.searchParams.get("code");
  if (!code) {
    redirectAuthError(response, "Google javobida avtorizatsiya kodi topilmadi.", cookieName);
    return;
  }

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
    createSession(response, user);
    response.setHeader("Set-Cookie", [
      response.getHeader("Set-Cookie"),
      googleFlowCookie(cookieName, "", 0)
    ]);
    response.writeHead(303, { Location: "/", "Cache-Control": "no-store" });
    response.end();
  } catch (error) {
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

function isRateLimited(request) {
  const bucket = loginAttempts.get(getAttemptBucket(request));
  if (!bucket) return false;
  if (bucket.blockedUntil > Date.now()) return true;
  if (bucket.windowStartedAt + 15 * 60 * 1000 <= Date.now()) {
    loginAttempts.delete(getAttemptBucket(request));
    return false;
  }
  return false;
}

function recordFailedLogin(request) {
  const key = getAttemptBucket(request);
  const now = Date.now();
  const current = loginAttempts.get(key);
  const bucket = !current || current.windowStartedAt + 15 * 60 * 1000 <= now
    ? { count: 0, windowStartedAt: now, blockedUntil: 0 }
    : current;
  bucket.count += 1;
  if (bucket.count >= 10) bucket.blockedUntil = now + 15 * 60 * 1000;
  loginAttempts.set(key, bucket);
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
  const contents = JSON.stringify(users, null, 2);
  const operation = persistQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const temporary = `${USERS_FILE}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporary, contents, { mode: 0o600 });
    await fs.rename(temporary, USERS_FILE);
  });
  persistQueue = operation.catch(() => {});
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
    const user = getSessionUser(request);
    sendJson(response, 200, { user: user ? publicUser(user) : null });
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
      createSession(response, user);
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
    if (isRateLimited(request)) {
      sendJson(response, 429, { error: "Juda ko‘p urinish. 15 daqiqadan keyin qayta urinib ko‘ring." });
      return;
    }
    const user = users.find(item => item.email === email);
    const password = typeof body.password === "string" ? body.password : "";
    const matches = await bcrypt.compare(password, user && user.passwordHash ? user.passwordHash : dummyPasswordHash);
    if (!user || !matches) {
      recordFailedLogin(request);
      sendJson(response, 401, { error: "Email yoki parol noto‘g‘ri." });
      return;
    }
    loginAttempts.delete(getAttemptBucket(request));
    createSession(response, user);
    sendJson(response, 200, { user: publicUser(user) });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/auth/logout") {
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
  server.listen(PORT, () => console.log(`Laboratory booking app running at http://localhost:${PORT}`));
}

start().catch(error => {
  console.error("Server startup failed:", error);
  process.exitCode = 1;
});
