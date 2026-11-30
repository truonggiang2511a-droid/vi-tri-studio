-- 30/11/2026 (Giang: một khách iPhone kêu "mua 10 lượt chỉ xuất được 2 video", trang quản trị ghi "Đã xuất 5" — cần chỗ xem
-- nhanh lượt cộng / trừ / xuất lỗi của từng khách để giải thích cho khách). CHỈ THÊM, không đổi bảng/hàm tiền.
--  1) vt_export_abort2: như vt_export_abort nhưng ghi thêm lý do (văng / lỗi / huỷ / tắt trang) vào vt_export_pending.result
--     = 'abort:<lý do>'. App gọi hàm này, máy chủ chưa có thì app tự dùng vt_export_abort như cũ.
--  2) vt_admin_user_exports: lịch sử lượt + xuất video của 1 khách cho trang quản trị (chỉ ĐỌC).

create or replace function public.vt_export_abort2(p_token text, p_id uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare u vt_users; r text;
begin
  u := vt__user(p_token);
  r := left(regexp_replace(coalesce(p_reason, ''), '[^[:alnum:][:space:]_:.,%/()-]', '', 'g'), 80);
  update vt_export_pending set aborted_at = now(), result = 'abort' || case when r <> '' then ':' || r else '' end
    where id = p_id and user_id = u.id and done_at is null and aborted_at is null;
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.vt_export_abort2(text, uuid, text) from public, anon, authenticated;
grant execute on function public.vt_export_abort2(text, uuid, text) to anon, authenticated;

create or replace function public.vt_admin_user_exports(p_key text, p_user uuid) returns jsonb
language plpgsql security definer set search_path = public, extensions as $$
declare u vt_users;
begin
  perform vt__admin(p_key);
  select * into u from vt_users where id = p_user;
  if u.id is null then raise exception 'Không tìm thấy khách'; end if;
  return jsonb_build_object(
    'credits', u.credits,
    'unlimited_until', u.unlimited_until,
    'added', (select coalesce(sum(credits), 0) from vt_usage where user_id = u.id and kind = 'grant' and credits > 0),
    'removed', (select coalesce(-sum(credits), 0) from vt_usage where user_id = u.id and kind = 'grant' and credits < 0),
    'charged', (select coalesce(sum(credits), 0) from vt_usage where user_id = u.id and kind = 'export' and charged and credits > 0),
    'charged_tts', (select count(*) from vt_usage where user_id = u.id and kind = 'export' and charged and credits > 0 and note like 'Tạo giọng%'),
    'done', (select count(*) from vt_usage where user_id = u.id and kind = 'export' and note not like 'Tạo giọng%'),
    'done_free', (select count(*) from vt_usage where user_id = u.id and kind = 'export' and note = 'Xuất lại miễn phí'),
    'houses', (select count(distinct (round(lat::numeric, 3), round(lng::numeric, 3))) from vt_usage
               where user_id = u.id and kind = 'export' and note not like 'Tạo giọng%' and lat is not null),
    'fail', (select count(*) from vt_export_pending where user_id = u.id and aborted_at is not null),
    'fail7', (select count(*) from vt_export_pending where user_id = u.id and aborted_at > now() - interval '7 days'),
    'running', (select count(*) from vt_export_pending where user_id = u.id and done_at is null and aborted_at is null
                and created_at > now() - interval '2 hours'),
    'events', coalesce((select jsonb_agg(x.e order by x.at desc) from (
        select g.created_at as at, jsonb_build_object('at', g.created_at, 't', g.kind, 'cr', g.credits, 'ch', g.charged, 'note', g.note,
                 'lat', round(g.lat::numeric, 4), 'lng', round(g.lng::numeric, 4)) as e
          from vt_usage g where g.user_id = u.id and g.kind in ('grant', 'export') and g.created_at > now() - interval '60 days'
        union all
        select coalesce(p.aborted_at, p.created_at), jsonb_build_object('at', coalesce(p.aborted_at, p.created_at), 't', 'fail', 'note', p.result,
                 'start', p.created_at, 'lat', round(p.lat::numeric, 4), 'lng', round(p.lng::numeric, 4))
          from vt_export_pending p where p.user_id = u.id and p.aborted_at is not null and p.created_at > now() - interval '60 days'
        order by 1 desc limit 80) x), '[]'::jsonb));
end $$;

revoke all on function public.vt_admin_user_exports(text, uuid) from public, anon, authenticated;
grant execute on function public.vt_admin_user_exports(text, uuid) to anon, authenticated;
