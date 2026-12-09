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

    // 1. VERIFIKASI LOGIN (cek kredensial sekaligus status Mode Maintenance secara paralel)
    if (action === "login") {
      const [users, settings] = await Promise.all([
        getUsersFromFirebase(baseUrl, secret),
        getSettingsFromFirebase(baseUrl, secret)
      ]);
      const username = String(body.username || "");
      const password = String(body.password || "");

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

        return res.status(200).json({
          success: true,
          role: role,
          nama: String(found[4] || "")
        });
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
