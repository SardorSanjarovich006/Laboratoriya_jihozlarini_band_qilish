const ROLE_LABELS = { student: "Talaba", lab: "Laborant", chair: "Kafedra mudiri" };

const EQUIPMENT = [
  { id: "oscilloscope", name: "Osiloskop Rigol DS1054Z", room: "Axborot texnologiyalari lab. 204", status: "available" },
  { id: "3d-printer", name: "3D-printer Ultimaker 3", room: "Sanoat texnologiyalari lab. 112", status: "available" },
  { id: "microscope", name: "Elektron mikroskop Lab-500", room: "Biologiya lab. 305", status: "active" }
];

function todayISO() {
  const date = new Date();
  const offset = date.getTimezoneOffset();
  return new Date(date.getTime() - offset * 60000).toISOString().slice(0, 10);
}

function utcTodayISO() {
  return new Date().toISOString().slice(0, 10);
}

let state = { currentRole: null, certificates: {}, bookings: [], report: null, students: [] };
let currentUser = null;
let certificateExpiryTimer = null;

function isCertificateValid(studentId, now = utcTodayISO()) {
  const certificate = state.certificates[studentId];
  return Boolean(certificate && certificate.completed && certificate.expiryDate >= now);
}

function canBookEquipment() {
  if (!currentUser || currentUser.role !== "student") return false;
  return isCertificateValid(currentUser.id);
}

function scheduleCertificateExpiryRefresh() {
  window.clearTimeout(certificateExpiryTimer);
  certificateExpiryTimer = null;
  if (!canBookEquipment()) return;

  const now = new Date();
  const nextUtcDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  certificateExpiryTimer = window.setTimeout(refreshCertificateAccess, nextUtcDay - now.getTime());
}

function refreshCertificateAccess() {
  if (!currentUser || currentUser.role !== "student") return;
  renderEquipment();
  if (!document.getElementById("certificateView").hidden) renderCertificate();
  scheduleCertificateExpiryRefresh();
}

function showToast(message) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.classList.add("show");
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => toast.classList.remove("show"), 2600);
}

function setView(name) {
  document.querySelectorAll(".view").forEach(view => view.hidden = true);
  document.querySelectorAll(".tab").forEach(tab => tab.classList.remove("active"));
  document.getElementById(`${name}View`).hidden = false;
  document.querySelector(`[data-view="${name}"]`).classList.add("active");

  if (name === "equipment") renderEquipment();
  if (name === "bookings") renderBookings();
  if (name === "certificate") renderCertificate();
  if (name === "instructions") renderInstructionCertificates();
  if (name === "report") renderReport();
  if (name === "report" && currentUser && currentUser.role === "chair") {
    refreshReport()
      .then(renderReport)
      .catch(error => showToast(error.message));
  }
}

function renderEquipment() {
  const grid = document.getElementById("equipmentGrid");
  grid.innerHTML = EQUIPMENT.map(item => `
    <article class="equipment">
      <span class="status ${item.status}">${item.status === "available" ? "Mavjud" : "Band"}</span>
      <h3>${item.name}</h3>
      <p>${item.room}</p>
      ${state.currentRole === "student"
        ? `<button onclick="openBooking('${item.id}')" ${canBookEquipment() && item.status === "available" ? "" : "disabled"}>Band qilish</button>`
        : `<button class="secondary" onclick="showViewAndBookings()">Bandlashni ko‘rish</button>`}
    </article>
  `).join("");
}

function renderBookings() {
  const list = document.getElementById("bookingList");
  let bookings = state.bookings;
  if (currentUser && currentUser.role === "student") {
    bookings = bookings.filter(booking => booking.studentId === currentUser.id);
  }

  list.innerHTML = bookings.length ? bookings.map(booking => {
    const equipment = EQUIPMENT.find(item => item.id === booking.equipmentId);
    const actions = state.currentRole === "lab" && booking.status === "pending"
      ? `<div class="booking-actions">
          <button onclick="decideBooking('${booking.id}', 'approved')">Tasdiqlash</button>
          <button class="secondary" onclick="decideBooking('${booking.id}', 'rejected')">Rad etish</button>
        </div>`
      : currentUser && currentUser.role === "student" && booking.status !== "rejected"
        ? `<button class="secondary" onclick="cancelBooking('${booking.id}')">Bekor qilish</button>`
      : "";
    const label = { pending: "Kutilmoqda", approved: "Tasdiqlangan", rejected: "Rad etilgan" }[booking.status];
    return `<article class="booking">
      <div>
        <strong>${equipment.name}</strong>
        <p>${booking.date}, ${booking.startTime}–${booking.endTime}</p>
        <span class="status ${booking.status}">${label}</span>
      </div>
      ${actions}
    </article>`;
  }).join("") : `<div class="card" style="padding:24px">Bandlashlar topilmadi.</div>`;

  document.querySelector("#bookingTab").textContent = "Bandlashlar";
}

function renderReport() {
  const report = state.report || {
    counts: { total: 0, pending: 0, approved: 0, rejected: 0 },
    equipment: []
  };
  const counts = report.counts;

  document.getElementById("reportStats").innerHTML = `
    <article><span>Jami</span><strong>${counts.total}</strong></article>
    <article><span>Kutilmoqda</span><strong>${counts.pending}</strong></article>
    <article><span>Tasdiqlangan</span><strong>${counts.approved}</strong></article>
    <article><span>Rad etilgan</span><strong>${counts.rejected}</strong></article>`;

  document.getElementById("equipmentReport").innerHTML = report.equipment.map(equipment => {
    return `<article class="report-row">
      <div><strong>${equipment.name}</strong><p>${equipment.room}</p></div>
      <div class="report-values"><span>Jami: ${equipment.total}</span><span>Tasdiqlangan: ${equipment.approved}</span></div>
    </article>`;
  }).join("");
}

function renderCertificate() {
  if (!currentUser || currentUser.role !== "student") {
    document.getElementById("certificateStatus").innerHTML = `<span class="status active">Faqat talaba uchun mavjud</span>`;
    document.getElementById("certificateActions").innerHTML = "";
    return;
  }

  const certificate = state.certificates[currentUser.id];
  const valid = isCertificateValid(currentUser.id);
  const certificateStatus = !certificate
    ? "Tasdiq kutilmoqda"
    : valid ? "Faol" : "Muddati tugagan";
  document.getElementById("certificateStatus").innerHTML = `
    <span class="status ${valid ? "available" : "expired"}">${certificateStatus}</span>
    <p style="margin:8px 0 0">Amal qilish muddati: ${certificate ? certificate.expiryDate : "Sertifikat mavjud emas"}</p>`;
  document.getElementById("certificateActions").textContent = valid
    ? "Instruktaj qaydi faol."
    : "Bandlash uchun xavfsizlik instruktajidan o‘tib, Laborant tasdig‘ini oling.";
}

function renderInstructionCertificates() {
  const select = document.getElementById("instructionStudent");
  const selectedStudentId = select.value;
  while (select.options.length) select.remove(0);
  select.add(new Option("Talabani tanlang", ""));
  state.students.forEach(student => select.add(new Option(`${student.name} (${student.email})`, student.id)));
  select.value = selectedStudentId;

  const student = state.students.find(item => item.id === select.value);
  const certificate = student && student.certificate;
  const active = Boolean(certificate && certificate.completed && certificate.expiryDate >= utcTodayISO());
  document.getElementById("instructionCertificateStatus").textContent = student
    ? certificate
      ? `${active ? "Faol" : "Muddati tugagan"} — amal qilish muddati: ${certificate.expiryDate}`
      : "Instruktaj qaydi mavjud emas."
    : "Talabani tanlang.";
  document.getElementById("issueInstructionCertificate").disabled = !student;
}

function openBooking(equipmentId) {
  if (!canBookEquipment()) {
    showToast("ABAC rad etdi: xavfsizlik sertifikati faol emas.");
    return;
  }
  document.getElementById("equipmentId").value = equipmentId;
  document.getElementById("bookingDate").value = todayISO();
  document.getElementById("bookingDate").min = todayISO();
  document.getElementById("bookingDialog").showModal();
}

async function decideBooking(id, decision) {
  try {
    const result = await requestApi(`/api/bookings/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ decision })
    });
    state.bookings = state.bookings.map(booking =>
      booking.id === result.booking.id ? result.booking : booking
    );
    renderBookings();
    showToast(decision === "approved" ? "Bandlash tasdiqlandi." : "Bandlash rad etildi.");
  } catch (error) {
    showToast(error.message);
  }
}

async function cancelBooking(id) {
  try {
    await requestApi(`/api/bookings/${encodeURIComponent(id)}`, { method: "DELETE" });
    state.bookings = state.bookings.filter(booking => booking.id !== id);
    renderBookings();
    showToast("Bandlash bekor qilindi.");
  } catch (error) {
    showToast(error.message);
  }
}

function hasBookingConflict(equipmentId, date, startTime, endTime) {
  return state.bookings.some(booking =>
    booking.equipmentId === equipmentId &&
    booking.date === date &&
    booking.status !== "rejected" &&
    startTime < booking.endTime &&
    endTime > booking.startTime
  );
}

window.showViewAndBookings = function () {
  setView("bookings");
};

async function enterApp(user) {
  window.clearTimeout(certificateExpiryTimer);
  certificateExpiryTimer = null;
  currentUser = user;
  state.currentRole = user.role;
  state.bookings = [];
  state.certificates = {};
  state.report = null;
  state.students = [];
  document.getElementById("loginView").hidden = true;
  document.getElementById("appView").hidden = false;
  document.getElementById("logoutButton").hidden = false;
  document.getElementById("sessionName").textContent = `${user.name} · ${ROLE_LABELS[user.role]}`;
  document.getElementById("certificateTab").hidden = user.role !== "student";
  document.getElementById("instructionsTab").hidden = user.role !== "lab";
  document.getElementById("reportTab").hidden = user.role !== "chair";
  document.getElementById("bookingTab").hidden = false;
  try {
    const [bookingResult, certificateResult, reportResult, studentsResult] = await Promise.all([
      requestApi("/api/bookings"),
      user.role === "student"
        ? requestApi("/api/certificates/me")
        : Promise.resolve(null),
      user.role === "chair"
        ? requestApi("/api/reports/bookings")
        : Promise.resolve(null),
      user.role === "lab"
        ? requestApi("/api/students")
        : Promise.resolve(null)
    ]);
    state.bookings = bookingResult.bookings;
    if (certificateResult) state.certificates[user.id] = certificateResult.certificate;
    state.report = reportResult;
    if (studentsResult) state.students = studentsResult.students;
  } catch (error) {
    showToast(`Ma’lumotlarni yuklab bo‘lmadi: ${error.message}`);
  }
  scheduleCertificateExpiryRefresh();
  updateTotpSettings(user);
  setView("equipment");
}

async function requestApi(path, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      ...options,
      headers: { "Content-Type": "application/json", ...options.headers },
      credentials: "same-origin"
    });
  } catch {
    throw new Error("Ilova serveriga ulanib bo‘lmadi. Loyiha papkasida `npm start` ishga tushirib, http://localhost:3000 manzilini oching.");
  }

  if (!(response.headers.get("content-type") || "").includes("application/json")) {
    if (response.status === 404) {
      throw new Error("API topilmadi. Ilovani VS Code Live Server bilan emas, loyiha papkasida `npm start` orqali ishga tushirib, http://localhost:3000 manzilini oching.");
    }
    throw new Error(`Server JSON o‘rniga boshqa javob qaytardi (HTTP ${response.status}). Server sozlamalarini tekshiring.`);
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("Server JSON javobi noto‘g‘ri formatda. Server loglarini tekshiring.");
  }
  if (!response.ok) {
    const error = new Error(result.error || "So‘rov bajarilmadi.");
    error.requiresTotp = Boolean(result.requiresTotp);
    throw error;
  }
  return result;
}

async function refreshReport() {
  const result = await requestApi("/api/reports/bookings");
  state.report = result;
}

function showAuthError(message) {
  document.getElementById("authMessage").textContent = message;
}

function showAuthMode(mode) {
  document.getElementById("loginForm").hidden = mode !== "login";
  document.getElementById("registerForm").hidden = mode !== "register";
  document.getElementById("passwordResetRequestForm").hidden = mode !== "requestReset";
  document.getElementById("passwordResetForm").hidden = mode !== "reset";
  document.getElementById("totpLoginForm").hidden = mode !== "totpLogin";
  const restrictedMode = mode === "requestReset" || mode === "reset" || mode === "totpLogin";
  document.querySelector(".auth-switch").hidden = restrictedMode;
  document.querySelector(".oauth-divider").hidden = restrictedMode;
  document.querySelector(".google-button").hidden = restrictedMode;
  document.getElementById("showLogin").classList.toggle("active", mode === "login");
  document.getElementById("showRegister").classList.toggle("active", mode === "register");
  showAuthError("");
}

function updateTotpSettings(user) {
  document.getElementById("totpStatus").textContent = user.totpEnabled
    ? "TOTP yoqilgan. Tizimga kirishda parol bilan birga authenticator kodi ham so‘raladi."
    : "TOTP o‘chirilgan.";
  document.getElementById("totpSetupForm").hidden = user.totpEnabled;
  document.getElementById("totpDisableForm").hidden = !user.totpEnabled;
  document.getElementById("totpEnrollment").hidden = true;
  document.getElementById("totpSecret").textContent = "";
  document.getElementById("totpUri").textContent = "";
  document.getElementById("securityMessage").textContent = "";
}

function showSecurityMessage(message) {
  document.getElementById("securityMessage").textContent = message;
}

document.getElementById("showLogin").addEventListener("click", () => {
  showAuthMode("login");
});

document.getElementById("showRegister").addEventListener("click", () => {
  showAuthMode("register");
});

document.getElementById("forgotPasswordButton").addEventListener("click", () => {
  showAuthMode("requestReset");
});

document.querySelectorAll(".backToLogin").forEach(button => {
  button.addEventListener("click", () => showAuthMode("login"));
});

document.getElementById("loginForm").addEventListener("submit", async event => {
  event.preventDefault();
  const submittedForm = event.currentTarget;
  const form = new FormData(submittedForm);
  try {
    const result = await requestApi("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        email: form.get("email"),
        password: form.get("password"),
        totpCode: form.get("totpCode")
      })
    });
    submittedForm.reset();
    document.getElementById("totpField").hidden = true;
    document.querySelector("#totpField input").disabled = true;
    document.querySelector("#totpField input").required = false;
    showAuthError("");
    await enterApp(result.user);
  } catch (error) {
    if (error.requiresTotp) {
      const field = document.getElementById("totpField");
      field.hidden = false;
      field.querySelector("input").disabled = false;
      field.querySelector("input").required = true;
      field.querySelector("input").focus();
    }
    showAuthError(error.message);
  }
});

document.getElementById("registerForm").addEventListener("submit", async event => {
  event.preventDefault();
  const submittedForm = event.currentTarget;
  const form = new FormData(submittedForm);
  try {
    const result = await requestApi("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        name: form.get("name"),
        email: form.get("email"),
        password: form.get("password")
      })
    });
    submittedForm.reset();
    showAuthError("");
    await enterApp(result.user);
  } catch (error) {
    showAuthError(error.message);
  }
});

document.getElementById("passwordResetRequestForm").addEventListener("submit", async event => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  try {
    const result = await requestApi("/api/auth/password-reset/request", {
      method: "POST",
      body: JSON.stringify({ email: form.get("email") })
    });
    showAuthError(result.message);
  } catch (error) {
    showAuthError(error.message);
  }
});

document.getElementById("passwordResetForm").addEventListener("submit", async event => {
  event.preventDefault();
  const submittedForm = event.currentTarget;
  const form = new FormData(submittedForm);
  try {
    const result = await requestApi("/api/auth/password-reset/confirm", {
      method: "POST",
      body: JSON.stringify({ token: form.get("token"), password: form.get("password") })
    });
    submittedForm.reset();
    window.history.replaceState(null, "", window.location.pathname);
    showAuthMode("login");
    showAuthError(result.message);
  } catch (error) {
    showAuthError(error.message);
  }
});

document.getElementById("totpLoginForm").addEventListener("submit", async event => {
  event.preventDefault();
  const submittedForm = event.currentTarget;
  const form = new FormData(submittedForm);
  try {
    const result = await requestApi("/api/auth/totp/google-confirm", {
      method: "POST",
      body: JSON.stringify({ code: form.get("code") })
    });
    submittedForm.reset();
    window.history.replaceState(null, "", window.location.pathname);
    await enterApp(result.user);
  } catch (error) {
    showAuthError(error.message);
  }
});

document.getElementById("totpSetupForm").addEventListener("submit", async event => {
  event.preventDefault();
  const submittedForm = event.currentTarget;
  const form = new FormData(submittedForm);
  try {
    const result = await requestApi("/api/auth/totp/setup", {
      method: "POST",
      body: JSON.stringify({ password: form.get("password") })
    });
    submittedForm.reset();
    submittedForm.hidden = true;
    document.getElementById("totpSecret").textContent = result.secret;
    document.getElementById("totpUri").textContent = result.otpauthUrl;
    document.getElementById("totpEnrollment").hidden = false;
    showSecurityMessage("Authenticator ilovasiga kalitni qo‘shing, keyin undan olingan kodni kiriting.");
  } catch (error) {
    showSecurityMessage(error.message);
  }
});

document.getElementById("totpConfirmForm").addEventListener("submit", async event => {
  event.preventDefault();
  const submittedForm = event.currentTarget;
  const form = new FormData(submittedForm);
  try {
    const result = await requestApi("/api/auth/totp/confirm", {
      method: "POST",
      body: JSON.stringify({ code: form.get("code") })
    });
    currentUser = result.user;
    submittedForm.reset();
    updateTotpSettings(currentUser);
    showSecurityMessage("Ikki bosqichli tasdiqlash yoqildi.");
  } catch (error) {
    showSecurityMessage(error.message);
  }
});

document.getElementById("totpDisableForm").addEventListener("submit", async event => {
  event.preventDefault();
  const submittedForm = event.currentTarget;
  const form = new FormData(submittedForm);
  try {
    const result = await requestApi("/api/auth/totp/disable", {
      method: "POST",
      body: JSON.stringify({ password: form.get("password"), code: form.get("code") })
    });
    currentUser = result.user;
    submittedForm.reset();
    updateTotpSettings(currentUser);
    showSecurityMessage("Ikki bosqichli tasdiqlash o‘chirildi.");
  } catch (error) {
    showSecurityMessage(error.message);
  }
});

document.getElementById("logoutButton").addEventListener("click", async () => {
  try {
    await requestApi("/api/auth/logout", { method: "POST", body: "{}" });
  } catch (error) {
    showToast(error.message);
    return;
  }
  currentUser = null;
  window.clearTimeout(certificateExpiryTimer);
  certificateExpiryTimer = null;
  state.currentRole = null;
  state.bookings = [];
  state.certificates = {};
  state.report = null;
  state.students = [];
  document.getElementById("appView").hidden = true;
  document.getElementById("loginView").hidden = false;
  document.getElementById("logoutButton").hidden = true;
  document.getElementById("sessionName").textContent = "Tizimga kirish";
  document.getElementById("totpSecret").textContent = "";
  document.getElementById("totpUri").textContent = "";
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshCertificateAccess();
});

document.querySelectorAll(".tabs .tab").forEach(tab => {
  tab.addEventListener("click", () => setView(tab.dataset.view));
});

document.getElementById("cancelBooking").addEventListener("click", () => {
  document.getElementById("bookingDialog").close();
});

document.getElementById("instructionStudent").addEventListener("change", renderInstructionCertificates);

document.getElementById("instructionCertificateForm").addEventListener("submit", async event => {
  event.preventDefault();
  const studentId = document.getElementById("instructionStudent").value;
  if (!studentId) return;
  try {
    const result = await requestApi(
      `/api/students/${encodeURIComponent(studentId)}/instruction-certificate`,
      { method: "POST", body: JSON.stringify({ completed: true }) }
    );
    const student = state.students.find(item => item.id === studentId);
    if (student) student.certificate = result.certificate;
    renderInstructionCertificates();
    showToast("Instruktaj tasdiqlandi; sertifikat bir yilga berildi.");
  } catch (error) {
    showToast(error.message);
  }
});

document.getElementById("bookingForm").addEventListener("submit", async event => {
  event.preventDefault();
  if (!canBookEquipment()) {
    document.getElementById("bookingDialog").close();
    showToast("ABAC rad etdi: xavfsizlik sertifikati faol emas.");
    return;
  }

  const date = document.getElementById("bookingDate").value;
  const startTime = document.getElementById("startTime").value;
  const endTime = document.getElementById("endTime").value;
  if (!date || !startTime || !endTime || endTime <= startTime) {
    showToast("Sana va vaqtlarni to‘g‘ri kiriting.");
    return;
  }
  if (date < todayISO()) {
    showToast("O‘tgan sanaga bandlash amalga oshirilmaydi.");
    return;
  }

  const equipmentId = document.getElementById("equipmentId").value;
  if (hasBookingConflict(equipmentId, date, startTime, endTime)) {
    showToast("Bu jihoz tanlangan vaqtda band.");
    return;
  }

  try {
    const result = await requestApi("/api/bookings", {
      method: "POST",
      body: JSON.stringify({ equipmentId, date, startTime, endTime })
    });
    state.bookings.push(result.booking);
    document.getElementById("bookingDialog").close();
    event.target.reset();
    renderBookings();
    showToast("Laborant tasdig‘i uchun so‘rov yuborildi.");
  } catch (error) {
    showToast(error.message);
  }
});

const authError = new URLSearchParams(window.location.search).get("authError");
const resetToken = new URLSearchParams(window.location.search).get("resetToken");
const totpLogin = new URLSearchParams(window.location.search).get("totpLogin");
if (resetToken) {
  document.querySelector('#passwordResetForm input[name="token"]').value = resetToken;
  showAuthMode("reset");
} else if (totpLogin === "1") {
  showAuthMode("totpLogin");
}
if (authError) {
  showAuthError(authError);
  window.history.replaceState(null, "", window.location.pathname);
}

requestApi("/api/auth/me")
  .then(async result => {
    if (result.user && !resetToken && totpLogin !== "1") await enterApp(result.user);
  })
  .catch(error => showAuthError(`Server bilan bog‘lanib bo‘lmadi: ${error.message}`));
