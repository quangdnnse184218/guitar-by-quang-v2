import { describe, it, expect, beforeEach, vi } from 'vitest'
import { initDeleteAccount } from '../src/lib/delete-account.js'

function setup(invokeResult) {
  document.body.innerHTML = `
    <div id="card">
      <input id="delete-account-confirm" />
      <button id="delete-account-btn" disabled>Xoá</button>
      <p id="delete-account-msg" class="hidden"></p>
    </div>`
  const supabase = {
    functions: { invoke: vi.fn(async () => invokeResult) },
    auth: { signOut: vi.fn(async () => ({})) },
  }
  const onDeleted = vi.fn()
  initDeleteAccount({ supabase, root: document.getElementById('card'), onDeleted })
  const input = document.getElementById('delete-account-confirm')
  const btn = document.getElementById('delete-account-btn')
  const msg = document.getElementById('delete-account-msg')
  const type = (v) => {
    input.value = v
    input.dispatchEvent(new Event('input'))
  }
  return { supabase, onDeleted, input, btn, msg, type }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

describe('Xoá tài khoản (giao diện)', () => {
  let ui
  beforeEach(() => {
    ui = setup({ data: { success: true }, error: null })
  })

  it('nút chỉ bật khi gõ đúng XOA', () => {
    expect(ui.btn.disabled).toBe(true)
    ui.type('XO')
    expect(ui.btn.disabled).toBe(true)
    ui.type('xoa')
    expect(ui.btn.disabled).toBe(false)
  })

  it('bấm khi chưa xác nhận thì không gọi máy chủ', async () => {
    ui.btn.click()
    await flush()
    expect(ui.supabase.functions.invoke).not.toHaveBeenCalled()
  })

  it('xoá xong: gửi xác nhận, đăng xuất, gọi onDeleted', async () => {
    ui.type('XOA')
    ui.btn.click()
    await flush()
    expect(ui.supabase.functions.invoke).toHaveBeenCalledWith('delete-account', {
      body: { confirm: 'XOA' },
    })
    expect(ui.supabase.auth.signOut).toHaveBeenCalled()
    expect(ui.onDeleted).toHaveBeenCalled()
  })

  it('máy chủ báo lỗi: không đăng xuất, báo lỗi, cho thử lại', async () => {
    ui = setup({ data: { success: false, error: 'delete_failed' }, error: null })
    ui.type('XOA')
    ui.btn.click()
    await flush()
    expect(ui.supabase.auth.signOut).not.toHaveBeenCalled()
    expect(ui.onDeleted).not.toHaveBeenCalled()
    expect(ui.msg.textContent).toMatch(/Chưa xoá được/)
    expect(ui.btn.disabled).toBe(false)
  })
})
