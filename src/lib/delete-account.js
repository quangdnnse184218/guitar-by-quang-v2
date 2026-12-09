/**
 * Khối "Xoá tài khoản" ở tab Hồ sơ của trang cá nhân.
 *
 * Khách phải gõ đúng chữ XOA thì nút mới bật — xoá là vĩnh viễn, không có thùng rác.
 * Việc xoá thật do Edge Function `delete-account` làm (database trong một giao dịch, rồi
 * file Storage và quyền xem Google Drive). Xong thì đăng xuất trên máy này và về trang chủ.
 */
export const CONFIRM_WORD = 'XOA'

const MESSAGES = {
  forbidden: 'Tài khoản này không xoá được từ đây.',
  unauthorized: 'Phiên đăng nhập đã hết. Hãy đăng nhập lại rồi thử lại.',
}

export function initDeleteAccount({ supabase, root, onDeleted }) {
  if (!root) return
  const input = root.querySelector('#delete-account-confirm')
  const btn = root.querySelector('#delete-account-btn')
  const msg = root.querySelector('#delete-account-msg')
  if (!input || !btn || !msg) return

  const setMessage = (text) => {
    msg.textContent = text
    msg.classList.toggle('hidden', !text)
  }

  const refresh = () => {
    btn.disabled = input.value.trim().toUpperCase() !== CONFIRM_WORD
  }
  input.addEventListener('input', () => {
    setMessage('')
    refresh()
  })
  refresh()

  btn.addEventListener('click', async () => {
    if (btn.disabled) return
    btn.disabled = true
    input.disabled = true
    setMessage('Đang xoá tài khoản…')
    try {
      const { data, error } = await supabase.functions.invoke('delete-account', {
        body: { confirm: CONFIRM_WORD },
      })
      if (error || !data?.success) {
        let code = data?.error
        if (!code && error?.context?.json) {
          try {
            code = (await error.context.json())?.error
          } catch {
            code = null
          }
        }
        throw new Error(
          MESSAGES[code] || 'Chưa xoá được tài khoản. Thử lại sau hoặc nhắn Zalo 0326.768.885.'
        )
      }
      try {
        await supabase.auth.signOut({ scope: 'local' })
      } catch {
        // Tài khoản đã xoá, phiên trên máy chỉ cần dọn; lỗi ở đây không quan trọng.
      }
      setMessage('Đã xoá tài khoản.')
      onDeleted?.()
    } catch (err) {
      setMessage(err.message)
      input.disabled = false
      refresh()
    }
  })
}
