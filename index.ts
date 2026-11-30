import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type, x-supabase-api-version, x-requested-with",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function studentEmail(isn: string) {
  // Identical to index.html base64UrlUtf8(): trim + lowercase + UTF-8 + Base64URL.
  const normalized = String(isn || "").trim().toLowerCase();
  const bytes = new TextEncoder().encode(normalized);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const encoded = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `student-${encoded}@ict-school.example.com`;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method === "GET") {
    const url = Deno.env.get("SUPABASE_URL") || "";
    return json({
      ok: true,
      service: "ict-admin-reset-password",
      project_ref: url.match(/^https:\/\/([^.]+)\.supabase\.co$/)?.[1] || "unknown",
      secrets_present: {
        SUPABASE_URL: Boolean(url),
        SUPABASE_ANON_KEY: Boolean(Deno.env.get("SUPABASE_ANON_KEY")),
        SUPABASE_SERVICE_ROLE_KEY: Boolean(Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")),
      },
      methods: ["GET", "POST", "OPTIONS"],
    });
  }
  if (req.method !== "POST") return json({ ok: false, error: "Method not allowed." }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !anonKey || !serviceRoleKey) {
      return json({ ok: false, error: "Secrets belum lengkap. Isi SUPABASE_URL, SUPABASE_ANON_KEY, dan SUPABASE_SERVICE_ROLE_KEY pada Edge Function Secrets." }, 500);
    }

    const authorization = req.headers.get("Authorization") || "";
    const token = authorization.replace(/^Bearer\s+/i, "").trim();
    if (!token) return json({ ok: false, error: "Token Administrator tidak ditemukan." }, 401);

    const authClient = createClient(supabaseUrl, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await authClient.auth.getUser(token);
    const administrator = authData?.user;
    if (authError || !administrator) {
      return json({ ok: false, error: `Sesi Administrator tidak valid: ${authError?.message || "user tidak ditemukan"}` }, 401);
    }
    if (String(administrator.app_metadata?.role || "").toLowerCase() !== "admin" || administrator.app_metadata?.active === false) {
      return json({ ok: false, error: "Akses ditolak. Hanya Administrator aktif (app_metadata.role=admin) yang dapat mereset password." }, 403);
    }

    let body: any;
    try { body = await req.json(); }
    catch { return json({ ok: false, error: "Body request bukan JSON yang valid." }, 400); }
    const role = String(body?.role || "").trim().toLowerCase();
    const username = String(body?.username || "").trim();
    const newPassword = String(body?.newPassword || "");
    if (!["teacher", "student"].includes(role)) return json({ ok: false, error: "Role hanya boleh teacher atau student." }, 400);
    if (!username) return json({ ok: false, error: "Email Teacher atau ISN Student wajib diisi." }, 400);
    if (newPassword.length < 8 || !/[A-Z]/.test(newPassword) || !/[a-z]/.test(newPassword) || !/[0-9]/.test(newPassword)) {
      return json({ ok: false, error: "Password minimal 8 karakter dan harus mengandung huruf besar, huruf kecil, serta angka." }, 400);
    }

    const targetEmail = role === "teacher" ? username.toLowerCase() : studentEmail(username);
    const adminClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    let targetUser: any = null;
    for (let page = 1; page <= 100; page++) {
      const { data, error } = await adminClient.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) throw new Error(`Gagal membaca daftar Supabase Auth: ${error.message}`);
      const users = data?.users || [];
      targetUser = users.find((user: any) => String(user.email || "").toLowerCase() === targetEmail.toLowerCase()) || null;
      if (targetUser || users.length < 1000) break;
    }
    if (!targetUser) return json({ ok: false, error: `Akun ${role} dengan identitas ${username} tidak ditemukan di Supabase Auth. Jalankan sinkronisasi akun terlebih dahulu.` }, 404);

    const targetRole = String(targetUser.app_metadata?.role || "").toLowerCase();
    if (targetRole !== role) {
      return json({ ok: false, error: `Role akun Auth tidak cocok. Email ${targetEmail} memiliki app_metadata.role=${targetRole || "(kosong)"}, seharusnya ${role}. Sinkronkan akun melalui Administrator terlebih dahulu.` }, 409);
    }
    if (targetUser.app_metadata?.active === false) return json({ ok: false, error: "Akun target sedang dinonaktifkan. Aktifkan akun sebelum reset password." }, 403);

    const { data: updated, error: updateError } = await adminClient.auth.admin.updateUserById(targetUser.id, { password: newPassword });
    if (updateError) throw new Error(`Supabase Auth gagal memperbarui password: ${updateError.message}`);
    if (!updated?.user?.id) throw new Error("Supabase Auth tidak mengonfirmasi perubahan password.");

    return json({
      ok: true,
      password_updated: true,
      role,
      username,
      target_email: targetEmail,
      password_updated_at: new Date().toISOString(),
      message: "Password berhasil diperbarui di Supabase Auth.",
    });
  } catch (error) {
    console.error("ict-admin-reset-password error:", error);
    return json({ ok: false, error: error instanceof Error ? error.message : "Terjadi kesalahan saat mereset password." }, 500);
  }
});
