// @vitest-environment node
//
// Chạy CHÍNH supabase/functions/delete-account/index.ts với Supabase giả:
// chỉ xoá khi có phiên + xác nhận, admin bị từ chối, xoá file của đúng khách,
// gỡ Drive và ghi lại lượt gỡ hỏng để admin xử lý tay.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'

let db

function fakeClient(url, key, opts) {
  const isUserClient = Boolean(opts?.global?.headers)
  return {
    auth: {
      getUser: async () => ({ data: { user: db.user } }),
    },
    rpc: async (name) => {
      db.rpcCalls.push({ name, isUserClient })
      if (db.rpcError) return { data: null, error: { message: db.rpcError } }
      return { data: db.rpcResult, error: null }
    },
    storage: {
      from: (bucket) => ({
        list: async (prefix) => ({
          data: (db.files[`${bucket}:${prefix}`] ?? []).map((name) => ({ name })),
          error: null,
        }),
        remove: async (paths) => {
          db.removed.push(...paths.map((p) => `${bucket}:${p}`))
          return { data: [], error: null }
        },
      }),
    },
    from(table) {
      const ctx = { op: 'select', payload: null, eq: {}, inKeys: null }
      const run = async () => {
        if (table === 'app_secrets') {
          return {
            data: Object.entries(db.secrets)
              .filter(([k]) => !ctx.inKeys || ctx.inKeys.includes(k))
              .map(([key, value]) => ({ key, value })),
            error: null,
          }
        }
        if (table === 'access_revocations' && ctx.op === 'update') {
          db.auditUpdates.push({ id: ctx.eq.id, ...ctx.payload })
        }
        return { data: null, error: null }
      }
      const api = {
        select: () => api,
        in: (_k, keys) => ((ctx.inKeys = keys), api),
        eq: (k, v) => ((ctx.eq[k] = v), api),
        update: (p) => ((ctx.op = 'update'), (ctx.payload = p), api),
        then: (res, rej) => run().then(res, rej),
      }
      return api
    },
  }
}

vi.mock('jsr:@supabase/supabase-js@2', () => ({ createClient: fakeClient }))
vi.mock('jsr:@supabase/functions-js/edge-runtime.d.ts', () => ({}))

let handler
beforeAll(async () => {
  globalThis.Deno = { env: { get: () => 'x' }, serve: (h) => (handler = h) }
  await import('../supabase/functions/delete-account/index.ts')
})

const call = (body, method = 'POST') =>
  handler(
    new Request('https://x/functions/v1/delete-account', {
      method,
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: method === 'POST' ? JSON.stringify(body) : undefined,
    })
  )

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  db = {
    user: { id: 'u1' },
    rpcCalls: [],
    rpcError: null,
    rpcResult: {
      email: 'khach@example.com',
      purchases: [
        { audit_id: 'a1', song_id: 's1', target_url: 'https://drive.google.com/file/d/FILE1/view' },
        { audit_id: 'a2', song_id: 's2', target_url: null },
      ],
    },
    files: {
      'avatars:u1': ['avatar-1.jpg'],
      'hssv-cards:u1': ['DH000001-1.jpg'],
      'hssv-cards:u2': ['khac.jpg'],
    },
    removed: [],
    auditUpdates: [],
    secrets: {
      drive_revoke_webapp_url: 'https://script/revoke',
      drive_grant_apps_script_secret: 's',
    },
  }
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ ok: true, action: 'revoke' })))
})

describe('delete-account', () => {
  it('không có phiên → 401, không gọi RPC', async () => {
    db.user = null
    const res = await call({ confirm: 'XOA' })
    expect(res.status).toBe(401)
    expect(db.rpcCalls).toHaveLength(0)
  })

  it('thiếu xác nhận → 400, không xoá gì', async () => {
    const res = await call({})
    expect(res.status).toBe(400)
    expect(db.rpcCalls).toHaveLength(0)
    expect(db.removed).toHaveLength(0)
  })

  it('chỉ nhận POST', async () => {
    const res = await call(null, 'GET')
    expect(res.status).toBe(405)
  })

  it('tài khoản admin → 403, không đụng Storage', async () => {
    db.rpcError = 'admin_account'
    const res = await call({ confirm: 'XOA' })
    expect(res.status).toBe(403)
    expect(db.removed).toHaveLength(0)
  })

  it('RPC lỗi → 500, không xoá file', async () => {
    db.rpcError = 'violates foreign key constraint'
    const res = await call({ confirm: 'XOA' })
    expect(res.status).toBe(500)
    expect(db.removed).toHaveLength(0)
    expect(globalThis.fetch).not.toHaveBeenCalled()
  })

  it('xoá bằng JWT của khách, xoá file của đúng khách, gỡ Drive', async () => {
    const res = await call({ confirm: 'XOA' })
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ success: true, filesRemoved: 2, driveFailed: 0 })
    expect(db.rpcCalls).toEqual([{ name: 'delete_own_account', isUserClient: true }])
    expect(db.removed.sort()).toEqual(['avatars:u1/avatar-1.jpg', 'hssv-cards:u1/DH000001-1.jpg'])
    expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    const sent = JSON.parse(globalThis.fetch.mock.calls[0][1].body)
    expect(sent).toMatchObject({
      action: 'revoke',
      revokeFileId: 'FILE1',
      revokeEmail: 'khach@example.com',
    })
    expect(sent.fileId).toBeUndefined()
    expect(db.auditUpdates).toEqual([
      { id: 'a1', drive_removed: true },
      { id: 'a2', drive_removed: true },
    ])
  })

  it('gỡ Drive hỏng → vẫn thành công, ghi email để admin gỡ tay', async () => {
    globalThis.fetch = vi.fn(async () => new Response('{"error":"unauthorized"}'))
    const res = await call({ confirm: 'XOA' })
    const body = await res.json()
    expect(body).toMatchObject({ success: true, driveFailed: 1 })
    expect(db.auditUpdates[0]).toMatchObject({ id: 'a1', drive_removed: false })
    expect(db.auditUpdates[0].note).toContain('khach@example.com')
  })
})
