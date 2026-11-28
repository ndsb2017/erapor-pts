/**
 * =========================================================
 * VERCEL SERVERLESS FUNCTION - FIREBASE PROXY (/api/fb)
 * Menangani pembacaan (GET) & penyimpanan (PUT) ke Firebase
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

module.exports = async function handler(req, res) {
  try {
    const { baseUrl, secret } = getFirebaseConfig();

    // Membaca data dari Firebase (Pengganti fbRead di Code.gs)
    if (req.method === "GET") {
      const cleanPath = String(req.query.path || "").replace(/^\/+|\/+$/g, "");
      const targetUrl = `${baseUrl}${cleanPath}.json?auth=${encodeURIComponent(secret)}`;

      const fbRes = await fetch(targetUrl, { method: "GET" });
      const text = await fbRes.text();

      if (!fbRes.ok) {
        return res.status(fbRes.status).json({
          success: false,
          message: `Gagal membaca Firebase (HTTP ${fbRes.status}): ${text}`
        });
      }

      const parsed = text ? JSON.parse(text) : null;
      return res.status(200).json({ success: true, data: parsed });
    }

    // Menyimpan data ke Firebase (Pengganti fbWrite di Code.gs)
    if (req.method === "PUT" || req.method === "POST") {
      const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
      const cleanPath = String(body.path || "").replace(/^\/+|\/+$/g, "");

      if (!cleanPath) {
        return res.status(400).json({
          success: false,
          message: "Path penulisan tidak boleh kosong."
        });
      }

      const targetUrl = `${baseUrl}${cleanPath}.json?auth=${encodeURIComponent(secret)}`;
      const fbRes = await fetch(targetUrl, {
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
