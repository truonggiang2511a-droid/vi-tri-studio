// Trang web riêng cho từng căn (/can/<mã>), ảnh căn nhà (/m/...), khách để lại số (/api/lead), bot Telegram báo khách mới.
// - Ảnh nằm ở Supabase Storage (bucket vt-pages); worker phục vụ lại qua bộ nhớ đệm Cloudflare để đỡ tốn băng thông.
// - Báo khách mới qua Telegram: đặt TELEGRAM_BOT_TOKEN (+ TELEGRAM_BOT_NAME, TELEGRAM_SECRET) trong biến môi trường Cloudflare,
//   rồi mở Trang quản trị > Cài đặt > "Kết nối bot Telegram" một lần để đăng ký webhook.
import { env, json, rpc } from './vt.js';

const SB_URL = () => env('VT_SUPABASE_URL') || 'https://crzinaydjgqepffatqoo.supabase.co';
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sameOrigin = req => {
  const from = req.headers.get('origin') || req.headers.get('referer') || '';
  return !from || from.startsWith(new URL(req.url).origin);
};

// ---------- Ảnh ----------
export async function handleMedia(request, ctx) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/m\//, '');
  if (!/^p\/[a-z0-9]{8,40}\/[a-f0-9]{8,40}\.jpg$/.test(path)) return new Response('Không có', { status: 404 });
  const cache = globalThis.caches?.default;
  const key = new Request(url.origin + '/m/' + path);
  if (cache) {
    const hit = await cache.match(key).catch(() => null);
    if (hit) return hit;
  }
  const res = await fetch(`${SB_URL()}/storage/v1/object/public/vt-pages/${path}`, { signal: AbortSignal.timeout(12000) });
  if (!res.ok) return new Response('Không có', { status: 404, headers: { 'cache-control': 'public, max-age=60' } });
  const out = new Response(res.body, {
    headers: { 'content-type': res.headers.get('content-type') || 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable' },
  });
  if (cache) ctx?.waitUntil?.(cache.put(key, out.clone()).catch(() => {}));
  return out;
}

// ---------- Khách để lại số ----------
const WANT = { xem: 'Hẹn đi xem nhà', gia: 'Hỏi giá & pháp lý', vay: 'Tư vấn vay ngân hàng' };
export async function handleLead(request, ctx) {
  if (request.method !== 'POST') return json({ error: 'Chỉ nhận POST' }, 405);
  if (!sameOrigin(request)) return json({ error: 'Không được phép' }, 403);
  let b;
  try { b = await request.json(); } catch { return json({ error: 'Dữ liệu lỗi' }, 400); }
  if (b.hp) return json({ ok: true }); // ô bẫy chống máy tự điền
  try {
    const r = await rpc('vt_lead_submit2', {
      p_slug: String(b.slug || '').slice(0, 20), p_name: String(b.name || '').slice(0, 60), p_phone: String(b.phone || '').slice(0, 20),
      p_want: WANT[b.want] || '', p_note: String(b.note || '').slice(0, 500), p_ip: request.headers.get('cf-connecting-ip') || '',
    });
    if (r?.notify) ctx?.waitUntil?.(notifyLead(r.notify, new URL(request.url).origin).catch(() => {}));
    return json({ ok: true, dup: !!r?.dup });
  } catch (e) {
    return json({ error: e.message || 'Chưa gửi được, thử lại giúp em' }, e.hint === 'INPUT' || e.hint === 'LIMIT' ? 400 : 502);
  }
}

// ---------- Telegram ----------
async function tg(method, body) {
  const token = env('TELEGRAM_BOT_TOKEN');
  if (!token) return null;
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  });
  return res.json().catch(() => null);
}
async function notifyLead(n, origin) {
  const lines = [
    '🔔 <b>Khách mới để lại số</b>',
    `👤 ${esc(n.name || 'Khách')} — <b>${esc(n.phone)}</b>`,
    n.want ? `🎯 ${esc(n.want)}` : '',
    n.note ? `📝 ${esc(n.note)}` : '',
    `🏠 ${esc(n.title || 'Căn nhà')}${n.price ? ' · ' + esc(n.price) : ''}`,
    `${origin}/can/${esc(n.slug)}`,
    '',
    'Gọi lại trong 5 phút đầu để tăng khả năng chốt. Cập nhật trạng thái ở mục Khách quan tâm trong app.',
  ].filter((x, i) => x || i === 6);
  await tg('sendMessage', {
    chat_id: n.chat, text: lines.join('\n'), parse_mode: 'HTML', disable_web_page_preview: true,
    reply_markup: leadButtons(n, origin),
  });
}
const ST_LABEL = { da_lien_he: 'Đã liên hệ', hen_xem: 'Hẹn xem nhà', dam_phan: 'Đang đàm phán', chot: 'Đã chốt', khong_mua: 'Không mua' };
function leadButtons(n, origin) {
  const rows = [[{ text: '📞 Gọi ' + n.phone, url: `${origin}/goi/${encodeURIComponent(n.phone)}` }]];
  if (n.id) rows.push([
    { text: '✅ Đã gọi', callback_data: `st:${n.id}:da_lien_he` },
    { text: '📅 Hẹn xem', callback_data: `st:${n.id}:hen_xem` },
    { text: '❌ Không mua', callback_data: `st:${n.id}:khong_mua` },
  ]);
  return { inline_keyboard: rows };
}
const appUrl = () => (env('APP_URL') || 'https://vitristudio.com').replace(/\/+$/, '');
const vnTime = iso => {
  const d = new Date(new Date(iso).getTime() + 7 * 3600e3);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')} ${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
};

// ---------- Báo cáo sức khoẻ app mỗi sáng 7h (cho chủ app) ----------
// Số liệu hôm qua từ vt_cron_daily; ngưỡng cảnh báo đặt ở đây. Gửi cho tài khoản trong vt_config.report_logins đã kết nối Telegram.
const vnd = n => Number(n || 0).toLocaleString('vi-VN') + 'đ';
const kNum = n => (n >= 1e6 ? (n / 1e6).toFixed(2).replace('.', ',') + ' tr' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : n >= 1e3 ? (n / 1e3).toFixed(1).replace('.', ',') + 'k' : String(n));
// Tiền ArcGIS ước tính (chỉ phát sinh khi đã bật trả theo lượt): phiên basemap 4 USD/1.000 sau 1.000 miễn phí,
// vẽ đường 0,5 USD/1.000 sau 20.000. Vùng lái xe máy chủ tự chặn trước 5.000 nên không tính. Ô ảnh xem trước không đếm được ở đây.
export function arcPaygUsd(sess, route) {
  return Math.max(0, sess - 1000) * 4 / 1000 + Math.max(0, route - 20000) * 0.5 / 1000;
}
const usd = n => `${n.toLocaleString('vi-VN', { maximumFractionDigits: n < 10 ? 2 : 0 })} USD (~${vnd(Math.round(n * 26000 / 1000) * 1000)})`;
// 16/11: thời gian thật trên máy khách của AI đạo diễn (phễu f_dd_quet_<giây>, f_dd_dung_<giây>, f_dd_xt_<phút>; _99 = lâu hơn mức cuối)
function ddSpeed(f) {
  const part = (pre, label, unit, last) => {
    const xs = Object.keys(f || {}).filter(k => k.startsWith(pre) && /^\d+$/.test(k.slice(pre.length)))
      .map(k => [Number(k.slice(pre.length)), Number(f[k] || 0)]).filter(x => x[1] > 0).sort((a, b) => a[0] - b[0]);
    return xs.length ? `${label} ${xs.map(([b, n]) => `${b === 99 ? '>' + last : '≤' + b}${unit} ${n}`).join(' · ')}` : '';
  };
  const s = [part('f_dd_quet_', 'quét', 's', 40), part('f_dd_dung_', 'dựng', 's', 60)].filter(Boolean);
  return s.length ? `⏱ AI đạo diễn trên máy khách: ${s.join(' | ')}` : '';
}
// 16/11: xuất video trên máy khách thật (js/xuatlog.js): f_<app>xt_<máy>_<khổ>_<phút> xong · f_<app>xv_<máy>_<khổ>_<%> dừng giữa chừng
// (văng / máy tự đóng tab) · f_<app>xv_bg_<máy> (đã chuyển app) · f_<app>xr_<máy>_<khổ> khách tự tắt trang. app '' = app cũ, 'd' = AI đạo diễn
const DEV_VI = { ip: 'iPhone', an: 'Android', any: 'Android RAM≤4GB', pc: 'Máy tính' };
function exportLines(f, app, label) {
  const rows = Object.entries(f || {}).map(([k, n]) => [k.slice(2), Number(n || 0)]).filter(x => x[1] > 0);
  const grab = (re) => rows.map(([k, n]) => { const m = k.match(re); return m ? [m, n] : null; }).filter(Boolean);
  const done = grab(new RegExp(`^${app}xt_([a-z]+)_(\\d+)_(\\d+)$`)), stop = grab(new RegExp(`^${app}xv_([a-z]+)_(\\d+)_(\\d+)$`));
  const bg = grab(new RegExp(`^${app}xv_bg_([a-z]+)$`)), quit = grab(new RegExp(`^${app}xr_([a-z]+)_(\\d+)$`));
  const out = [];
  const group = (arr, fmt) => {
    const by = new Map();
    for (const [m, n] of arr) { const g = `${DEV_VI[m[1]] || m[1]} ${m[2]}p`; (by.get(g) || by.set(g, []).get(g)).push([Number(m[3]), n]); }
    return [...by].map(([g, xs]) => `${g}: ${xs.sort((a, b) => a[0] - b[0]).map(fmt).join(' · ')}`).join(' | ');
  };
  if (done.length) out.push(`🎞 ${label} — thời gian xuất xong: ` + group(done, ([b, n]) => `${b === 99 ? '>8' : '≤' + b} phút ${n}`));
  const nStop = stop.reduce((a, x) => a + x[1], 0), nQuit = quit.reduce((a, x) => a + x[1], 0), nBg = bg.reduce((a, x) => a + x[1], 0);
  if (nStop) out.push(`💥 ${label} — xuất dừng giữa chừng ${nStop} lần (văng hoặc máy tự đóng tab): ` + group(stop, ([b, n]) => `ở ${b === 100 ? '95–100' : `${[0, 25, 50, 75][[25, 50, 75, 95].indexOf(b)]}–${b}`}% ${n}`)
    + (nBg ? ` · ${nBg} lần có chuyển sang app khác lúc xuất` : ''));
  if (nQuit) out.push(`↩️ ${label} — khách tự tắt / rời trang lúc đang xuất: ${nQuit} lần`);
  return { lines: out, nStop, nDone: done.reduce((a, x) => a + x[1], 0) };
}
// AI đạo diễn mất WebGL lúc xuất (16/11): f_dd_xgl_<máy>[_bg] mỗi lần mất (_bg = sau khi khoá màn hình / chuyển app),
// f_dd_xgl_hoi (trình duyệt tự trả lại) · f_dd_xgl_moi (tạo bản đồ mới, dựng tiếp) · f_dd_xloi_gl_<máy> vẫn lỗi hẳn · f_dd_xloi_<máy> lỗi khác
function ddGlLine(f) {
  const n = k => Number((f || {})['f_' + k] || 0);
  const rows = Object.entries(f || {}).map(([k, v]) => [k.slice(2), Number(v || 0)]).filter(x => x[1] > 0);
  const lost = rows.filter(([k]) => /^dd_xgl_(ip|an|any|pc)(_bg)?$/.test(k));
  const nLost = lost.reduce((a, x) => a + x[1], 0), nBg = lost.filter(([k]) => k.endsWith('_bg')).reduce((a, x) => a + x[1], 0);
  const fail = rows.filter(([k]) => /^dd_xloi_gl_/.test(k)), nFail = fail.reduce((a, x) => a + x[1], 0);
  const other = rows.filter(([k]) => /^dd_xloi_(ip|an|any|pc)$/.test(k)).reduce((a, x) => a + x[1], 0);
  if (!nLost && !nFail && !other) return null;
  const by = {};
  for (const [k, v] of lost) { const d = k.split('_')[2]; by[d] = (by[d] || 0) + v; }
  const dev = Object.entries(by).map(([d, v]) => `${DEV_VI[d] || d} ${v}`).join(', ');
  return `🧊 AI đạo diễn khi xuất: mất bộ nhớ đồ hoạ ${nLost} lần${dev ? ` (${dev})` : ''}${nBg ? `, ${nBg} lần sau khi khoá màn hình / chuyển app` : ''}`
    + ` · tự dựng lại được ${n('dd_xgl_hoi') + n('dd_xgl_moi')} · vẫn lỗi ${nFail}` + (other ? ` · lỗi khác ${other}` : '');
}
export function dailyReportText(r) {
  const m = r.map || {}, s = r.svc || {}, f = r.f || {}, mo = r.month || {}, tts = r.tts || {};
  const g = (o, k) => Number(o[k] || 0);
  const [, mm, dd] = String(r.day || '').split('-');
  const warn = [];
  // Khách
  if (!r.signups) warn.push('Không có khách đăng ký — xem quảng cáo còn chạy không (ngân sách, mẫu bị từ chối).');
  if (!r.exports) warn.push('Không có video nào được xuất — thử xuất 1 video trên điện thoại.');
  if (r.pay_unmatched) warn.push(`${r.pay_unmatched} chuyển khoản KHÔNG khớp mã đơn — mở Trang quản trị › Giao dịch để cộng tay cho khách.`);
  // Xuất video dừng giữa chừng (văng vì hết RAM / máy tự đóng tab) — 16/11
  for (const [app, label] of [['', 'App cũ'], ['d', 'AI đạo diễn']]) {
    const x = exportLines(r.f || {}, app, label);
    if (x.nStop >= 3) warn.push(`${label}: ${x.nStop} lần xuất video dừng giữa chừng (văng / máy tự đóng tab), ${x.nDone} lần xong — xem dòng 💥 để biết loại máy và đang ở bao nhiêu %.`);
  }
  const glFail = Object.entries(r.f || {}).filter(([k]) => /^f_dd_xloi_gl_/.test(k)).reduce((a, [, v]) => a + Number(v || 0), 0);
  if (glFail >= 2) warn.push(`AI đạo diễn: ${glFail} lần xuất lỗi hẳn vì máy hết bộ nhớ đồ hoạ (đã tự dựng lại 3 lần vẫn mất) — xem dòng 🧊.`);
  // Vẽ đường
  const ar = g(m, 'arcgis-route'), arl = g(m, 'arcgis-route-loi'), vm = g(m, 'vietmap-route'), vml = g(m, 'vietmap-loi'), os = g(m, 'osrm');
  if (arl > 20) warn.push(`ArcGIS vẽ đường lỗi ${arl} lần — khoá ArcGIS có thể hết hạn mức tháng hoặc hỏng (đường đi tự chuyển Vietmap).`);
  if (g(m, 'vietmap-khoa2')) warn.push('Vietmap đã phải dùng khoá dự phòng (VIETMAP_KEY_2): khoá chính bị từ chối (hết lượt, sai khoá hoặc gọi quá nhanh). Xem console Vietmap › Total Quota của CẢ HAI tài khoản.');
  if (vml > 20) warn.push(`Vietmap lỗi ${vml} lần — có thể hết lượt gói dùng thử (console Vietmap › Total Quota).`);
  if (os > 30) warn.push(`${os} lần phải dùng OSRM (ArcGIS và Vietmap đều không trả) — đường đi vẫn có nhưng máy chủ OSRM công khai không ổn định.`);
  // ArcGIS 30 ngày gần nhất (kỳ tính tiền ArcGIS không theo tháng dương lịch). 'r30' thiếu (SQL cũ) → dùng số tháng này.
  const r30 = r.r30 || {};
  const arMonth = r.r30 ? g(r30, 'route') : g(mo, 'arcgis-route');
  const sess30 = g(r30, 'sess'), isoArea30 = (r.r30 ? g(r30, 'iso') : g(mo, 'arcgis_iso')) * 3;
  const arcUsd = arcPaygUsd(sess30, arMonth);
  if (arMonth >= 16000) warn.push(`ArcGIS vẽ đường 30 ngày ${arMonth.toLocaleString('vi-VN')}/20.000 lượt miễn phí — chưa bật trả theo lượt thì hết sẽ tự chuyển Vietmap; đã bật thì 0,5 USD/1.000 lượt.`);
  if (sess30 >= 1000) warn.push(`Phiên basemap 30 ngày ${sess30.toLocaleString('vi-VN')} — đã quá 1.000 phiên miễn phí. Nếu CHƯA bật trả theo lượt ArcGIS: xuất video đang lấy ô ảnh từ 2 triệu ô (dễ hết) → bật ngay. Nếu đã bật: ước ~${usd(arcUsd)}.`);
  else if (sess30 >= 800) warn.push(`Phiên basemap 30 ngày ${sess30.toLocaleString('vi-VN')}/1.000 miễn phí — tới lúc BẬT TRẢ THEO LƯỢT trên location.arcgis.com (Billing › Pay-as-you-go, cần thẻ). Giá 4 USD/1.000 phiên ≈ 100đ/máy xuất video/ngày.`);
  // Vùng lái xe (máy chủ tự chặn ở 4.800/5.000 vùng miễn phí trong 30 ngày)
  const iso = g(m, 'arcgis_iso'), isoErr = g(m, 'iso_err'), isoCap = g(m, 'iso_cap');
  if (isoErr > 5) warn.push(`Cảnh vùng lái xe lỗi ${isoErr} lần — kiểm tra khoá ArcGIS (quyền Định tuyến).`);
  if (isoCap) warn.push(`Cảnh vùng lái xe đã TỰ TẮT ${isoCap} lần vì chạm 4.800/5.000 vùng miễn phí trong 30 ngày (vượt là 50 USD/1.000 vùng) — tự mở lại khi lượt cũ ra khỏi 30 ngày, không cần làm gì.`);
  else if (isoArea30 >= 4000) warn.push(`Vùng lái xe 30 ngày ≈ ${isoArea30.toLocaleString('vi-VN')}/5.000 vùng miễn phí — tới 4.800 app tự bỏ cảnh này.`);
  // Ảnh vệ tinh (số máy gặp, mỗi phiên trình duyệt đếm 1 lần)
  // Một ô tải hỏng do mạng yếu/mất sóng cũng tính là "khoá lỗi" ở máy đó → lỗi lẻ vài máy là bình thường.
  // Hết 2 triệu ô thì Esri chặn MỌI máy (~100 lượt vào app/ngày) → chỉ cảnh báo khi từ 5 máy trở lên.
  const oK = g(f, 'f_o_khoa_loi'), oS = g(f, 'f_o_phien'), oP = g(f, 'f_o_congkhai');
  const oX = g(f, 'f_o_phien_xuat'), oXL = g(f, 'f_o_phien_loi');
  if (oK >= 5) warn.push(`Ảnh vệ tinh: khoá ArcGIS lỗi ở ${oK} máy (${oS} máy dùng phiên dự phòng, ${oP} máy dùng nguồn công khai) — có thể đã hết 2 triệu ô hoặc khoá bị chặn, xem Usage trên ArcGIS.`);
  else if (oP >= 10) warn.push(`Ảnh vệ tinh: ${oP} máy phải dùng nguồn công khai (thường do mạng chậm lúc mở app).`);
  if (oXL > 2) warn.push(`Phiên bản đồ lúc xuất video lỗi ở ${oXL} máy (${oX} máy chạy được) — các máy lỗi đã tự dùng khoá ArcGIS, kiểm tra trang Usage của ArcGIS (Basemap sessions).`);
  // Xuất video lỗi
  const xLoi = g(f, 'f_xuat_loi');
  if (xLoi > 2) warn.push(`${xLoi} lần xuất video bị lỗi — xem tin nhắn Hỗ trợ trên Zalo.`);
  // AI kịch bản, giọng đọc
  const aiOk = g(s, 'ai-ok'), aiLoi = g(s, 'ai-loi') + g(s, 'ai-sai-dang'), aiDp = g(s, 'ai-du-phong');
  const WHY = { tre: 'chậm quá 45 giây', 'qua-tai': 'bị giới hạn tốc độ/quá tải', 'het-tien': 'hết tiền/thanh toán', khoa: 'khoá bị từ chối', rong: 'AI trả rỗng', 'may-chu-ai': 'máy chủ AI lỗi', khac: 'lý do khác' };
  const aiWhy = Object.entries(WHY).map(([k, v]) => [v, g(s, 'ai-loi-' + k)]).filter(([, n]) => n > 0).map(([v, n]) => `${v} ${n}`).join(', ');
  if (aiLoi > 3) warn.push(`AI viết kịch bản lỗi ${aiLoi} lần${aiWhy ? ` (${aiWhy})` : ''} — kiểm tra khoá Anthropic/Gemini (còn tiền trong tài khoản không).`);
  if (aiOk + aiDp > 20 && aiLoi / (aiOk + aiDp + aiLoi) > 0.1) warn.push(`Tỉ lệ AI viết lỗi ${Math.round(aiLoi * 100 / (aiOk + aiDp + aiLoi))}% — khách thấy lời mẫu thay vì lời AI.`);
  const ttsLoi = g(s, 'tts-loi'), vbLoi = g(s, 'tts-vbee-loi');
  if (ttsLoi > 5) warn.push(`Tạo giọng đọc lỗi ${ttsLoi} lần — kiểm tra khoá Google TTS.`);
  const chirp = g(tts, 'chirp3hd');
  if (chirp >= 800000 && chirp < 950000) warn.push(`Giọng HD tháng này đã dùng ${kNum(chirp)}/1 tr ký tự miễn phí — tới 950k app tự chuyển sang giọng Neural2 (vẫn miễn phí).`);
  const ttsLine = ['chirp3hd', 'neural2', 'wavenet', 'standard'].filter(k => g(tts, k) > 100)
    .map(k => `${{ chirp3hd: 'HD', neural2: 'Neural2', wavenet: 'WaveNet', standard: 'Standard' }[k]} ${kNum(g(tts, k))}`).join(' · ');
  const vmEst = vm + g(m, 'vietmap-reverse') + g(m, 'vietmap-search') * 3 + g(m, 'vietmap-nearby') * 15; // 8/12: 7 lần tìm + tối đa 12 lần lấy toạ độ (một phần lấy từ bộ nhớ)
  const lines = [
    `📋 <b>Báo cáo app</b> — ngày ${Number(dd)}/${Number(mm)}`,
    '',
    `👥 ${r.signups} đăng ký · 🎬 ${r.exports} video (${r.exporters} khách)`,
    `🧾 ${r.orders} đơn tạo · ${r.paid} đơn trả = <b>${vnd(r.revenue)}</b>`,
    '',
    `🗺 Vẽ đường: ArcGIS ${ar} · Vietmap ${vm} · OSRM ${os}${arl ? ` (ArcGIS lỗi ${arl})` : ''} · 30 ngày ArcGIS ${arMonth.toLocaleString('vi-VN')}/20.000`,
    `📍 Vietmap hôm qua ≈ ${vmEst.toLocaleString('vi-VN')} giao dịch (ước tính)`,
    ...(g(m, 'vm-gan-du') + g(m, 'vm-gan-sot') + g(m, 'vm-gan-dung') + g(m, 'nho-quet') ? [`♻️ Quét tiện ích: ${g(m, 'vietmap-nearby')} lần gọi Vietmap · ${g(m, 'nho-quet')} lấy từ bộ nhớ${g(m, 'vm-gan-dung') ? ` · ${g(m, 'vm-gan-dung')} mượn căn gần` : ''}${g(m, 'vm-gan-du') + g(m, 'vm-gan-sot') ? ` · đo thử căn gần: ${g(m, 'vm-gan-du') + g(m, 'vm-gan-sot')} lần mượn được (${g(m, 'vm-gan-sot')} lần sẽ sót điểm trong 500 m)` : ''}`] : []),
    `🚗 Vùng lái xe: ${iso} được · ${isoErr} lỗi${isoCap ? ` · ${isoCap} lần tự tắt (hết hạn mức)` : ''}`,
    `💳 ArcGIS 30 ngày: phiên ${sess30.toLocaleString('vi-VN')}/1.000 · vẽ đường ${arMonth.toLocaleString('vi-VN')}/20.000 · vùng lái xe ${isoArea30.toLocaleString('vi-VN')}/5.000${arcUsd > 0 ? ` · nếu đã bật trả theo lượt ≈ ${usd(arcUsd)}` : ' · trong mức miễn phí'} (ô ảnh xem trước: xem Usage trên ArcGIS)`,
    `🛰 Ảnh vệ tinh: ${oK || oS || oP ? `khoá lỗi${oK < 5 ? " lẻ" : ""} ${oK} máy · phiên dự phòng ${oS} · công khai ${oP}` : 'bình thường'}${oX ? ` · xuất video qua phiên ${oX} máy${oXL ? ` (${oXL} lỗi)` : ''}` : ''}`,
    `🤖 AI kịch bản: ${aiOk} được${aiDp ? ` (${aiDp} lần dùng AI dự phòng)` : ''} · ${aiLoi} lỗi`,
    `🎙 Giọng đọc lỗi: ${ttsLoi}${vbLoi ? ` · Vbee của khách lỗi ${vbLoi}` : ''}${ttsLine ? ` · tháng này ${ttsLine} ký tự` : ''}`,
    `🎞 Xuất video: ${g(f, 'f_xuat')} lần bấm · ${g(f, 'f_xuat_xong')} xong · ${xLoi} lỗi`,
    ...exportLines(f, '', 'App cũ').lines,
    ...exportLines(f, 'd', 'AI đạo diễn').lines,
    ...(ddSpeed(f) ? [ddSpeed(f)] : []),
    ...(ddGlLine(f) ? [ddGlLine(f)] : []),
    ...(g(f, 'f_dd_vao') || g(f, 'f_dd_nut') ? [`🎬 AI đạo diễn: ${g(f, 'f_dd_nut')} bấm nút · ${g(f, 'f_dd_vao')} vào · ${g(f, 'f_dd_agent')} dựng · ${g(f, 'f_dd_xuat')} bấm xuất · ${g(f, 'f_dd_xuat_xong')} xong${g(f, 'f_dd_xuat_loi') ? ` · ${g(f, 'f_dd_xuat_loi')} lỗi` : ''}`] : []),
    '',
    warn.length ? `⚠️ <b>Cần xem (${warn.length})</b>\n` + warn.map(w => '• ' + esc(w)).join('\n') : '✅ Không có lỗi đáng lo.',
  ];
  return lines.join('\n');
}

// ---------- Việc định kỳ (Cloudflare Cron) ----------
// Mỗi 30 phút: nhắc khách để lại số quá 2 giờ chưa gọi (chỉ 7h–21h giờ Việt Nam). Sáng thứ Hai 8h: báo cáo tuần.
// ---------- Báo đơn chưa thanh toán cho chủ app (21/11/2026) ----------
// Cron */30: mỗi lần hỏi đơn tạo trong 30 phút, kết thúc 15 phút trước lúc chạy → mỗi đơn báo đúng 1 lần.
// Chỉ báo 7h–22h giờ VN; lần 7h00 gom luôn đơn ban đêm (21:45 hôm trước → 6:45). Chỉ ĐỌC đơn, không đổi gì liên quan tới tiền.
const HALF_HOUR = 30 * 60e3;
const phoneOf = login => {
  const d = String(login || '').replace(/[\s.-]/g, '');
  if (/^0\d{9,10}$/.test(d)) return d;
  if (/^\+?84\d{9,10}$/.test(d)) return '0' + d.replace(/^\+?84/, '');
  return '';
};
// Tin nhắn mẫu gửi khách (≤ 256 ký tự: giới hạn của nút "Chép" trên Telegram)
export function pendingMsg(o) {
  const nm = String(o.name || '').trim().slice(0, 30);
  const who = !nm ? 'anh/chị' : /^(anh|chị|chi|em|cô|chú|bác)\s/i.test(nm) ? nm : 'anh/chị ' + nm;
  const pkg = String(o.package || 'gói').trim();
  const base = `Chào ${who}, em bên Vị Trí Studio ạ. Em thấy mình vừa tạo đơn ${pkg} (${vnd(o.amount)}) nhưng chưa chuyển khoản xong. Mình cần em hỗ trợ gì không ạ?`;
  const more = ` Chuyển khoản đúng nội dung ${o.code} là tự cộng lượt trong khoảng 1 phút ạ.`;
  return (base + more).length <= 256 ? base + more : base.slice(0, 256);
}
export async function notifyPendingOrders(key, origin, vnHour) {
  if (vnHour < 7 || vnHour >= 22) return;
  const slot = Math.round(Date.now() / HALF_HOUR) * HALF_HOUR;   // giờ cron đúng ra (:00 / :30), chịu được cron chạy trễ vài phút
  const vnMin = new Date(slot + 7 * 3600e3).getUTCMinutes();
  const morning = vnHour === 7 && vnMin === 0;
  const from = new Date(slot - (morning ? 9 * 60 + 45 : 45) * 60e3).toISOString();
  const to = new Date(slot - 15 * 60e3).toISOString();
  const r = await rpc('vt_cron_pending', { p_key: key, p_from: from, p_to: to });
  if (!r?.chats?.length || !r.orders?.length) return;
  for (const o of r.orders) {
    const msg = pendingMsg(o);
    const ph = phoneOf(o.login);
    const text = [
      `🧾 <b>Đơn chưa thanh toán</b> · <code>${esc(o.code)}</code>`,
      `👤 ${esc(o.name || 'Khách')} — ${esc(o.login || '')}`,
      `📦 ${esc(o.package || '')} · <b>${vnd(o.amount)}</b> · tạo lúc ${vnTime(o.created_at)}`,
      '',
      ph ? 'Bấm <b>📋 Chép tin nhắn</b> rồi <b>💬 Mở Zalo</b> dán gửi khách:' : 'Chép tin nhắn dưới đây gửi khách qua email:',
      `<code>${esc(msg)}</code>`,
    ].join('\n');
    const rows = [[{ text: '📋 Chép tin nhắn', copy_text: { text: msg } }]];
    if (ph) rows.push([{ text: '💬 Mở Zalo', url: `https://zalo.me/${ph}` }, { text: '📞 Gọi', url: `${origin}/goi/${encodeURIComponent(ph)}` }]);
    rows.push([{ text: 'Mở trang quản trị', url: `${origin}/admin.html` }]);
    for (const chat of r.chats) {
      const base = { chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true };
      const res = await tg('sendMessage', { ...base, reply_markup: { inline_keyboard: rows } }).catch(() => null);
      // Telegram cũ không nhận nút copy_text → gửi lại không có nút đó (tin nhắn mẫu vẫn chạm để chép được)
      if (res && res.ok === false) await tg('sendMessage', { ...base, reply_markup: { inline_keyboard: rows.slice(1) } }).catch(() => {});
    }
  }
}

export async function runCron(cron) {
  const key = env('TELEGRAM_SECRET');
  if (!key || !env('TELEGRAM_BOT_TOKEN')) return;
  const origin = appUrl();
  if (cron === '0 0 * * *') {
    const r = await rpc('vt_cron_daily', { p_key: key });
    if (!r?.chats?.length) return;
    const text = dailyReportText(r);
    for (const chat of r.chats) {
      await tg('sendMessage', {
        chat_id: chat, text, parse_mode: 'HTML', disable_web_page_preview: true,
        reply_markup: { inline_keyboard: [[{ text: 'Mở trang quản trị', url: `${origin}/admin.html` }]] },
      }).catch(() => {});
    }
    return;
  }
  if (cron === '0 1 * * 1') {
    const list = await rpc('vt_cron_weekly', { p_key: key });
    for (const w of list || []) {
      const t = w.top;
      const lines = [
        `📊 <b>Báo cáo tuần</b> — ${esc(w.name)}`,
        '',
        `👁 ${w.views} lượt xem trang căn nhà`,
        `🙋 ${w.leads} khách mới để lại số`,
        `📅 ${w.booked} khách hẹn xem · 🏆 ${w.won} chốt`,
        w.pending ? `⏳ <b>${w.pending} khách chưa liên hệ</b> — gọi lại ngay hôm nay nhé` : '✅ Không còn khách nào chờ gọi lại',
        t && (t.views || t.leads) ? `🔥 Căn hút nhất: <b>${esc(t.title || 'Căn nhà')}</b>${t.price ? ' · ' + esc(t.price) : ''} (${t.views} xem, ${t.leads} khách)` : '',
        '',
        !w.leads ? '💡 Tuần này chưa có khách. Gắn link trang web căn nhà vào bài đăng, bình luận ghim và nhóm mua bán để khách bấm vào.' : '',
      ].filter((x, i, a) => x || (i > 0 && a[i - 1]));
      await tg('sendMessage', {
        chat_id: w.chat, text: lines.join('\n').replace(/\n{3,}/g, '\n\n').trim(), parse_mode: 'HTML', disable_web_page_preview: true,
        reply_markup: { inline_keyboard: [[{ text: 'Mở sổ khách', url: `${origin}/#khach` }]] },
      }).catch(() => {});
    }
    return;
  }
  const vnHour = (new Date().getUTCHours() + 7) % 24;
  await notifyPendingOrders(key, origin, vnHour).catch(e => console.log('cron pending', e.message));
  if (vnHour < 7 || vnHour >= 21) return;
  const due = await rpc('vt_cron_reminders', { p_key: key });
  for (const n of due || []) {
    const lines = [
      '⏰ <b>Khách chưa được gọi lại</b>',
      `👤 ${esc(n.name || 'Khách')} — <b>${esc(n.phone)}</b>`,
      n.want ? `🎯 ${esc(n.want)}` : '',
      `🏠 ${esc(n.title || 'Căn nhà')}${n.price ? ' · ' + esc(n.price) : ''}`,
      `Để lại số lúc ${vnTime(n.created_at)}. Gọi lại sớm tỉ lệ chốt cao hơn nhiều.`,
    ].filter(Boolean);
    await tg('sendMessage', { chat_id: n.chat, text: lines.join('\n'), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: leadButtons(n, origin) }).catch(() => {});
  }
}
export async function handleTelegram(request) {
  const url = new URL(request.url);
  // Đăng ký webhook (chủ app bấm trong Trang quản trị)
  if (url.pathname.endsWith('/setup')) {
    const key = request.headers.get('x-admin-key') || '';
    try { await rpc('vt_admin_settings', { p_key: key }); } catch { return json({ error: 'Sai mã quản trị' }, 401); }
    if (!env('TELEGRAM_BOT_TOKEN')) return json({ error: 'Chưa đặt TELEGRAM_BOT_TOKEN trên Cloudflare' }, 400);
    if (!env('TELEGRAM_SECRET')) return json({ error: 'Chưa đặt TELEGRAM_SECRET trên Cloudflare' }, 400);
    try { await rpc('vt_admin_set_cron_key', { p_key: key, p_cron: env('TELEGRAM_SECRET') }); } catch (e) { return json({ error: e.message }, 400); }
    const r = await tg('setWebhook', {
      url: url.origin + '/api/telegram', secret_token: env('TELEGRAM_SECRET') || undefined, allowed_updates: ['message', 'callback_query'],
    });
    const me = await tg('getMe', {});
    return json({ ok: !!r?.ok, bot: me?.result?.username || '', detail: r?.description || '' });
  }
  if (request.method !== 'POST') return json({ ok: true });
  const secret = env('TELEGRAM_SECRET');
  if (secret && request.headers.get('x-telegram-bot-api-secret-token') !== secret) return json({ ok: false }, 401);
  const u = await request.json().catch(() => null);
  // Môi giới bấm nút trạng thái trong tin báo khách
  const cq = u?.callback_query;
  if (cq) {
    const mm = String(cq.data || '').match(/^st:([0-9a-f-]{36}):([a-z_]+)$/);
    let note = 'Không cập nhật được';
    if (mm && cq.message?.chat?.id) {
      const r = await rpc('vt_tg_lead_status', { p_key: secret, p_chat: String(cq.message.chat.id), p_lead: mm[1], p_status: mm[2] }).catch(() => null);
      if (r?.ok) {
        note = 'Đã cập nhật: ' + (ST_LABEL[mm[2]] || mm[2]);
        const kb = (cq.message.reply_markup?.inline_keyboard || []).slice(0, 1);
        kb.push([{ text: '✔ ' + (ST_LABEL[mm[2]] || mm[2]), callback_data: 'noop' }]);
        await tg('editMessageReplyMarkup', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, reply_markup: { inline_keyboard: kb } }).catch(() => {});
      }
    }
    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: cq.data === 'noop' ? 'Đổi trạng thái khác trong app, mục Khách' : note }).catch(() => {});
    return json({ ok: true });
  }
  const m = u?.message;
  if (!m?.chat?.id) return json({ ok: true });
  const text = String(m.text || '').trim();
  const code = (text.match(/^\/start\s+([a-f0-9]{10,40})$/) || [])[1];
  if (code) {
    const r = await rpc('vt_tg_link', { p_code: code, p_chat: String(m.chat.id), p_name: m.from?.username || m.from?.first_name || '' }).catch(() => null);
    await tg('sendMessage', {
      chat_id: m.chat.id,
      text: r?.ok
        ? `✅ Đã kết nối với tài khoản ${r.name} trên Vị Trí Studio. Có khách để lại số ở trang web căn nhà, em sẽ báo ngay tại đây.`
        : 'Mã kết nối đã hết hạn. Mở app > Khách quan tâm > Kết nối Telegram để lấy mã mới.',
    });
  } else {
    await tg('sendMessage', { chat_id: m.chat.id, text: 'Em là bot báo khách của Vị Trí Studio. Kết nối trong app: Khách quan tâm > Kết nối Telegram.' });
  }
  return json({ ok: true });
}

// ---------- Trang web căn nhà ----------
const THEMES = {
  vangneon: { acc: '#FFD166', accInk: '#1b1405', bg: '#0e1513', card: '#16211e', ink: '#eef4f1', mute: '#9fb3ab', font: '' },
  neon: { acc: '#5EEAF5', accInk: '#04161a', bg: '#0e1513', card: '#16211e', ink: '#eef4f1', mute: '#9fb3ab', font: '' },
  sangtrong: { acc: '#C9A35A', accInk: '#17120a', bg: '#12100d', card: '#1c1814', ink: '#f6efe3', mute: '#b9ab94', font: '"Playfair Display", Georgia, serif' },
  tretrung: { acc: '#FF4FA3', accInk: '#ffffff', bg: '#1a0f2e', card: '#26173f', ink: '#ffffff', mute: '#c7b6e6', font: '"Baloo 2", sans-serif' },
  toigian: { acc: '#11161b', accInk: '#ffffff', bg: '#f4f5f5', card: '#ffffff', ink: '#11161b', mute: '#5d676e', font: '' },
  doruc: { acc: '#FF4D3D', accInk: '#ffffff', bg: '#1a0b0b', card: '#2a1212', ink: '#fff2f0', mute: '#d6aea8', font: '' },
  xanhla: { acc: '#4ADE80', accInk: '#05210F', bg: '#0b1a12', card: '#12261b', ink: '#effaf3', mute: '#a3c4b0', font: '' },
};
const CAT_ICON = { truong: '🏫', yte: '🏥', cho: '🛒', hanhchinh: '🏛️', congvien: '🌳', kcn: '🏭', giaothong: '🚉', nganhang: '🏦', khudothi: '🏙️', congcong: '📍' };

function videoEmbed(u) {
  if (!u) return null;
  let m = u.match(/(?:youtu\.be\/|youtube\.com\/(?:watch\?v=|shorts\/|embed\/|live\/))([\w-]{6,20})/);
  if (m) return { src: `https://www.youtube.com/embed/${m[1]}?rel=0&playsinline=1`, tall: /shorts\//.test(u) };
  m = u.match(/tiktok\.com\/.*\/video\/(\d{8,25})/);
  if (m) return { src: `https://www.tiktok.com/embed/v2/${m[1]}`, tall: true, tiktok: true };
  if (/facebook\.com|fb\.watch/.test(u) && !/fb\.watch/.test(u)) {
    return { src: `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(u)}&show_text=false&width=560`, tall: /\/reel\//.test(u) };
  }
  return { link: u };
}
const zaloLink = p => 'https://zalo.me/' + String(p || '').replace(/^\+?84/, '0').replace(/\D/g, '');
const fmtKm = km => km == null ? '' : km < 1 ? Math.round(km * 1000 / 10) * 10 + ' m' : (Math.round(km * 10) / 10).toString().replace('.', ',') + ' km';

function pageHtml(p, origin) {
  const T = THEMES[p.style] || THEMES.neon;
  const photos = (p.photos || []).map(x => `${origin}/m/${x}`);
  const title = p.title || 'Căn nhà đang bán';
  const head = [p.price, title].filter(Boolean).join(' · ');
  const info = [p.area, p.beds && (/^\d+$/.test(p.beds) ? p.beds + ' phòng ngủ' : p.beds), p.legal].filter(Boolean);
  const desc = [p.address, ...info].filter(Boolean).join(' · ');
  const vid = videoEmbed(p.video_url);
  const near = [
    ...(p.roads || []).map(r => ({ ic: '🛣️', name: r.label, d: r.km, sub: r.km < 0.12 ? 'Mặt tiền' : 'Trục đường lớn' })),
    ...(p.pois || []).map(x => ({ ic: CAT_ICON[x.cat] || '📍', name: x.name, d: x.km, sub: x.catName || '' })),
  ].filter(x => x.name);
  const url = `${origin}/can/${p.slug}`;
  const phone = String(p.phone || '');
  const hasLoc = Number.isFinite(p.lat) && Number.isFinite(p.lng);
  const data = JSON.stringify({ slug: p.slug }).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(head)}</title>
<meta name="description" content="${esc(desc || title)}">
<meta property="og:type" content="website"><meta property="og:url" content="${esc(url)}">
<meta property="og:title" content="${esc(head)}"><meta property="og:description" content="${esc(desc || 'Xem vị trí, tiện ích và hình ảnh thực tế')}">
${photos[0] ? `<meta property="og:image" content="${esc(photos[0])}"><meta name="twitter:card" content="summary_large_image">` : ''}
<meta name="theme-color" content="${T.bg}">
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Be+Vietnam+Pro:wght@400;500;700;800&family=Playfair+Display:wght@700&family=Baloo+2:wght@700;800&display=swap">
<style>
:root{--acc:${T.acc};--accInk:${T.accInk};--bg:${T.bg};--card:${T.card};--ink:${T.ink};--mute:${T.mute};--hf:${T.font || '"Be Vietnam Pro",system-ui,sans-serif'}}
*{box-sizing:border-box}html,body{margin:0}body{background:var(--bg);color:var(--ink);font:16px/1.55 "Be Vietnam Pro",system-ui,sans-serif;padding-bottom:calc(84px + env(safe-area-inset-bottom))}
a{color:inherit}.wrap{max-width:720px;margin:0 auto}
.top{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 16px}
.brand{font-weight:800;font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.call{display:inline-flex;align-items:center;gap:6px;background:var(--acc);color:var(--accInk);font-weight:800;text-decoration:none;border-radius:99px;padding:8px 14px;font-size:14px;white-space:nowrap}
.gal{position:relative}.slides{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;scrollbar-width:none}.slides::-webkit-scrollbar{display:none}
.slides img{flex:0 0 100%;width:100%;aspect-ratio:4/3;object-fit:cover;scroll-snap-align:center;background:#0003}
.cnt{position:absolute;right:12px;bottom:12px;background:#000a;color:#fff;font-size:12.5px;font-weight:700;border-radius:99px;padding:3px 10px}
.box{padding:18px 16px}.price{font:800 34px/1.1 var(--hf);color:var(--acc);margin:0}
h1{font:800 22px/1.3 var(--hf);margin:6px 0 4px}.addr{color:var(--mute);margin:0 0 12px}
.chips{display:flex;flex-wrap:wrap;gap:8px}.chip{background:var(--card);border:1px solid #8882;border-radius:10px;padding:7px 11px;font-size:14px;font-weight:700}
h2{font:800 18px/1.3 var(--hf);margin:0 0 10px}.card{background:var(--card);border-radius:16px;padding:16px;margin:0 16px 16px;border:1px solid #8881}
.vid{position:relative;width:100%;border-radius:12px;overflow:hidden;background:#000}.vid iframe{position:absolute;inset:0;width:100%;height:100%;border:0}
.near{list-style:none;margin:0;padding:0}.near li{display:flex;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid #8882}.near li:last-child{border:0}
.near .ic{font-size:20px;width:28px;text-align:center}.near .nm{flex:1;min-width:0}.near .nm b{display:block;font-size:15px;line-height:1.3}.near .nm span{font-size:12.5px;color:var(--mute)}
.near .d{font-weight:800;color:var(--acc);white-space:nowrap}
.map{width:100%;height:240px;border:0;border-radius:12px;margin-top:12px;background:#0002}
.dir{display:inline-block;margin-top:10px;font-weight:700;font-size:14px}
.desc{white-space:pre-line;margin:0}
form{display:grid;gap:10px}input,select,textarea{font:inherit;color:#11161b;background:#fff;border:1px solid #c9cfd2;border-radius:12px;padding:12px 14px;width:100%}
.btn{border:0;background:var(--acc);color:var(--accInk);font:800 16px/1 "Be Vietnam Pro",sans-serif;border-radius:12px;padding:15px;cursor:pointer}
.ok{background:#16a34a22;border:1px solid #16a34a;border-radius:12px;padding:14px;font-weight:700}
.err{color:#ef4444;font-size:14px;margin:0}.hp{position:absolute;left:-9999px}
.bar{position:fixed;left:0;right:0;bottom:0;display:grid;grid-template-columns:1fr 1fr 1.2fr;gap:8px;padding:10px 12px calc(10px + env(safe-area-inset-bottom));background:var(--bg);border-top:1px solid #8883;z-index:5}
.bar a,.bar button{display:flex;align-items:center;justify-content:center;gap:6px;border-radius:12px;font:800 15px/1 "Be Vietnam Pro",sans-serif;padding:13px 6px;text-decoration:none;border:1px solid #8885;background:transparent;color:var(--ink);cursor:pointer}
.bar .main{background:var(--acc);color:var(--accInk);border-color:transparent}
.foot{text-align:center;color:var(--mute);font-size:13px;padding:8px 16px 20px}.foot a{font-weight:700}
@media(min-width:720px){.slides img{aspect-ratio:16/9}}
</style></head><body><div class="wrap">
<header class="top"><span class="brand">${esc(p.brand || 'Môi giới bất động sản')}</span>${phone ? `<a class="call" href="tel:${esc(phone)}" data-ev="call">📞 ${esc(phone)}</a>` : ''}</header>
${photos.length ? `<div class="gal"><div class="slides" id="slides">${photos.map((s, i) => `<img src="${esc(s)}" alt="Ảnh ${i + 1} — ${esc(title)}" ${i ? 'loading="lazy"' : 'fetchpriority="high"'}>`).join('')}</div>${photos.length > 1 ? `<span class="cnt" id="cnt">1/${photos.length}</span>` : ''}</div>` : ''}
<section class="box">
${p.price ? `<p class="price">${esc(p.price)}</p>` : ''}
<h1>${esc(title)}</h1>
${p.address ? `<p class="addr">📍 ${esc(p.address)}</p>` : ''}
${info.length ? `<div class="chips">${info.map(x => `<span class="chip">${esc(x)}</span>`).join('')}</div>` : ''}
</section>
${vid ? `<section class="card"><h2>Video vị trí</h2>${vid.src ? `<div class="vid" style="aspect-ratio:${vid.tall ? (vid.tiktok ? '9/17' : '9/16') : '16/9'}"><iframe src="${esc(vid.src)}" loading="lazy" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen title="Video căn nhà"></iframe></div>` : `<a class="call" href="${esc(vid.link)}" target="_blank" rel="noopener">▶ Xem video căn nhà</a>`}</section>` : ''}
${near.length || hasLoc ? `<section class="card"><h2>Vị trí &amp; tiện ích xung quanh</h2>
${near.length ? `<ul class="near">${near.map(x => `<li><span class="ic">${x.ic}</span><span class="nm"><b>${esc(x.name)}</b>${x.sub ? `<span>${esc(x.sub)}</span>` : ''}</span><span class="d">${esc(fmtKm(x.d))}</span></li>`).join('')}</ul>` : ''}
${hasLoc ? `<iframe class="map" loading="lazy" title="Bản đồ" src="https://maps.google.com/maps?q=${p.lat},${p.lng}&z=15&output=embed"></iframe>
<a class="dir" target="_blank" rel="noopener" href="https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}">🧭 Chỉ đường tới căn nhà</a>` : ''}
</section>` : ''}
${p.description ? `<section class="card"><h2>Mô tả</h2><p class="desc">${esc(p.description)}</p></section>` : ''}
<section class="card" id="lien-he"><h2>Để lại số, em gọi lại ngay</h2>
<form id="lead" novalidate>
<input name="name" autocomplete="name" placeholder="Tên anh/chị" maxlength="60">
<input name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="Số điện thoại *" maxlength="15" required>
<select name="want"><option value="xem">Hẹn đi xem nhà</option><option value="gia">Hỏi giá &amp; pháp lý</option><option value="vay">Tư vấn vay ngân hàng</option></select>
<input class="hp" name="hp" tabindex="-1" autocomplete="off" aria-hidden="true">
<p class="err" id="err" hidden></p>
<button class="btn" type="submit">Gửi — nhận tư vấn miễn phí</button>
</form></section>
<p class="foot">Trang tạo bằng <a href="${origin}/gioi-thieu.html?utm_source=trang-can" target="_blank" rel="noopener">Vị Trí Studio</a> — app làm video vị trí nhà đất cho môi giới</p>
</div>
<nav class="bar">${phone ? `<a href="tel:${esc(phone)}" data-ev="call">📞 Gọi</a><a href="${esc(zaloLink(phone))}" target="_blank" rel="noopener" data-ev="zalo">💬 Zalo</a>` : '<span></span><span></span>'}<button class="main" type="button" id="toForm">Để lại số</button></nav>
<script>
(function(){var D=${data};
var s=document.getElementById('slides'),c=document.getElementById('cnt');
if(s&&c)s.addEventListener('scroll',function(){c.textContent=(Math.round(s.scrollLeft/s.clientWidth)+1)+'/'+s.children.length},{passive:true});
document.getElementById('toForm').onclick=function(){document.getElementById('lien-he').scrollIntoView({behavior:'smooth'});setTimeout(function(){document.querySelector('#lead [name=phone]').focus()},400)};
document.querySelectorAll('[data-ev]').forEach(function(a){a.addEventListener('click',function(){try{navigator.sendBeacon('/api/page-event',JSON.stringify({slug:D.slug,kind:a.dataset.ev}))}catch(e){}})});
var f=document.getElementById('lead'),er=document.getElementById('err');
f.onsubmit=function(e){e.preventDefault();var b=f.querySelector('button');er.hidden=true;
var ph=f.phone.value.replace(/[^0-9+]/g,'');if(!/^(\\+?84|0)[35789][0-9]{8}$/.test(ph)){er.textContent='Số điện thoại chưa đúng, kiểm tra lại giúp em.';er.hidden=false;return}
b.disabled=true;b.textContent='Đang gửi…';
fetch('/api/lead',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({slug:D.slug,name:f.name.value,phone:ph,want:f.want.value,hp:f.hp.value})})
.then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||'Lỗi');return j})})
.then(function(){f.outerHTML='<div class="ok">✅ Đã nhận thông tin. Em sẽ gọi lại cho anh/chị trong ít phút nữa!</div>';try{fbq&&fbq('track','Lead')}catch(e){}})
.catch(function(x){er.textContent=x.message||'Chưa gửi được, thử lại giúp em.';er.hidden=false;b.disabled=false;b.textContent='Gửi — nhận tư vấn miễn phí'})};
})();
</script></body></html>`;
}
function notFound(origin) {
  return new Response(`<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Trang không còn</title>
<style>body{font:16px/1.6 system-ui,sans-serif;background:#0e1513;color:#eef4f1;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px;text-align:center}a{color:#F1B23C;font-weight:700}</style></head>
<body><div><h1>Căn này không còn hiển thị</h1><p>Có thể căn đã bán hoặc môi giới đã ẩn trang.</p><p><a href="${origin}/gioi-thieu.html">Vị Trí Studio</a></p></div></body></html>`,
  { status: 404, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' } });
}
export async function handleCan(request) {
  const url = new URL(request.url);
  const slug = (url.pathname.match(/^\/can\/([a-z0-9]{5,12})\/?$/) || [])[1];
  if (!slug) return notFound(url.origin);
  // Môi giới xem thử từ app (?xem=1) thì không tính lượt xem
  const p = await rpc('vt_page_public', { p_slug: slug, p_count: url.searchParams.get('xem') !== '1' }).catch(() => null);
  if (!p) return notFound(url.origin);
  return new Response(pageHtml(p, url.origin), {
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
  });
}
export async function handlePageEvent(request) {
  if (request.method !== 'POST') return json({ ok: false }, 405);
  const b = await request.text().then(t => JSON.parse(t)).catch(() => null);
  if (!b?.slug || !['call', 'zalo'].includes(b.kind)) return json({ ok: false }, 400);
  await rpc('vt_page_event', { p_slug: String(b.slug).slice(0, 20), p_kind: b.kind }).catch(() => {});
  return json({ ok: true });
}
// Nút "Gọi" trong tin nhắn Telegram (Telegram không mở link tel: trực tiếp)
export function handleCallLink(request) {
  const n = decodeURIComponent(new URL(request.url).pathname.replace(/^\/goi\//, '')).replace(/[^0-9+]/g, '').slice(0, 15);
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gọi ${n}</title>
<style>body{font:18px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0}a{background:#16a34a;color:#fff;padding:16px 28px;border-radius:14px;text-decoration:none;font-weight:800}</style>
<a href="tel:${n}">📞 Gọi ${n}</a><script>location.href='tel:${n}'</script>`, { headers: { 'content-type': 'text/html; charset=utf-8' } });
}
