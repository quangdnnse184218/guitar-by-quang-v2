// Edge Function: delete-account
//
// Khách tự xoá tài khoản của mình (trang cá nhân → Hồ sơ → Xoá tài khoản).
//
// 1. Xác định khách bằng JWT; bắt buộc gửi { confirm: "XOA" } để không xoá nhầm
//    vì một lời gọi lạc.
// 2. Gọi RPC delete_own_account BẰNG JWT CỦA KHÁCH (RPC dùng auth.uid()): mọi
//    bước xoá trong database chạy trong một giao dịch và trả về email + danh
//    sách tab đã mua kèm link Drive. Tài khoản admin bị RPC từ chối.
// 3. Sau khi database xoá xong: xoá file của khách trong Storage (ảnh đại diện,
//    ảnh thẻ HSSV) và gỡ quyền xem Google Drive của email đó. Hai việc này là
//    best-effort: lỗi không làm hỏng việc xoá tài khoản, nhưng lượt gỡ Drive hỏng
//    được ghi vào access_revocations (drive_removed = false, kèm email) để admin
//    gỡ tay.
//
// verify_jwt = true.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts'
import { createClient } from 'jsr:@supabase/supabase-js@2'

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  })
}

// Các thư mục mang uid của khách. `uploads/avatars/<uid>` là đường cũ trước khi
// có bucket `avatars` riêng.
const STORAGE_FOLDERS: Array<[bucket: string, prefix: (uid: string) => string]> = [
  ['avatars', (uid) => uid],
  ['uploads', (uid) => `avatars/${uid}`],
  ['hssv-cards', (uid) => uid],
]

type Purchase = { audit_id: string; song_id: string; target_url: string | null }

function extractDriveId(url: string): { id: string; isFolder: boolean } | null {
  const fileMatch = url.match(/\/file\/d\/([a-zA-Z0-9_-]+)/)
  if (fileMatch) return { id: fileMatch[1], isFolder: false }
  const folderMatch = url.match(/\/folders\/([a-zA-Z0-9_-]+)/)
  if (folderMatch) return { id: folderMatch[1], isFolder: true }
  return null
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405)

  try {
    const authHeader = req.headers.get('Authorization') ?? ''
    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    })
    const {
      data: { user },
    } = await userClient.auth.getUser()
    if (!user) return json({ success: false, error: 'unauthorized' }, 401)

    let body: { confirm?: unknown } = {}
    try {
      body = await req.json()
    } catch {
      body = {}
    }
    if (body?.confirm !== 'XOA') return json({ success: false, error: 'confirm_required' }, 400)

    const { data: result, error: rpcError } = await userClient.rpc('delete_own_account')
    if (rpcError) {
      if (/admin_account/.test(rpcError.message ?? '')) {
        return json({ success: false, error: 'forbidden' }, 403)
      }
      console.error('[delete-account] rpc failed:', rpcError.message)
      return json({ success: false, error: 'delete_failed' }, 500)
    }

    const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY)
    const uid = user.id

    // --- Storage ---------------------------------------------------------
    let filesRemoved = 0
    for (const [bucket, prefixOf] of STORAGE_FOLDERS) {
      const prefix = prefixOf(uid)
      try {
        const { data: files, error } = await admin.storage
          .from(bucket)
          .list(prefix, { limit: 1000 })
        if (error || !files?.length) continue
        const paths = files
          .filter((f: { name?: string }) => f.name)
          .map((f: { name: string }) => `${prefix}/${f.name}`)
        if (!paths.length) continue
        const { error: removeErr } = await admin.storage.from(bucket).remove(paths)
        if (removeErr) console.error(`[delete-account] remove ${bucket} failed:`, removeErr.message)
        else filesRemoved += paths.length
      } catch (err) {
        console.error(`[delete-account] storage ${bucket} error:`, err)
      }
    }

    // --- Google Drive ----------------------------------------------------
    const email: string | null = result?.email ?? null
    const purchases: Purchase[] = Array.isArray(result?.purchases) ? result.purchases : []
    let driveFailed = 0

    if (purchases.length) {
      const secretRows = await admin
        .from('app_secrets')
        .select('key, value')
        .in('key', ['drive_revoke_webapp_url', 'drive_grant_apps_script_secret'])
      const secrets = Object.fromEntries(
        (secretRows.data ?? []).map((r: { key: string; value: string }) => [r.key, r.value])
      )
      const webAppUrl = secrets['drive_revoke_webapp_url']
      const driveSecret = secrets['drive_grant_apps_script_secret']

      for (const p of purchases) {
        let ok = false
        const drive = p.target_url ? extractDriveId(p.target_url) : null
        if (!drive) {
          // Bài không có file Drive thì không có gì để gỡ.
          ok = true
        } else if (webAppUrl && driveSecret && email) {
          try {
            const resp = await fetch(webAppUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              // Tên field riêng cho lệnh gỡ — xem ghi chú ở admin-revoke-access.
              body: JSON.stringify({
                secret: driveSecret,
                action: 'revoke',
                revokeFileId: drive.id,
                revokeEmail: email,
                isFolder: drive.isFolder,
              }),
            })
            const parsed = JSON.parse(await resp.text())
            ok = parsed?.ok === true && parsed?.action === 'revoke'
          } catch (err) {
            console.error('[delete-account] drive revoke failed:', err)
          }
        }

        if (!ok) driveFailed++
        await admin
          .from('access_revocations')
          .update(
            ok
              ? { drive_removed: true }
              : // Giữ email để admin còn gỡ tay trên Drive; tài khoản đã xoá nên
                // không còn cách nào khác để biết email đã được chia sẻ.
                {
                  drive_removed: false,
                  note: `Khách tự xoá tài khoản — cần gỡ Drive tay cho ${email ?? '(không rõ email)'}`,
                }
          )
          .eq('id', p.audit_id)
      }
    }

    return json({ success: true, filesRemoved, driveFailed })
  } catch (err) {
    console.error('[delete-account] error:', err)
    return json({ success: false, error: 'internal_error' }, 500)
  }
})
