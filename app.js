const USERS = {
  student: { id: "S-2402-21", name: "Sardor Jonimqulov", role: "Talaba" },
  lab: { id: "LAB-01", name: "Dilnoza Karimova", role: "Laborant" },
  chair: { id: "CH-01", name: "Otabek Raimov", role: "Kafedra mudiri" }
};

const EQUIPMENT = [
  { id: "oscilloscope", name: "Osiloskop Rigol DS1054Z", room: "Axborot texnologiyalari lab. 204", status: "available" },
  { id: "3d-printer", name: "3D-printer Ultimaker 3", room: "Sanoat texnologiyalari lab. 112", status: "available" },
  { id: "microscope", name: "Elektron mikroskop Lab-500", room: "Biologiya lab. 305", status: "active" }
];

const STORAGE_KEY = "labBookingSystem";

function todayISO() {
  const date = new Date();
  const offset = date.getTimezoneOffset();
  return new Date(date.getTime() - offset * 60000).toISOString().slice(0, 10);
}

function createDefaultState() {
  return {
    currentRole: null,
    certificates: {
      "S-2402-21": { completed: true, expiryDate: "2027-06-30" }
    },
    bookings: [
      { id: 1, studentId: "S-2402-21", equipmentId: "microscope", date: todayISO(), startTime: "10:00", endTime: "11:30", status: "approved" }
    ]
  };
}

function loadState() {
  const saved = localStorage.getItem(STORAGE_KEY);
  if (!saved) return createDefaultState();
  try {
    return { ...createDefaultState(), ...JSON.parse(saved) };
  } catch {
    return createDefaultState();
  }
}

let state = loadState();

function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}

function isCertificateValid(studentId, now = todayISO()) {
  const certificate = state.certificates[studentId];
  return Boolean(certificate && certificate.completed && certificate.expiryDate >= now);
}

function canBookEquipment() {
  if (!state.currentRole || state.currentRole !== "student") return false;
  return isCertificateValid(USERS.student.id);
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
  if (name === "report") renderReport();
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
  if (state.currentRole === "student") {
    bookings = bookings.filter(booking => booking.studentId === USERS.student.id);
  }

  list.innerHTML = bookings.length ? bookings.map(booking => {
    const equipment = EQUIPMENT.find(item => item.id === booking.equipmentId);
    const actions = state.currentRole === "lab" && booking.status === "pending"
      ? `<div class="booking-actions">
          <button onclick="decideBooking(${booking.id}, 'approved')">Tasdiqlash</button>
          <button class="secondary" onclick="decideBooking(${booking.id}, 'rejected')">Rad etish</button>
        </div>`
      : state.currentRole === "student" && booking.status !== "rejected"
        ? `<button class="secondary" onclick="cancelBooking(${booking.id})">Bekor qilish</button>`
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
  const counts = {
    total: state.bookings.length,
    pending: state.bookings.filter(booking => booking.status === "pending").length,
    approved: state.bookings.filter(booking => booking.status === "approved").length,
    rejected: state.bookings.filter(booking => booking.status === "rejected").length
  };

  document.getElementById("reportStats").innerHTML = `
    <article><span>Jami</span><strong>${counts.total}</strong></article>
    <article><span>Kutilmoqda</span><strong>${counts.pending}</strong></article>
    <article><span>Tasdiqlangan</span><strong>${counts.approved}</strong></article>
    <article><span>Rad etilgan</span><strong>${counts.rejected}</strong></article>`;

  document.getElementById("equipmentReport").innerHTML = EQUIPMENT.map(equipment => {
    const bookings = state.bookings.filter(booking => booking.equipmentId === equipment.id);
    const approved = bookings.filter(booking => booking.status === "approved").length;
    return `<article class="report-row">
      <div><strong>${equipment.name}</strong><p>${equipment.room}</p></div>
      <div class="report-values"><span>Jami: ${bookings.length}</span><span>Tasdiqlangan: ${approved}</span></div>
    </article>`;
  }).join("");
}

function renderCertificate() {
  if (state.currentRole !== "student") {
    document.getElementById("certificateStatus").innerHTML = `<span class="status active">Faqat talaba uchun mavjud</span>`;
    document.getElementById("certificateActions").innerHTML = "";
    return;
  }

  const certificate = state.certificates[USERS.student.id];
  const valid = isCertificateValid(USERS.student.id);
  document.getElementById("certificateStatus").innerHTML = `
    <span class="status ${valid ? "available" : "expired"}">${valid ? "Faol" : "Muddati tugagan"}</span>
    <p style="margin:8px 0 0">Amal qilish muddati: ${certificate.expiryDate}</p>`;
  document.getElementById("certificateActions").innerHTML = valid
    ? ""
    : `<button onclick="renewCertificate()">Sertifikatni yangilash</button>`;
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

function decideBooking(id, decision) {
  const booking = state.bookings.find(item => item.id === id);
  if (!booking) return;
  booking.status = decision;
  saveState();
  renderBookings();
  showToast(decision === "approved" ? "Bandlash tasdiqlandi." : "Bandlash rad etildi.");
}

function cancelBooking(id) {
  const booking = state.bookings.find(item => item.id === id);
  if (!booking || booking.studentId !== USERS.student.id) return;
  state.bookings = state.bookings.filter(item => item.id !== id);
  saveState();
  renderBookings();
  showToast("Bandlash bekor qilindi.");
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

function renewCertificate() {
  const next = new Date();
  next.setFullYear(next.getFullYear() + 1);
  state.certificates[USERS.student.id] = {
    completed: true,
    expiryDate: next.toISOString().slice(0, 10)
  };
  saveState();
  renderCertificate();
  renderEquipment();
  showToast("Sertifikat avtomatik yangilandi.");
}

window.showViewAndBookings = function () {
  setView("bookings");
};

function login(role) {
  state.currentRole = role;
  saveState();
  document.getElementById("loginView").hidden = true;
  document.getElementById("appView").hidden = false;
  document.getElementById("logoutButton").hidden = false;
  document.getElementById("sessionName").textContent = `${USERS[role].name} · ${USERS[role].role}`;
  document.getElementById("certificateTab").hidden = role !== "student";
  document.getElementById("reportTab").hidden = role !== "chair";
  document.getElementById("bookingTab").hidden = false;
  setView("equipment");
}

document.getElementById("loginButton").addEventListener("click", () => {
  login(document.getElementById("roleSelect").value);
});

document.getElementById("logoutButton").addEventListener("click", () => {
  state.currentRole = null;
  saveState();
  document.getElementById("appView").hidden = true;
  document.getElementById("loginView").hidden = false;
  document.getElementById("logoutButton").hidden = true;
  document.getElementById("sessionName").textContent = "Tizimga kirish";
});

document.querySelectorAll(".tab").forEach(tab => {
  tab.addEventListener("click", () => setView(tab.dataset.view));
});

document.getElementById("cancelBooking").addEventListener("click", () => {
  document.getElementById("bookingDialog").close();
});

document.getElementById("bookingForm").addEventListener("submit", event => {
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
    document.getElementById("bookingDialog").close();
    showToast("Bu jihoz tanlangan vaqtda band.");
    return;
  }

  state.bookings.push({
    id: Date.now(),
    studentId: USERS.student.id,
    equipmentId,
    date,
    startTime,
    endTime,
    status: "pending"
  });
  saveState();
  document.getElementById("bookingDialog").close();
  event.target.reset();
  renderBookings();
  showToast("Laborant tasdig‘i uchun so‘rov yuborildi.");
});
