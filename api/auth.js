/**
 * =========================================================
 * VERCEL SERVERLESS FUNCTION - AUTENTIKASI & USER (/api/auth)
 * Menggantikan verifyLogin, simpanDataUser, dan gantiPasswordUser
 * dengan membaca & menulis langsung ke node /users di Firebase.
 * =========================================================
 */

function getFirebaseConfig() {
  const rawUrl = process.env.FIREBASE_URL || "";
  const secret = process.env.FIREBASE_SECRET || "";
  if (!rawUrl || !secret) {
    throw new Error("Environment Variables FIREBASE_URL atau FIREBASE_SECRET belum diatur di Vercel.");
  }
  const baseUrl = rawUrl.endsWith("/") ? rawUrl : rawUrl + "/";
  return { baseUrl, secret };
}

async function fetchWithRetry(url, options, maxRetries = 2) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, options);
      if (res.ok || (res.status < 500 && res.status !== 429) || attempt === maxRetries) {
        return res;
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
      if (attempt === maxRetries) throw err;
    }
    await new Promise((r) => setTimeout(r, attempt === 0 ? 180 : 450));
  }
  throw lastErr || new Error("Gagal terhubung ke Firebase.");
}

/**
 * Mengambil daftar user dari node /users di Firebase.
 */
async function getUsersFromFirebase(baseUrl, secret) {
  const url = `${baseUrl}users.json?auth=${encodeURIComponent(secret)}`;
  const res = await fetchWithRetry(url, { method: "GET" });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Gagal membaca daftar user (HTTP ${res.status}): ${text}`);
  }
  const raw = text ? JSON.parse(text) : null;
  if (!raw) return [];
  const arr = Array.isArray(raw) ? raw : Object.values(raw);
  return arr.filter((item) => item !== null && Array.isArray(item));
}

/**
 * Mengambil pengaturan aplikasi dari node /settings di Firebase (untuk cek Mode Maintenance).
 */
async function getSettingsFromFirebase(baseUrl, secret) {
  try {
    const url = `${baseUrl}settings.json?auth=${encodeURIComponent(secret)}`;
    const res = await fetchWithRetry(url, { method: "GET" });
    if (!res.ok) return {};
    const text = await res.text();
    const parsed = text ? JSON.parse(text) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (err) {
    return {};
  }
}

async function fetchNodeJson(baseUrl, secret, nodePath) {
  const clean = String(nodePath || "").replace(/^\/+|\/+$/g, "");
  const url = `${baseUrl}${clean}.json?auth=${encodeURIComponent(secret)}`;
  const res = await fetchWithRetry(url, { method: "GET" });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Gagal membaca Firebase (${clean || "/"}, HTTP ${res.status}): ${text}`);
  }
  const trimmed = (text || "").trim();
  if (!trimmed || trimmed === "null") return null;
  return JSON.parse(trimmed);
}

function getLogoSignature(logoStr) {
  if (!logoStr || typeof logoStr !== "string" || logoStr.length < 50) return "";
  return `${logoStr.length}_${logoStr.slice(0, 24)}_${logoStr.slice(-24)}`;
}

function toArraySafe(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.filter((x) => x !== null && x !== undefined);
  if (typeof raw === "object") return Object.values(raw).filter((x) => x !== null && x !== undefined);
  return [];
}

function normalizeKeyedRows(raw, getId) {
  if (!raw) return [];
  const map = new Map();
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i++) {
      const row = raw[i];
      if (!Array.isArray(row)) continue;
      const id = getId(row);
      if (id) map.set(id, row);
    }
    return Array.from(map.values());
  }
  if (typeof raw === "object") {
    const keys = Object.keys(raw);
    const numericKeys = [];
    const stringKeys = [];
    for (let i = 0; i < keys.length; i++) {
      if (/^\d+$/.test(keys[i])) numericKeys.push(keys[i]);
      else stringKeys.push(keys[i]);
    }
    numericKeys.sort((a, b) => Number(a) - Number(b));
    for (let i = 0; i < numericKeys.length; i++) {
      const row = raw[numericKeys[i]];
      if (!Array.isArray(row)) continue;
      const id = getId(row);
      if (id) map.set(id, row);
    }
    for (let i = 0; i < stringKeys.length; i++) {
      const row = raw[stringKeys[i]];
      if (!Array.isArray(row)) continue;
      const id = getId(row);
      if (id) map.set(id, row);
    }
    return Array.from(map.values());
  }
  return [];
}

function makePeriodKey(tahunAjaran, semester) {
  const taRaw = String(tahunAjaran || "default").trim();
  const smtRaw = String(semester || "Ganjil").trim();
  const cleanTa = taRaw.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "default";
  const cleanSmt = smtRaw.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "Ganjil";
  return `${cleanTa}_${cleanSmt}`;
}

function isLegacyPeriodActive(settings, activePeriod) {
  const set = settings && typeof settings === "object" ? settings : {};
  const legacyOwner = String(set["Periode_Legacy_Nilai"] || "").trim();
  if (legacyOwner) return legacyOwner === activePeriod;
  const smt = String(set["Semester"] || "Ganjil").trim().toLowerCase();
  return smt === "ganjil";
}

function resolvePeriodRows(legacyRaw, periodRaw, legacyActive, getId) {
  const map = new Map();
  if (legacyActive && legacyRaw) {
    const legacyList = normalizeKeyedRows(legacyRaw, getId);
    for (let i = 0; i < legacyList.length; i++) {
      const id = getId(legacyList[i]);
      if (id) map.set(id, legacyList[i]);
    }
  }
  if (periodRaw) {
    const periodList = normalizeKeyedRows(periodRaw, getId);
    for (let i = 0; i < periodList.length; i++) {
      const id = getId(periodList[i]);
      if (id) map.set(id, periodList[i]);
    }
  }
  return Array.from(map.values());
}

/**
 * Mengambil data awal pasca-login langsung dalam 1 request login (memangkas 2 roundtrip server!).
 */
async function buildBootstrapData(baseUrl, secret, users, rawSettings, role, username, logoSig) {
  const settings = Object.assign({}, rawSettings || {});
  if (logoSig && settings["Logo Sekolah"] && getLogoSignature(settings["Logo Sekolah"]) === logoSig) {
    settings["Logo Sekolah"] = "__CACHED__";
  }

  const activePeriod = makePeriodKey(settings["Tahun Ajaran"], settings["Semester"]);
  const legacyActive = isLegacyPeriodActive(settings, activePeriod);
  const isGuru = role === "Guru";

  const jobs = {
    siswa: fetchNodeJson(baseUrl, secret, "siswa"),
    mapel: fetchNodeJson(baseUrl, secret, "mapel"),
    kelas: fetchNodeJson(baseUrl, secret, "kelas"),
    penugasan: fetchNodeJson(baseUrl, secret, "penugasan"),
    periodNilai: fetchNodeJson(baseUrl, secret, `nilai_periode/${activePeriod}`)
  };
  if (!isGuru) jobs.periodPresensi = fetchNodeJson(baseUrl, secret, `presensi_periode/${activePeriod}`);
  if (legacyActive) {
    jobs.legacyNilai = fetchNodeJson(baseUrl, secret, "nilai");
    if (!isGuru) jobs.legacyPresensi = fetchNodeJson(baseUrl, secret, "presensi");
  }

  const keys = Object.keys(jobs);
  const vals = await Promise.all(keys.map((k) => jobs[k]));
  const fetched = {};
  for (let i = 0; i < keys.length; i++) fetched[keys[i]] = vals[i];

  const allSiswa = toArraySafe(fetched.siswa).filter(Array.isArray);
  const allMapel = toArraySafe(fetched.mapel).filter(Array.isArray);
  const allKelas = toArraySafe(fetched.kelas);
  const allPenugasan = toArraySafe(fetched.penugasan).filter(Array.isArray);
  const allNilai = resolvePeriodRows(
    legacyActive ? fetched.legacyNilai : null,
    fetched.periodNilai,
    legacyActive,
    (r) => (r[1] != null && r[3] != null ? `${r[1]}_${r[3]}` : String(r[0] || ""))
  );
  const allPresensi = isGuru
    ? []
    : resolvePeriodRows(
        legacyActive ? fetched.legacyPresensi : null,
        fetched.periodPresensi,
        legacyActive,
        (r) => (r[0] != null ? String(r[0]) : "")
      );

  let manualClasses = [];
  try {
    if (settings["Daftar_Kelas_Manual"]) manualClasses = JSON.parse(settings["Daftar_Kelas_Manual"]);
  } catch (e) {}
  const counts = {
    siswa: allSiswa.length,
    kelas: new Set([...allKelas, ...manualClasses]).size,
    mapel: allMapel.length
  };

  if (role === "Guru" && username) {
    const uStr = String(username);
    const myTasks = allPenugasan.filter((p) => String(p[0]) === uStr && p[1] !== "WALI_KELAS");
    const myClasses = new Set(myTasks.map((p) => String(p[2])));
    const myMapels = new Set(myTasks.map((p) => String(p[1])));
    const myPairs = new Set(myTasks.map((p) => `${p[2]}||${p[1]}`));
    const filteredPenugasan = allPenugasan.filter(
      (p) => (String(p[0]) === uStr && p[1] !== "WALI_KELAS") || (p[1] === "WALI_KELAS" && myClasses.has(String(p[2])))
    );
    const safeUsers = users.map((u) => ["", u[1] || "", "", u[3] || "", u[4] || "", ""]);
    const filteredSiswa = allSiswa.filter((s) => myClasses.has(String(s[2])));
    const mySiswaNis = new Set(filteredSiswa.map((s) => String(s[0])));
    const filteredNilai = allNilai.filter(
      (n) => myPairs.has(`${n[2]}||${n[3]}`) || (mySiswaNis.has(String(n[1])) && myMapels.has(String(n[3])))
    );
    return {
      settings,
      users: safeUsers,
      siswa: filteredSiswa,
      mapel: allMapel,
      nilai: filteredNilai,
      kelas: allKelas,
      penugasan: filteredPenugasan,
      presensi: [],
      _counts: counts,
      _activePeriod: activePeriod
    };
  }

  if (role === "Wali Kelas" && username) {
    const uStr = String(username);
    const myClasses = new Set(
      allPenugasan.filter((p) => String(p[0]) === uStr && p[1] === "WALI_KELAS").map((p) => String(p[2]))
    );
    const safeUsers = users.map((u) => ["", u[1] || "", "", u[3] || "", u[4] || "", ""]);
    const filteredSiswa = allSiswa.filter((s) => myClasses.has(String(s[2])));
    const myNis = new Set(filteredSiswa.map((s) => String(s[0])));
    const filteredNilai = allNilai.filter((n) => myClasses.has(String(n[2])) || myNis.has(String(n[1])));
    const filteredPresensi = allPresensi.filter((p) => myNis.has(String(p[0])));
    const filteredPenugasan = allPenugasan.filter((p) => myClasses.has(String(p[2])));
    return {
      settings,
      users: safeUsers,
      siswa: filteredSiswa,
      mapel: allMapel,
      nilai: filteredNilai,
      kelas: allKelas,
      penugasan: filteredPenugasan,
      presensi: filteredPresensi,
      _counts: counts,
      _activePeriod: activePeriod
    };
  }

  return {
    settings,
    users,
    siswa: allSiswa,
    mapel: allMapel,
    nilai: allNilai,
    kelas: allKelas,
    penugasan: allPenugasan,
    presensi: allPresensi,
    _counts: counts,
    _activePeriod: activePeriod
  };
}

/**
 * Menyimpan daftar user terbaru ke node /users di Firebase.
 */
async function saveUsersToFirebase(baseUrl, secret, users) {
  const url = `${baseUrl}users.json?auth=${encodeURIComponent(secret)}`;
  const res = await fetchWithRetry(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(users)
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Gagal menyimpan daftar user (HTTP ${res.status}): ${text}`);
  }
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") {
    return res.status(405).json({ success: false, message: "Method tidak diizinkan." });
  }

  try {
    const { baseUrl, secret } = getFirebaseConfig();
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const action = body.action;

    // 0. WARMUP PING (menghilangkan cold-start Vercel saat user mengetik login)
    if (action === "ping") {
      return res.status(200).json({ success: true, warm: true, apiVersion: 4 });
    }

    // 1. VERIFIKASI LOGIN (1-RTT paralel super cepat langsung siap tampilkan Dashboard!)
    if (action === "login") {
      const username = String(body.username || "");
      const password = String(body.password || "");
      const useFastBoot = Boolean(body.fastBoot);

      let users = [];
      let settings = {};
      let prefetchedCore = null;

      if (useFastBoot) {
        // Ambil 6 node ringan inti dalam 1 batch paralel (T=0ms) tanpa mengunduh ribuan baris nilai di jalur kritis login!
        const [uList, setObj, rawSiswa, rawMapel, rawKelas, rawPenugasan] = await Promise.all([
          getUsersFromFirebase(baseUrl, secret),
          getSettingsFromFirebase(baseUrl, secret),
          fetchNodeJson(baseUrl, secret, "siswa").catch(() => null),
          fetchNodeJson(baseUrl, secret, "mapel").catch(() => null),
          fetchNodeJson(baseUrl, secret, "kelas").catch(() => null),
          fetchNodeJson(baseUrl, secret, "penugasan").catch(() => null)
        ]);
        users = uList;
        settings = setObj;
        prefetchedCore = { rawSiswa, rawMapel, rawKelas, rawPenugasan };
      } else {
        const [uList, setObj] = await Promise.all([
          getUsersFromFirebase(baseUrl, secret),
          getSettingsFromFirebase(baseUrl, secret)
        ]);
        users = uList;
        settings = setObj;
      }

      const found = users.find(
        (u) => String(u[1] || "") === username && String(u[2] || "") === password
      );

      if (found) {
        const role = String(found[3] || "");
        const isMaintenance =
          String((settings && settings["Mode Maintenance"]) || "").trim().toLowerCase() === "aktif";

        if (isMaintenance && role !== "Admin") {
          const customMsg = String((settings && settings["Pesan Maintenance"]) || "").trim();
          return res.status(200).json({
            success: false,
            maintenance: true,
            message:
              customMsg ||
              "Aplikasi E-Rapor Tengah Semester sedang dalam pemeliharaan sistem untuk peningkatan layanan. Mohon maaf atas ketidaknyamanannya, silakan coba kembali beberapa saat lagi."
          });
        }

        const responsePayload = {
          success: true,
          role: role,
          nama: String(found[4] || ""),
          maintenanceChecked: true,
          apiVersion: 4
        };

        if (useFastBoot && prefetchedCore) {
          const logoSig = String(body.logoSig || "");
          const safeSettings = Object.assign({}, settings || {});
          if (logoSig && safeSettings["Logo Sekolah"] && getLogoSignature(safeSettings["Logo Sekolah"]) === logoSig) {
            safeSettings["Logo Sekolah"] = "__CACHED__";
          }
          const activePeriod = makePeriodKey(safeSettings["Tahun Ajaran"], safeSettings["Semester"]);
          const legacyActive = isLegacyPeriodActive(safeSettings, activePeriod);
          const allSiswa = toArraySafe(prefetchedCore.rawSiswa).filter(Array.isArray);
          const allMapel = toArraySafe(prefetchedCore.rawMapel).filter(Array.isArray);
          const allKelas = toArraySafe(prefetchedCore.rawKelas);
          const allPenugasan = toArraySafe(prefetchedCore.rawPenugasan).filter(Array.isArray);

          let manualClasses = [];
          try {
            if (safeSettings["Daftar_Kelas_Manual"]) manualClasses = JSON.parse(safeSettings["Daftar_Kelas_Manual"]);
          } catch (e) {}
          const counts = {
            siswa: allSiswa.length,
            kelas: new Set([...allKelas, ...manualClasses]).size,
            mapel: allMapel.length
          };

          let projUsers = users;
          let projSiswa = allSiswa;
          let projPenugasan = allPenugasan;

          if (role === "Guru" && username) {
            const uStr = String(username);
            const myTasks = allPenugasan.filter((p) => String(p[0]) === uStr && p[1] !== "WALI_KELAS");
            const myClasses = new Set(myTasks.map((p) => String(p[2])));
            projPenugasan = allPenugasan.filter(
              (p) => (String(p[0]) === uStr && p[1] !== "WALI_KELAS") || (p[1] === "WALI_KELAS" && myClasses.has(String(p[2])))
            );
            projUsers = users.map((u) => ["", u[1] || "", "", u[3] || "", u[4] || "", ""]);
            projSiswa = allSiswa.filter((s) => myClasses.has(String(s[2])));
          } else if (role === "Wali Kelas" && username) {
            const uStr = String(username);
            const myClasses = new Set(
              allPenugasan.filter((p) => String(p[0]) === uStr && p[1] === "WALI_KELAS").map((p) => String(p[2]))
            );
            projUsers = users.map((u) => ["", u[1] || "", "", u[3] || "", u[4] || "", ""]);
            projSiswa = allSiswa.filter((s) => myClasses.has(String(s[2])));
            projPenugasan = allPenugasan.filter((p) => myClasses.has(String(p[2])));
          }

          responsePayload.initialData = {
            settings: safeSettings,
            users: projUsers,
            siswa: projSiswa,
            mapel: allMapel,
            nilai: [],
            kelas: allKelas,
            penugasan: projPenugasan,
            presensi: [],
            _counts: counts,
            _activePeriod: activePeriod,
            _legacyActive: legacyActive,
            _scoresDeferred: true
          };
        } else if (body.includeData) {
          try {
            responsePayload.initialData = await buildBootstrapData(
              baseUrl,
              secret,
              users,
              settings,
              role,
              username,
              String(body.logoSig || "")
            );
          } catch (bootErr) {
            // Jika bootstrap gagal, client otomatis fallback ke fetchDataAndInit()
          }
        }

        return res.status(200).json(responsePayload);
      }

      return res.status(200).json({
        success: false,
        message: "Username atau password salah!"
      });
    }

    let users = await getUsersFromFirebase(baseUrl, secret);

    // 2. TAMBAH / EDIT / HAPUS USER
    if (action === "simpanUser") {
      const userData = body.userData || {};
      let successMsg = "";

      if (userData.aksi === "hapus") {
        const beforeLen = users.length;
        users = users.filter((u) => String(u[1] || "") !== String(userData.username || ""));
        if (users.length === beforeLen) {
          return res.status(200).json({ success: false, message: "Pengguna tidak ditemukan!" });
        }
        successMsg = "Pengguna dihapus!";
      } else if (userData.aksi === "tambah") {
        const exists = users.some((u) => String(u[1] || "") === String(userData.username || ""));
        if (exists) {
          return res.status(200).json({ success: false, message: "Username sudah dipakai!" });
        }
        users.push([
          new Date().toISOString(),
          String(userData.username || ""),
          String(userData.password || ""),
          String(userData.role || "Guru"),
          String(userData.nama || ""),
          "-"
        ]);
        successMsg = "Pengguna berhasil ditambahkan!";
      } else if (userData.aksi === "edit") {
        const idx = users.findIndex((u) => String(u[1] || "") === String(userData.oldUsername || ""));
        if (idx === -1) {
          return res.status(200).json({ success: false, message: "Pengguna tidak ditemukan!" });
        }
        users[idx][1] = String(userData.username || "");
        users[idx][2] = String(userData.password || "");
        users[idx][3] = String(userData.role || "Guru");
        users[idx][4] = String(userData.nama || "");
        successMsg = "Pengguna diperbarui!";
      } else {
        return res.status(400).json({ success: false, message: "Aksi user tidak dikenal." });
      }

      await saveUsersToFirebase(baseUrl, secret, users);
      return res.status(200).json({
        success: true,
        message: successMsg,
        updatedUsers: users
      });
    }

    // 3. GANTI PASSWORD USER
    if (action === "gantiPassword") {
      const username = String(body.username || "");
      const oldPassword = String(body.oldPassword || "");
      const newPassword = String(body.newPassword || "");

      const idx = users.findIndex((u) => String(u[1] || "") === username);
      if (idx === -1) {
        return res.status(200).json({ success: false, message: "Akun tidak ditemukan!" });
      }
      if (String(users[idx][2] || "") !== oldPassword) {
        return res.status(200).json({ success: false, message: "Password lama tidak sesuai!" });
      }

      users[idx][2] = newPassword;
      await saveUsersToFirebase(baseUrl, secret, users);
      return res.status(200).json({
        success: true,
        message: "Password baru berhasil disimpan!"
      });
    }

    return res.status(400).json({ success: false, message: "Action tidak valid." });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Error server /api/auth: " + (err && err.message ? err.message : String(err))
    });
  }
};
