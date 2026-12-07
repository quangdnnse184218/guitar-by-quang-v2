-- ============================================================================
-- Khách tự xoá tài khoản (quyền xoá dữ liệu theo Luật Bảo vệ dữ liệu cá nhân)
-- ============================================================================
-- Edge Function `delete-account` gọi hàm này bằng JWT của chính khách. Mọi bước
-- xoá trong database chạy trong MỘT giao dịch: lỗi ở bất kỳ bước nào (vd một
-- khoá ngoại chưa biết) thì không có gì bị xoá cả, tránh tài khoản "nửa sống".
--
-- Việc nằm NGOÀI database (file ảnh trong Storage, quyền xem Google Drive) do
-- Edge Function làm SAU khi hàm này thành công, dựa trên dữ liệu hàm trả về.
--
-- Không xoá:
--   • bank_transactions — chứng từ tiền vào (kế toán/thuế); order_id tự về null.
--   • access_revocations — nhật ký thu hồi; hàm thêm một dòng cho mỗi tab đã mua
--     (lý do `self_delete`) để admin biết Drive đã gỡ được hay phải gỡ tay.
-- Tài khoản admin không xoá được qua đây.
-- ============================================================================

create or replace function public.delete_own_account()
returns json
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
    v_uid uuid := auth.uid();
    v_role text;
    v_email text;
    v_items json;
begin
    if v_uid is null then
        raise exception 'not_authenticated' using errcode = '28000';
    end if;

    select role into v_role from public.profiles where id = v_uid;
    if v_role = 'admin' then
        raise exception 'admin_account' using errcode = '42501';
    end if;

    select email into v_email from auth.users where id = v_uid;

    -- Ghi nhật ký thu hồi cho từng tab đã mua, lấy luôn link Drive để Edge
    -- Function gỡ quyền xem của email này.
    with ins as (
        insert into public.access_revocations (user_id, song_id, revoked_by, reason, note)
        select p.user_id, p.song_id, v_uid, 'self_delete', 'Khách tự xoá tài khoản'
        from public.purchases p
        where p.user_id = v_uid
        returning id, song_id
    )
    select coalesce(
        json_agg(json_build_object('audit_id', ins.id, 'song_id', ins.song_id, 'target_url', s.target_url)),
        '[]'::json
    )
    into v_items
    from ins
    left join public.songs s on s.id = ins.song_id;

    delete from public.favorites where user_id = v_uid;
    delete from public.purchases where user_id = v_uid;
    delete from public.hssv_email_codes where user_id = v_uid;
    delete from public.hssv_verifications where user_id = v_uid;
    delete from public.orders where user_id = v_uid;
    delete from public.profiles where id = v_uid;
    delete from auth.users where id = v_uid;

    return json_build_object('email', v_email, 'purchases', v_items);
end;
$function$;

revoke execute on function public.delete_own_account() from public, anon;
grant execute on function public.delete_own_account() to authenticated, service_role;
