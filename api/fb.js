/**
 * =========================================================
 * VERCEL SERVERLESS FUNCTION - FIREBASE PROXY (/api/fb)
 * Menangani pembacaan (GET), penyimpanan penuh (PUT), dan
 * penyimpanan parsial atomik anti-bentrok (PATCH) ke Firebase
 * menggunakan Environment Variables agar FIREBASE_SECRET aman.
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

/**
 * Menormalkan koleksi array/objek/hybrid (indeks numerik lama + key atomik baru n_/p_).
 * Key non-numerik (hasil PATCH atomik) selalu diprioritaskan di atas indeks numerik lama.
 */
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
      const k = keys[i];
      if (/^\d+$/.test(k)) numericKeys.push(k);
      else stringKeys.push(k);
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

function getActivePeriodKey(settings) {
  const set = settings && typeof settings === "object" ? settings : {};
  return makePeriodKey(set["Tahun Ajaran"], set["Semester"]);
}

function isLegacyPeriodActive(settings, activePeriod) {
  const set = settings && typeof settings === "object" ? settings : {};
  const legacyOwner = String(set["Periode_Legacy_Nilai"] || "").trim();
  if (legacyOwner) {
    return legacyOwner === activePeriod;
  }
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

function projectDataForClient(rawData, role, username, logoSig) {
  const data = rawData && typeof rawData === "object" ? rawData : {};
  const settings = Object.assign({}, data.settings || {});

  if (logoSig && settings["Logo Sekolah"] && getLogoSignature(settings["Logo Sekolah"]) === logoSig) {
    settings["Logo Sekolah"] = "__CACHED__";
  }

  const activePeriod = getActivePeriodKey(settings);
  const legacyActive = isLegacyPeriodActive(settings, activePeriod);
  const periodNilaiRaw =
    data.nilai_periode && typeof data.nilai_periode === "object" ? data.nilai_periode[activePeriod] : null;
  const periodPresensiRaw =
    data.presensi_periode && typeof data.presensi_periode === "object" ? data.presensi_periode[activePeriod] : null;

  const allUsers = toArraySafe(data.users).filter(Array.isArray);
  const allSiswa = toArraySafe(data.siswa).filter(Array.isArray);
  const allMapel = toArraySafe(data.mapel).filter(Array.isArray);
  const allKelas = toArraySafe(data.kelas);
  const allPenugasan = toArraySafe(data.penugasan).filter(Array.isArray);
  const allNilai = resolvePeriodRows(
    data.nilai,
    periodNilaiRaw,
    legacyActive,
    (r) => (r[1] != null && r[3] != null ? `${r[1]}_${r[3]}` : String(r[0] || ""))
  );
  const allPresensi = resolvePeriodRows(
    data.presensi,
    periodPresensiRaw,
    legacyActive,
    (r) => (r[0] != null ? String(r[0]) : "")
  );

  let manualClasses = [];
  try {
    if (settings["Daftar_Kelas_Manual"]) manualClasses = JSON.parse(settings["Daftar_Kelas_Manual"]);
  } catch (e) {}
  const mergedKelasCount = new Set([...allKelas, ...manualClasses]).size;

  const counts = {
    siswa: allSiswa.length,
    kelas: mergedKelasCount,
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
    const safeUsers = allUsers.map((u) => ["", u[1] || "", "", u[3] || "", u[4] || "", ""]);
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
    const safeUsers = allUsers.map((u) => ["", u[1] || "", "", u[3] || "", u[4] || "", ""]);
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

  // Admin atau default: kembalikan seluruh data periode aktif dengan nilai & presensi sudah terdeduplikasi
  return {
    settings,
    users: allUsers,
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

/**
 * Mengambil hanya node Firebase yang dibutuhkan untuk periode aktif (tidak pernah mengunduh arsip semester lain).
 * Jika client mengirim periodHint yang cocok dengan settings terbaru, seluruh data selesai dalam 1 batch paralel!
 */
async function fetchActiveDatabaseParallel(baseUrl, secret, role, periodHint, legacyHint) {
  const isGuru = role === "Guru";
  const safeHint = String(periodHint || "").replace(/[^A-Za-z0-9_]/g, "");
  const wantLegacyPreload = legacyHint === "1" || !safeHint;

  const jobs = {
    settings: fetchNodeJson(baseUrl, secret, "settings"),
    users: fetchNodeJson(baseUrl, secret, "users"),
    siswa: fetchNodeJson(baseUrl, secret, "siswa"),
    mapel: fetchNodeJson(baseUrl, secret, "mapel"),
    kelas: fetchNodeJson(baseUrl, secret, "kelas"),
    penugasan: fetchNodeJson(baseUrl, secret, "penugasan")
  };
  if (safeHint) {
    jobs.periodNilai = fetchNodeJson(baseUrl, secret, `nilai_periode/${safeHint}`);
    if (!isGuru) jobs.periodPresensi = fetchNodeJson(baseUrl, secret, `presensi_periode/${safeHint}`);
  }
  if (wantLegacyPreload) {
    jobs.legacyNilai = fetchNodeJson(baseUrl, secret, "nilai");
    if (!isGuru) jobs.legacyPresensi = fetchNodeJson(baseUrl, secret, "presensi");
  }

  const keys = Object.keys(jobs);
  const vals = await Promise.all(keys.map((k) => jobs[k]));
  const fetched = {};
  for (let i = 0; i < keys.length; i++) fetched[keys[i]] = vals[i];

  const settings = fetched.settings && typeof fetched.settings === "object" ? fetched.settings : {};
  const activePeriod = getActivePeriodKey(settings);
  const legacyActive = isLegacyPeriodActive(settings, activePeriod);

  // Ambil node tambahan hanya jika periodHint kosong atau berbeda dari periode aktif terbaru
  const extraJobs = {};
  if (safeHint !== activePeriod) {
    extraJobs.periodNilai = fetchNodeJson(baseUrl, secret, `nilai_periode/${activePeriod}`);
    if (!isGuru) extraJobs.periodPresensi = fetchNodeJson(baseUrl, secret, `presensi_periode/${activePeriod}`);
  }
  if (legacyActive && !wantLegacyPreload) {
    extraJobs.legacyNilai = fetchNodeJson(baseUrl, secret, "nilai");
    if (!isGuru) extraJobs.legacyPresensi = fetchNodeJson(baseUrl, secret, "presensi");
  }
  const extraKeys = Object.keys(extraJobs);
  if (extraKeys.length > 0) {
    const extraVals = await Promise.all(extraKeys.map((k) => extraJobs[k]));
    for (let i = 0; i < extraKeys.length; i++) fetched[extraKeys[i]] = extraVals[i];
  }

  return {
    settings,
    users: fetched.users,
    siswa: fetched.siswa,
    mapel: fetched.mapel,
    kelas: fetched.kelas,
    penugasan: fetched.penugasan,
    nilai: legacyActive ? fetched.legacyNilai : null,
    presensi: legacyActive && !isGuru ? fetched.legacyPresensi : null,
    nilai_periode: { [activePeriod]: fetched.periodNilai || null },
    presensi_periode: { [activePeriod]: !isGuru ? (fetched.periodPresensi || null) : null }
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  try {
    const { baseUrl, secret } = getFirebaseConfig();

    // 1. MEMBACA DATA (GET)
    if (req.method === "GET") {
      const cleanPath = String(req.query.path || "").replace(/^\/+|\/+$/g, "");
      const role = String(req.query.role || "");
      const username = String(req.query.username || "");
      const logoSig = String(req.query.logoSig || "");
      const periodHint = String(req.query.periodHint || "");
      const legacyHint = String(req.query.legacyHint || "");

      // Endpoint khusus sinkronisasi nilai & presensi periode aktif secara latar belakang (tanpa mengunduh ulang users/settings/siswa)
      if (cleanPath === "__active_scores__") {
        const safePeriod = String(periodHint || "").replace(/[^A-Za-z0-9_]/g, "");
        if (!safePeriod) {
          return res.status(400).json({ success: false, message: "Periode aktif tidak valid." });
        }
        const isGuru = role === "Guru";
        const includeLegacy = legacyHint === "1";
        const scoreJobs = {
          periodNilai: fetchNodeJson(baseUrl, secret, `nilai_periode/${safePeriod}`)
        };
        if (!isGuru) scoreJobs.periodPresensi = fetchNodeJson(baseUrl, secret, `presensi_periode/${safePeriod}`);
        if (includeLegacy) {
          scoreJobs.legacyNilai = fetchNodeJson(baseUrl, secret, "nilai");
          if (!isGuru) scoreJobs.legacyPresensi = fetchNodeJson(baseUrl, secret, "presensi");
        }
        const sKeys = Object.keys(scoreJobs);
        const sVals = await Promise.all(sKeys.map((k) => scoreJobs[k]));
        const sData = {};
        for (let i = 0; i < sKeys.length; i++) sData[sKeys[i]] = sVals[i];

        let nilaiList = resolvePeriodRows(
          includeLegacy ? sData.legacyNilai : null,
          sData.periodNilai,
          includeLegacy,
          (r) => (r[1] != null && r[3] != null ? `${r[1]}_${r[3]}` : String(r[0] || ""))
        );
        const filterClasses = String(req.query.classes || "").split("|").filter(Boolean);
        const filterMapels = String(req.query.mapels || "").split("|").filter(Boolean);
        if (filterClasses.length > 0 || filterMapels.length > 0) {
          const cSet = new Set(filterClasses);
          const mSet = new Set(filterMapels);
          nilaiList = nilaiList.filter((n) => {
            const cOk = cSet.size === 0 || cSet.has(String(n[2] || ""));
            const mOk = mSet.size === 0 || mSet.has(String(n[3] || ""));
            return cOk && mOk;
          });
        }
        const presensiList = isGuru
          ? []
          : resolvePeriodRows(
              includeLegacy ? sData.legacyPresensi : null,
              sData.periodPresensi,
              includeLegacy,
              (r) => (r[0] != null ? String(r[0]) : "")
            );

        return res.status(200).json({
          success: true,
          apiVersion: 4,
          data: {
            nilai: nilaiList,
            presensi: presensiList,
            _activePeriod: safePeriod
          }
        });
      }

      // Optimasi payload super cepat: ambil hanya node periode aktif secara paralel tanpa mengunduh arsip semester lain
      if (cleanPath === "") {
        const activeRaw = await fetchActiveDatabaseParallel(baseUrl, secret, role, periodHint, legacyHint);
        const projected = projectDataForClient(activeRaw, role, username, logoSig);
        return res.status(200).json({ success: true, apiVersion: 4, data: projected });
      }

      const targetUrl = `${baseUrl}${cleanPath}.json?auth=${encodeURIComponent(secret)}`;

      const fbRes = await fetchWithRetry(targetUrl, { method: "GET" });
      const text = await fbRes.text();

      if (!fbRes.ok) {
        return res.status(fbRes.status).json({
          success: false,
          message: `Gagal membaca Firebase (HTTP ${fbRes.status}): ${text}`
        });
      }

      const trimmed = (text || "").trim();

      // Optimasi logo pada fetch /settings saat halaman login dibuka
      if (cleanPath === "settings" && logoSig) {
        const parsed = trimmed ? JSON.parse(trimmed) : {};
        if (parsed && parsed["Logo Sekolah"] && getLogoSignature(parsed["Logo Sekolah"]) === logoSig) {
          parsed["Logo Sekolah"] = "__CACHED__";
        }
        return res.status(200).json({ success: true, apiVersion: 3, data: parsed });
      }

      const jsonPayload = trimmed ? trimmed : "null";
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      return res.status(200).send(`{"success":true,"apiVersion":3,"data":${jsonPayload}}`);
    }

    // Parse body untuk PUT / POST / PATCH
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const isPatch = req.method === "PATCH" || (req.method === "POST" && String(body.method || "").toUpperCase() === "PATCH");

    // 2. SIMPAN PARSIAL ATOMIK ANTI-BENTROK (PATCH) — untuk Nilai & Presensi
    if (isPatch) {
      const cleanPath = String(body.path || "").replace(/^\/+|\/+$/g, "");
      if (!cleanPath) {
        return res.status(400).json({
          success: false,
          message: "Path penulisan PATCH tidak boleh kosong."
        });
      }
      if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) {
        return res.status(400).json({
          success: false,
          message: "Payload PATCH harus berupa objek key-value yang valid."
        });
      }
      const keyCount = Object.keys(body.data).length;
      if (keyCount === 0) {
        return res.status(200).json({ success: true, apiVersion: 3, patchedKeys: 0, savedAt: new Date().toISOString() });
      }

      const targetUrl = `${baseUrl}${cleanPath}.json?auth=${encodeURIComponent(secret)}`;
      const fbRes = await fetchWithRetry(targetUrl, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body.data)
      });
      const text = await fbRes.text();

      if (!fbRes.ok) {
        return res.status(fbRes.status).json({
          success: false,
          message: `Gagal menyimpan parsial ke Firebase (HTTP ${fbRes.status}): ${text}`
        });
      }

      return res.status(200).json({
        success: true,
        apiVersion: 3,
        patchedKeys: keyCount,
        savedAt: new Date().toISOString()
      });
    }

    // 3. SIMPAN PENUH (PUT / POST) — kompatibel dengan seluruh fitur manajemen Admin
    if (req.method === "PUT" || req.method === "POST") {
      const cleanPath = String(body.path || "").replace(/^\/+|\/+$/g, "");

      if (!cleanPath) {
        return res.status(400).json({
          success: false,
          message: "Path penulisan tidak boleh kosong."
        });
      }

      const targetUrl = `${baseUrl}${cleanPath}.json?auth=${encodeURIComponent(secret)}`;
      const fbRes = await fetchWithRetry(targetUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body.data === undefined ? null : body.data)
      });
      const text = await fbRes.text();

      if (!fbRes.ok) {
        return res.status(fbRes.status).json({
          success: false,
          message: `Gagal menulis Firebase (HTTP ${fbRes.status}): ${text}`
        });
      }

      return res.status(200).json({ success: true });
    }

    return res.status(405).json({ success: false, message: "Method tidak diizinkan." });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: "Error server /api/fb: " + (err && err.message ? err.message : String(err))
    });
  }
};
