const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { afterEach, before, beforeEach, test } = require("node:test");
const bcrypt = require("bcryptjs");

const ROOT = path.resolve(__dirname, "..");
const PASSWORD = "Test-password-123!";
const FUTURE_DATE = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
let passwordHash;
let app;

before(async () => {
  passwordHash = await bcrypt.hash(PASSWORD, 4);
});

beforeEach(async () => {
  app = await startTestServer();
});

afterEach(async () => {
  if (app) await app.stop();
  app = null;
});

async function startTestServer() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "laboratory-security-"));
  const users = [
    { id: "student-no-cert", name: "Student", email: "student@example.test", role: "student", passwordHash },
    {
      id: "student-expired",
      name: "Expired Student",
      email: "expired@example.test",
      role: "student",
      passwordHash,
      certificate: { completed: true, expiryDate: "2000-01-01", issuedBy: "lab-1" }
    },
    {
      id: "student-valid",
      name: "Valid Student",
      email: "valid@example.test",
      role: "student",
      passwordHash,
      certificate: { completed: true, expiryDate: FUTURE_DATE, issuedBy: "lab-1" }
    },
    { id: "lab-1", name: "Lab", email: "lab@example.test", role: "lab", passwordHash },
    { id: "chair-1", name: "Chair", email: "chair@example.test", role: "chair", passwordHash }
  ];
  const bookings = [{
    id: "booking-other",
    studentId: "student-expired",
    equipmentId: "oscilloscope",
    date: FUTURE_DATE,
    startTime: "10:00",
    endTime: "11:00",
    status: "pending"
  }, {
    id: "booking-own",
    studentId: "student-no-cert",
    equipmentId: "microscope",
    date: FUTURE_DATE,
    startTime: "12:00",
    endTime: "13:00",
    status: "approved"
  }];
  await fs.writeFile(path.join(dataDir, "users.json"), JSON.stringify(users));
  await fs.writeFile(path.join(dataDir, "bookings.json"), JSON.stringify(bookings));

  const env = { ...process.env, DATA_DIR: dataDir, PORT: "0", NODE_ENV: "test" };
  for (const key of [
    "LABORANT_EMAIL", "LABORANT_NAME", "LABORANT_PASSWORD",
    "CHAIR_EMAIL", "CHAIR_NAME", "CHAIR_PASSWORD"
  ]) {
    delete env[key];
  }

  const child = spawn(process.execPath, [path.join(ROOT, "server.js")], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  let settled = false;
  let startupTimer;
  const startup = new Promise((resolve, reject) => {
    startupTimer = setTimeout(() => {
      if (!settled) reject(new Error(`Server startup timed out. ${stderr}`));
    }, 15000);

    child.stdout.on("data", chunk => {
      stdout += chunk.toString();
      const match = stdout.match(/running at http:\/\/localhost:(\d+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(startupTimer);
        resolve(Number(match[1]));
      }
    });
    child.stderr.on("data", chunk => {
      stderr += chunk.toString();
    });
    child.once("error", error => {
      if (!settled) {
        settled = true;
        clearTimeout(startupTimer);
        reject(error);
      }
    });
    child.once("exit", code => {
      if (!settled) {
        settled = true;
        clearTimeout(startupTimer);
        reject(new Error(`Server exited during startup (${code}). ${stderr}`));
      }
    });
  });

  try {
    const port = await startup;
    return {
      baseUrl: `http://127.0.0.1:${port}`,
      dataDir,
      async stop() {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, "exit");
          child.kill();
          await exited;
        }
        await fs.rm(dataDir, { recursive: true, force: true });
      }
    };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    await fs.rm(dataDir, { recursive: true, force: true });
    throw error;
  } finally {
    clearTimeout(startupTimer);
  }
}

async function api(pathname, { method = "GET", body, cookie } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${app.baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const result = await response.json();
  return { response, body: result };
}

async function login(email) {
  const { response, body } = await api("/api/auth/login", {
    method: "POST",
    body: { email, password: PASSWORD }
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie").match(/(?:^|,\s*)lab_session=([^;,]+)/);
  assert.ok(cookie, "login should issue a session cookie");
  return cookie[0].trim();
}

async function readAuditEvents() {
  const contents = await fs.readFile(path.join(app.dataDir, "audit.jsonl"), "utf8");
  return contents.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function bookingPayload(overrides = {}) {
  return {
    equipmentId: "3d-printer",
    date: FUTURE_DATE,
    startTime: "14:00",
    endTime: "15:00",
    ...overrides
  };
}

test("T1 unauthenticated users cannot read bookings and the denial is audited", async () => {
  const { response } = await api("/api/bookings");
  assert.equal(response.status, 401);
  const events = await readAuditEvents();
  assert.ok(events.some(event =>
    event.action === "authorization.denied" &&
    event.outcome === "denied" &&
    event.reason === "unauthenticated"
  ));
});

test("T2 students cannot access chair-only reports", async () => {
  const cookie = await login("student@example.test");
  const { response } = await api("/api/reports/bookings", { cookie });
  assert.equal(response.status, 403);
  const chairCookie = await login("chair@example.test");
  const chairResult = await api("/api/reports/bookings", { cookie: chairCookie });
  assert.equal(chairResult.response.status, 200);
  const events = await readAuditEvents();
  assert.ok(events.some(event =>
    event.action === "authorization.denied" &&
    event.actorId === "student-no-cert" &&
    event.reason === "forbidden"
  ));
});

test("T3 registration ignores forged role and certificate fields", async () => {
  const { response, body } = await api("/api/auth/register", {
    method: "POST",
    body: {
      name: "New Student",
      email: "new-student@example.test",
      password: PASSWORD,
      role: "chair",
      certificate: { completed: true, expiryDate: "2999-12-31" }
    }
  });
  assert.equal(response.status, 201);
  assert.equal(body.user.role, "student");
  assert.equal(Object.hasOwn(body.user, "certificate"), false);
  const users = JSON.parse(await fs.readFile(path.join(app.dataDir, "users.json"), "utf8"));
  const registered = users.find(user => user.email === "new-student@example.test");
  assert.equal(registered.role, "student");
  assert.equal(Object.hasOwn(registered, "certificate"), false);
});

test("T4 invalid credentials are denied without writing secrets to the audit log", async () => {
  const secret = "Wrong-secret-password";
  const { response } = await api("/api/auth/login", {
    method: "POST",
    body: { email: "student@example.test", password: secret }
  });
  assert.equal(response.status, 401);
  const contents = await fs.readFile(path.join(app.dataDir, "audit.jsonl"), "utf8");
  assert.match(contents, /"reason":"invalid_credentials"/);
  assert.equal(contents.includes(secret), false);
  assert.equal(contents.includes("student@example.test"), false);
});

test("T5 repeated invalid logins are rate limited and audited", async () => {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const { response } = await api("/api/auth/login", {
      method: "POST",
      body: { email: "student@example.test", password: "wrong-password" }
    });
    assert.equal(response.status, 401);
  }
  const { response } = await api("/api/auth/login", {
    method: "POST",
    body: { email: "student@example.test", password: "wrong-password" }
  });
  assert.equal(response.status, 429);
  const events = await readAuditEvents();
  assert.ok(events.some(event => event.action === "auth.login" && event.reason === "rate_limited"));
});

test("T6 students only receive their own bookings", async () => {
  const cookie = await login("student@example.test");
  const { response, body } = await api("/api/bookings", { cookie });
  assert.equal(response.status, 200);
  assert.ok(body.bookings.some(booking => booking.id === "booking-own"));
  assert.equal(body.bookings.some(booking => booking.id === "booking-other"), false);
  assert.ok(body.bookings.every(booking => booking.studentId === "student-no-cert"));
});

test("T7 students cannot cancel another student's booking", async () => {
  const cookie = await login("student@example.test");
  const { response } = await api("/api/bookings/booking-other", { method: "DELETE", cookie });
  assert.equal(response.status, 404);
  const events = await readAuditEvents();
  assert.ok(events.some(event =>
    event.action === "booking.cancel" &&
    event.outcome === "denied" &&
    event.targetId === "booking-other"
  ));
});

test("T8 students without a certificate cannot create bookings", async () => {
  const cookie = await login("student@example.test");
  const { response } = await api("/api/bookings", {
    method: "POST",
    cookie,
    body: bookingPayload()
  });
  assert.equal(response.status, 403);
  const events = await readAuditEvents();
  assert.ok(events.some(event =>
    event.action === "booking.create" &&
    event.outcome === "denied" &&
    event.reason === "active_certificate_required"
  ));
});

test("T9 students with expired certificates cannot create bookings", async () => {
  const cookie = await login("expired@example.test");
  const { response } = await api("/api/bookings", {
    method: "POST",
    cookie,
    body: bookingPayload()
  });
  assert.equal(response.status, 403);
});

test("T10 only lab staff can issue certificates, and issuance is audited", async () => {
  const studentCookie = await login("student@example.test");
  const denied = await api("/api/students/student-no-cert/instruction-certificate", {
    method: "POST",
    cookie: studentCookie,
    body: { completed: true }
  });
  assert.equal(denied.response.status, 403);

  const labCookie = await login("lab@example.test");
  const issued = await api("/api/students/student-no-cert/instruction-certificate", {
    method: "POST",
    cookie: labCookie,
    body: { completed: true }
  });
  assert.equal(issued.response.status, 200);

  const decision = await api("/api/bookings/booking-other", {
    method: "PATCH",
    cookie: labCookie,
    body: { decision: "approved" }
  });
  assert.equal(decision.response.status, 200);

  const events = await readAuditEvents();
  assert.ok(events.some(event =>
    event.action === "certificate.issue" &&
    event.actorId === "lab-1" &&
    event.targetId === "student-no-cert"
  ));
  assert.ok(events.some(event =>
    event.action === "booking.decide" &&
    event.actorId === "lab-1" &&
    event.targetId === "booking-other" &&
    event.decision === "approved"
  ));
});

test("T11 active certificate permits booking but submitted ownership is ignored", async () => {
  const cookie = await login("valid@example.test");
  const { response, body } = await api("/api/bookings", {
    method: "POST",
    cookie,
    body: bookingPayload({ studentId: "student-expired", role: "chair" })
  });
  assert.equal(response.status, 201);
  assert.equal(body.booking.studentId, "student-valid");
  const events = await readAuditEvents();
  assert.ok(events.some(event =>
    event.action === "booking.create" &&
    event.actorId === "student-valid" &&
    event.targetId === body.booking.id
  ));

  const cancelled = await api(`/api/bookings/${body.booking.id}`, {
    method: "DELETE",
    cookie
  });
  assert.equal(cancelled.response.status, 200);
  const finalEvents = await readAuditEvents();
  assert.ok(finalEvents.some(event =>
    event.action === "booking.cancel" &&
    event.outcome === "success" &&
    event.actorId === "student-valid" &&
    event.targetId === body.booking.id
  ));
});

test("T12 forged role, owner, and certificate fields cannot bypass Variant 21 ABAC", async () => {
  const cookie = await login("student@example.test");
  const { response } = await api("/api/bookings", {
    method: "POST",
    cookie,
    body: bookingPayload({
      studentId: "student-valid",
      role: "chair",
      certificate: { completed: true, expiryDate: "2999-12-31" }
    })
  });
  assert.equal(response.status, 403);

  const bookings = JSON.parse(await fs.readFile(path.join(app.dataDir, "bookings.json"), "utf8"));
  assert.equal(bookings.length, 2);
  const events = await readAuditEvents();
  assert.ok(events.some(event =>
    event.action === "booking.create" &&
    event.outcome === "denied" &&
    event.actorId === "student-no-cert" &&
    event.reason === "active_certificate_required"
  ));
});
