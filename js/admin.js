// Trang quản trị: đơn hàng, khách hàng, giao dịch ngân hàng, cài đặt và gói giá.
// Mọi thao tác đi qua hàm vt_admin_* trên Supabase, kiểm tra mã quản trị phía cơ sở dữ liệu.
import { rpc, money } from './account.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const KEY = 'vitri.admin.key';
let adminKey = '';
let setupMode = false;
const fmt = d => {
  if (!d) return '';
  const x = new Date(d);
  return `${String(x.getHours()).padStart(2, '0')}:${String(x.getMinutes()).padStart(2, '0')} ${String(x.getDate()).padStart(2, '0')}/${String(x.getMonth() + 1).padStart(2, '0')}/${String(x.getFullYear()).slice(2)}`;
};
const BANKS = [
  ['970422', 'MB Bank'], ['970436', 'Vietcombank'], ['970407', 'Techcombank'], ['970415', 'VietinBank'], ['970418', 'BIDV'],
  ['970405', 'Agribank'], ['970416', 'ACB'], ['970432', 'VPBank'], ['970423', 'TPBank'], ['970403', 'Sacombank'],
  ['970441', 'VIB'], ['970437', 'HDBank'], ['970448', 'OCB'], ['970443', 'SHB'], ['970426', 'MSB'], ['970431', 'Eximbank'],
  ['970440', 'SeABank'], ['970449', 'LPBank'], ['970428', 'Nam A Bank'], ['970452', 'KienlongBank'], ['970454', 'BVBank (Timo)'],
];

let toastTimer;
function toast(msg, ms = 2800) {
  const el = $('toast');
  el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}
async function call(fn, args = {}) {
  try { return await rpc(fn, { p_key: adminKey, ...args }); }
  catch (e) { if (e.hint === 'ADMIN') logout(); throw e; }
}

// ---------- Đăng nhập ----------
async function showLogin() {
  $('app').hidden = true; $('logoutBtn').hidden = true; $('loginBox').hidden = false;
  try {
    const st = await rpc('vt_admin_status');
    setupMode = !st.has_key;
  } catch (e) { $('loginMsg').textContent = e.message; }
  $('loginTitle').textContent = setupMode ? 'Tạo mã quản trị' : 'Đăng nhập quản trị';
  $('loginHint').textContent = setupMode ? 'Lần đầu sử dụng: đặt mã quản trị (ít nhất 10 ký tự). Chỉ người có mã này vào được trang quản trị.' : '';
  $('key2Field').hidden = !setupMode;
  $('keyInput').autocomplete = setupMode ? 'new-password' : 'current-password';
  $('loginBtn').textContent = setupMode ? 'Tạo mã và vào trang quản trị' : 'Đăng nhập';
  $('keyInput').focus();
}
async function submitLogin(e) {
  e.preventDefault();
  const k = $('keyInput').value;
  const msg = $('loginMsg');
  msg.textContent = '';
  try {
    if (setupMode) {
      if (k.length < 10) { msg.textContent = 'Mã quản trị cần ít nhất 10 ký tự.'; return; }
      if (k !== $('key2Input').value) { msg.textContent = 'Hai lần nhập chưa khớp.'; return; }
      await rpc('vt_admin_setup', { p_new_key: k });
    }
    adminKey = k;
    await call('vt_admin_overview');
    try { sessionStorage.setItem(KEY, k); } catch { /* bỏ qua */ }
    $('keyInput').value = ''; $('key2Input').value = '';
    enter();
  } catch (err) { msg.textContent = err.message; adminKey = ''; }
}
function logout() {
  adminKey = '';
  try { sessionStorage.removeItem(KEY); } catch { /* bỏ qua */ }
  showLogin();
}
function enter() {
  $('loginBox').hidden = true; $('app').hidden = false; $('logoutBtn').hidden = false;
  loadStats(); loadOrders();
}

// ---------- Tổng quan ----------
async function loadStats() {
  try {
    const s = await call('vt_admin_overview');
    const items = [
      [s.users, 'Khách hàng', ''], [s.users_7d, 'Mới 7 ngày', ''], [s.paying_users, 'Đã từng trả tiền', ''],
      [money(s.revenue_month), 'Doanh thu tháng này', ''], [money(s.revenue_total), 'Tổng doanh thu', ''],
      [s.orders_pending, 'Đơn chờ thanh toán', s.orders_pending ? 'warn' : ''], [s.exports_today, 'Video xuất hôm nay', ''],
      [s.exports_total, 'Tổng video đã xuất', ''], [Number(s.tts_chars_month).toLocaleString('vi-VN'), 'Ký tự giọng AI tháng này', ''],
      [s.unmatched, 'Tiền vào chưa khớp đơn', s.unmatched ? 'warn' : ''], [s.webhook_ready ? 'Đã bật' : 'Chưa bật', 'Tự xác nhận SePay', s.webhook_ready ? '' : 'warn'],
    ];
    $('stats').innerHTML = items.map(([v, l, c]) => `<div class="stat ${c}"><b>${esc(v)}</b><span>${esc(l)}</span></div>`).join('');
  } catch (e) { toast(e.message); }
}

// ---------- Đơn hàng ----------
const ST = { pending: 'Chờ thanh toán', paid: 'Đã thanh toán', cancelled: 'Đã huỷ' };
// Đơn bỏ ngang (đã tạo, chưa chuyển khoản): nút gọi / nhắn Zalo / email để Giang chăm sóc chốt đơn
function contactBtns(login, code, amount) {
  const phone = /^0\d{9}$/.test(login || '') ? login : '';
  const msg = encodeURIComponent(`Chào anh/chị, em là Vị Trí Studio. Em thấy đơn ${code} (${money(amount)}) chưa thanh toán xong, anh/chị cần em hỗ trợ chuyển khoản không ạ?`);
  return phone
    ? `<a class="btn btn-quiet" href="tel:${phone}">Gọi</a><a class="btn btn-quiet" href="https://zalo.me/${phone}" target="_blank" rel="noopener">Zalo</a>`
    : login && login.includes('@') ? `<a class="btn btn-quiet" href="mailto:${esc(login)}?subject=${encodeURIComponent('Hỗ trợ thanh toán đơn ' + code)}&body=${msg}">Email</a>` : '';
}
async function loadOrders() {
  const tb = $('orderRows');
  tb.innerHTML = '<tr><td colspan="7" class="muted">Đang tải…</td></tr>';
  try {
    const rows = await call('vt_admin_orders', { p_status: $('orderStatus').value || null, p_q: $('orderQ').value.trim() || null });
    tb.innerHTML = rows.map(o => `<tr>
      <td class="num"><strong>${esc(o.code)}</strong></td>
      <td>${esc(o.name || '—')}<span class="sub">${esc(o.login)}</span></td>
      <td>${esc(o.package_name)}</td>
      <td class="num">${money(o.amount)}${o.paid_amount && o.paid_amount !== o.amount ? `<span class="sub">nhận ${money(o.paid_amount)}</span>` : ''}</td>
      <td><span class="badge ${o.status}">${ST[o.status] || o.status}</span>${o.paid_via ? `<span class="sub">${esc(o.paid_via)}${o.paid_at ? ' · ' + fmt(o.paid_at) : ''}</span>` : ''}</td>
      <td class="num">${fmt(o.created_at)}</td>
      <td><div class="acts">${o.status === 'pending' ? contactBtns(o.login, o.code, o.amount) : ''}${o.status !== 'paid' ? `<button class="btn btn-primary" data-paid="${esc(o.code)}" type="button">Đã nhận tiền</button>` : ''}${o.status === 'pending' ? `<button class="btn btn-quiet" data-cancel="${esc(o.code)}" type="button">Huỷ</button>` : ''}</div></td>
    </tr>`).join('') || '<tr><td colspan="7" class="muted">Không có đơn nào.</td></tr>';
  } catch (e) { tb.innerHTML = `<tr><td colspan="7" class="hint err">${esc(e.message)}</td></tr>`; }
}
let armed = null;
async function orderAction(e) {
  const b = e.target.closest('button[data-paid], button[data-cancel]');
  if (!b) return;
  const code = b.dataset.paid || b.dataset.cancel;
  const key = (b.dataset.paid ? 'paid:' : 'cancel:') + code;
  // Bấm hai lần để chắc chắn (không dùng hộp thoại của trình duyệt)
  if (armed !== key) {
    armed = key;
    b.textContent = b.dataset.paid ? 'Bấm lần nữa để xác nhận' : 'Bấm lần nữa để huỷ';
    setTimeout(() => { if (armed === key) { armed = null; loadOrders(); } }, 4000);
    return;
  }
  armed = null;
  b.disabled = true;
  try {
    if (b.dataset.paid) { await call('vt_admin_mark_paid', { p_code: code }); toast(`Đã xác nhận ${code}, lượt đã cộng cho khách.`); }
    else { await call('vt_admin_cancel_order', { p_code: code }); toast(`Đã huỷ ${code}.`); }
    loadOrders(); loadStats();
  } catch (err) { toast(err.message, 4000); b.disabled = false; }
}

// ---------- Khách hàng ----------
let users = [];
async function loadUsers() {
  const tb = $('userRows');
  tb.innerHTML = '<tr><td colspan="9" class="muted">Đang tải…</td></tr>';
  try {
    users = await call('vt_admin_users', { p_q: $('userQ').value.trim() || null });
    tb.innerHTML = users.map(u => `<tr data-row="${u.id}">
      <td>${esc(u.name || '—')}<span class="sub">${esc(u.login)}</span>${u.note ? `<span class="sub">📝 ${esc(u.note)}</span>` : ''}</td>
      <td class="num">${u.credits}</td>
      <td class="num">${u.unlimited ? fmt(u.unlimited_until) : '<span class="muted">—</span>'}</td>
      <td class="num">${u.exports}</td>
      <td class="num">${money(u.paid_total)}</td>
      <td class="num">${u.invited ? `mời ${u.invited}` : '—'}${u.invited_by ? `<span class="sub">do ${esc(u.invited_by)} mời</span>` : ''}${u.ref_code ? `<span class="sub mono">mã ${esc(u.ref_code)}</span>` : ''}</td>
      <td class="num">${fmt(u.created_at)}<span class="sub">vào lần cuối ${fmt(u.last_login) || '—'}</span></td>
      <td><span class="badge ${u.status}">${u.status === 'active' ? 'Hoạt động' : 'Đã khoá'}</span></td>
      <td><button class="btn btn-quiet" type="button" data-edit="${u.id}">Sửa</button></td>
    </tr>`).join('') || '<tr><td colspan="9" class="muted">Chưa có khách hàng.</td></tr>';
  } catch (e) { tb.innerHTML = `<tr><td colspan="9" class="hint err">${esc(e.message)}</td></tr>`; }
}
function genPassword() {
  const a = 'abcdefghjkmnpqrstuvwxyz23456789';
  const r = crypto.getRandomValues(new Uint8Array(8));
  return Array.from(r, x => a[x % a.length]).join('');
}
function openUserEdit(id) {
  document.querySelector('tr.edit-row')?.remove();
  const u = users.find(x => x.id === id);
  const row = document.querySelector(`tr[data-row="${id}"]`);
  if (!u || !row) return;
  row.insertAdjacentHTML('afterend', `<tr class="edit-row"><td colspan="9">
    <div class="edit-grid">
      <label class="field"><span class="field-label">Cộng/trừ lượt</span><input class="input" type="number" data-f="credits" value="0"></label>
      <label class="field"><span class="field-label">Cộng/trừ ngày không giới hạn</span><input class="input" type="number" data-f="days" value="0"></label>
      <label class="field"><span class="field-label">Lý do (khách thấy trong lịch sử)</span><input class="input" data-f="reason" placeholder="Tặng thêm, bù lỗi…"></label>
      <button class="btn btn-primary" type="button" data-do="adjust">Lưu lượt</button>
    </div>
    <div class="edit-grid" style="margin-top:10px">
      <label class="field"><span class="field-label">Ghi chú nội bộ</span><input class="input" data-f="note" value="${esc(u.note)}"></label>
      <button class="btn btn-quiet" type="button" data-do="note">Lưu ghi chú</button>
      <button class="btn btn-quiet" type="button" data-do="reset">Đặt lại mật khẩu</button>
      <button class="btn btn-quiet" type="button" data-do="${u.status === 'active' ? 'lock' : 'unlock'}">${u.status === 'active' ? 'Khoá tài khoản' : 'Mở khoá'}</button>
    </div>
    <p class="hint" data-f="msg" style="margin-top:8px"></p>
    <div class="xhist" data-f="hist"><p class="hint">Đang tải lịch sử lượt & xuất video…</p></div>
  </td></tr>`);
  const er = row.nextElementSibling;
  loadExportHistory(u, er.querySelector('[data-f="hist"]'));
  er.addEventListener('click', async e => {
    const b = e.target.closest('button[data-do]');
    if (!b) return;
    const f = n => er.querySelector(`[data-f="${n}"]`);
    const msg = f('msg');
    b.disabled = true;
    try {
      if (b.dataset.do === 'adjust') {
        const c = parseInt(f('credits').value, 10) || 0, d = parseInt(f('days').value, 10) || 0;
        if (!c && !d) { msg.textContent = 'Nhập số lượt hoặc số ngày.'; return; }
        const p = await call('vt_admin_adjust', { p_user: id, p_credits: c, p_days: d, p_note: f('reason').value.trim() });
        msg.textContent = `Đã lưu. Khách còn ${p.credits} lượt${p.unlimited ? ', không giới hạn tới ' + fmt(p.unlimited_until) : ''}.`;
      } else if (b.dataset.do === 'note') {
        await call('vt_admin_user_update', { p_user: id, p_note: f('note').value });
        msg.textContent = 'Đã lưu ghi chú.';
      } else if (b.dataset.do === 'reset') {
        const pw = genPassword();
        await call('vt_admin_user_update', { p_user: id, p_password: pw });
        msg.innerHTML = `Mật khẩu mới: <span class="code">${pw}</span>. Gửi cho khách và nhắc khách đổi lại trong app.`;
      } else {
        await call('vt_admin_user_update', { p_user: id, p_status: b.dataset.do === 'lock' ? 'locked' : 'active' });
        msg.textContent = b.dataset.do === 'lock' ? 'Đã khoá, khách bị đăng xuất.' : 'Đã mở khoá.';
      }
      const keep = msg.innerHTML;
      await loadUsers();
      openUserEdit(id);
      document.querySelector('tr.edit-row [data-f="msg"]').innerHTML = keep;
    } catch (err) { msg.textContent = err.message; }
    finally { b.disabled = false; }
  });
}

// ---------- Lịch sử lượt & xuất video của 1 khách (30/11) ----------
// Để Giang giải thích nhanh cho khách: đã cộng bao nhiêu lượt, trừ bao nhiêu, xuất xong mấy video, mấy lần xuất KHÔNG xong
// (văng / lỗi / huỷ — không trừ lượt). Lý do văng do app ghi từ 30/11 (vt_export_abort2), trước đó chỉ ghi "dừng giữa chừng".
const DEV = { ip: 'iPhone', an: 'Android', any: 'Android ít RAM', pc: 'máy tính' };
function failWhy(note) {
  const r = String(note || '').replace(/^abort:?/, '').trim();
  if (!r) return 'Dừng giữa chừng (văng / tắt trang)';
  let m = r.match(/^van (\S+) (\w+) (\d+)/);
  if (m) return `Máy văng khi xuất được ${m[1]} (${DEV[m[2]] || m[2]}, ${m[3]}p)`;
  m = r.match(/^tat (\S+)/);
  if (m) return `Khách tắt / rời trang lúc ${m[1]}`;
  if (r === 'huy') return 'Khách bấm huỷ';
  if (r === 'dung') return 'Dừng giữa chừng (văng / tắt trang)';
  if (r.startsWith('loi')) return 'Báo lỗi: ' + r.replace(/^loi:?\s*/, '');
  return r;
}
function exportStory(u, h) {
  const live = h.unlimited_until && new Date(h.unlimited_until) > Date.now();
  const paidDone = h.done - h.done_free;
  const lines = [
    `Chào ${u.name ? 'anh/chị ' + u.name : 'anh/chị'}, em kiểm tra tài khoản ${u.login} trên Vị Trí Studio như sau:`,
    `• Tổng lượt đã cộng: ${h.added} lượt (gồm lượt dùng thử, lượt mua${h.removed ? `; đã điều chỉnh bớt ${h.removed}` : ''}).`,
    `• Đã trừ ${h.charged} lượt${h.charged_tts ? ` (trong đó ${h.charged_tts} lượt trừ lúc tạo giọng theo cách tính cũ trước 25/11)` : ''}.`,
    `• Xuất xong ${h.done} video cho ${h.houses || '?'} căn: ${paidDone} lần trừ lượt, ${h.done_free} lần xuất lại miễn phí (sửa căn trong vòng vài giờ sau lần xuất đầu không trừ thêm).`,
  ];
  if (h.fail) lines.push(`• ${h.fail} lần xuất KHÔNG xong (máy văng / lỗi / huỷ): app KHÔNG trừ lượt những lần này.`);
  lines.push(live ? `• Hiện đang dùng gói không giới hạn tới ${fmt(h.unlimited_until)}.` : `• Hiện còn ${h.credits} lượt.`);
  if (h.fail7) lines.push('Nếu điện thoại hay văng khi xuất: anh/chị tắt bớt app khác, giữ màn hình sáng, chọn chất lượng 720p; hoặc đăng nhập cùng tài khoản trên máy tính để xuất nhanh và ổn định hơn ạ.');
  return lines.join('\n');
}
async function loadExportHistory(u, box) {
  if (!box) return;
  try {
    const h = await call('vt_admin_user_exports', { p_user: u.id });
    const ev = (h.events || []).slice(0, 30).map(e => {
      const at = fmt(e.at), loc = e.lat ? ` <span class="muted">· ${e.lat},${e.lng}</span>` : '';
      if (e.t === 'grant') return `<li>${at} — <b>+${e.cr}</b> ${esc(e.note || 'Cộng lượt')}</li>`;
      if (e.t === 'fail') return `<li class="x-fail">${at} — ❌ Xuất không xong, không trừ lượt: ${esc(failWhy(e.note))}${loc}</li>`;
      return `<li>${at} — ✅ ${esc(e.note || 'Xuất video')}${e.ch && e.cr > 0 ? ` <b>−${e.cr}</b>` : ' <span class="muted">(không trừ)</span>'}${loc}</li>`;
    }).join('');
    box.innerHTML = `<div class="x-sum">
        <span><b>${h.added}</b> lượt đã cộng</span><span><b>${h.charged}</b> lượt đã trừ</span>
        <span><b>${h.done}</b> lần xuất xong <em>(${h.done - h.done_free} trừ lượt · ${h.done_free} xuất lại miễn phí · ${h.houses} căn)</em></span>
        <span class="${h.fail7 ? 'x-bad' : ''}"><b>${h.fail}</b> lần xuất không xong <em>(7 ngày: ${h.fail7}, không trừ lượt)</em></span>
        <button type="button" class="btn btn-quiet" data-f="story">📋 Chép giải thích cho khách</button>
      </div>
      <details class="x-list"><summary>Xem lịch sử chi tiết (60 ngày)</summary><ul>${ev || '<li class="muted">Chưa có.</li>'}</ul></details>`;
    box.querySelector('[data-f="story"]').onclick = async e => {
      const msg = exportStory(u, h);
      try { await navigator.clipboard.writeText(msg); e.target.textContent = 'Đã chép ✓'; }
      catch { prompt('Chép giải thích:', msg); }
    };
  } catch (e) {
    box.innerHTML = /function|không tồn tại|Could not find/i.test(e.message || '')
      ? '<p class="hint">Chưa bật mục lịch sử xuất video (cần chạy migration vt_export_history).</p>'
      : `<p class="hint err">${esc(e.message)}</p>`;
  }
}

// ---------- Giao dịch ngân hàng ----------
async function loadPayments() {
  const tb = $('payRows');
  tb.innerHTML = '<tr><td colspan="5" class="muted">Đang tải…</td></tr>';
  try {
    const rows = await call('vt_admin_payments');
    tb.innerHTML = rows.map(p => `<tr><td class="num">${fmt(p.at)}</td><td class="num">${money(p.amount)}</td><td>${esc(p.content)}</td><td class="num">${esc(p.code || '')}</td><td><span class="badge ${esc(p.result)}">${esc(p.result || '')}</span></td></tr>`).join('')
      || '<tr><td colspan="5" class="muted">Chưa có giao dịch nào được báo về.</td></tr>';
  } catch (e) { tb.innerHTML = `<tr><td colspan="5" class="hint err">${esc(e.message)}</td></tr>`; }
}

// ---------- Cài đặt & gói ----------
function pkgRow(p = {}) {
  const isNew = !p.id;
  return `<div class="pkg-edit" data-pkg="${esc(p.id || '')}">
    <input class="input mono" data-k="id" value="${esc(p.id || '')}" ${isNew ? 'placeholder="goi50"' : 'readonly'}>
    <input class="input" data-k="name" value="${esc(p.name || '')}" placeholder="Tên gói">
    <input class="input" data-k="description" value="${esc(p.description || '')}" placeholder="Mô tả ngắn">
    <input class="input mono" data-k="price_vnd" type="number" min="1000" step="1000" value="${p.price_vnd ?? ''}">
    <input class="input mono" data-k="credits" type="number" min="0" value="${p.credits ?? 0}">
    <input class="input mono" data-k="days" type="number" min="0" value="${p.days ?? 0}">
    <input class="input mono" data-k="sort" type="number" value="${p.sort ?? 0}">
    <div class="acts">
      <label class="check"><input type="checkbox" data-k="active" ${p.active !== false ? 'checked' : ''}> Đang bán</label>
      <label class="check"><input type="checkbox" data-k="highlight" ${p.highlight ? 'checked' : ''}> Nổi bật</label>
      <button class="btn btn-primary" type="button" data-save>Lưu</button>
    </div>
  </div>`;
}
async function loadSettings() {
  try {
    const r = await call('vt_admin_settings');
    const c = r.config;
    $('cBank').innerHTML = BANKS.map(([bin, n]) => `<option value="${bin}">${n}</option>`).join('')
      + (BANKS.some(b => b[0] === c.bank_bin) ? '' : `<option value="${esc(c.bank_bin)}">${esc(c.bank_name)} (${esc(c.bank_bin)})</option>`);
    $('cBank').value = c.bank_bin;
    $('cAcc').value = c.bank_account; $('cHolder').value = c.bank_holder; $('cZalo').value = c.zalo_url;
    $('cTrial').value = c.trial_credits; $('cReexp').value = c.reexport_hours; $('cRedoExp').value = c.redo_exports ?? 3; $('cRedoTts').value = c.redo_tts ?? 3; $('cTts').value = c.tts_daily_chars;
    $('cUnl').value = c.unlimited_daily_exports; $('cIp').value = c.signup_per_ip_day;
    $('cGuard').checked = c.trial_guard !== false;
    $('cRef').value = c.ref_bonus ?? 2; $('cRefMax').value = c.ref_max_month ?? 30;
    $('cPromo').value = c.promo_percent ?? 25; $('cPromoH').value = c.promo_hours ?? 24;
    $('cHook').value = ''; $('cNewKey').value = '';
    $('hookUrl').textContent = location.origin + '/api/sepay';
    $('hookState').textContent = c.webhook_ready ? 'đã đặt khoá, đang tự xác nhận' : 'chưa đặt khoá (đơn phải xác nhận tay)';
    $('pkgRows').innerHTML = r.packages.map(pkgRow).join('');
  } catch (e) { toast(e.message, 4000); }
}
async function saveConfig(e) {
  e.preventDefault();
  const sel = $('cBank');
  // Ô số để trống thì giữ nguyên giá trị cũ (không lưu thành 0)
  const num = id => { const v = $(id).value.trim(); return v === '' ? null : Math.round(Number(v)); };
  const p = {
    bank_bin: sel.value, bank_name: sel.options[sel.selectedIndex]?.text.replace(/\s*\(\d+\)$/, '') || '',
    bank_account: $('cAcc').value.trim(), bank_holder: $('cHolder').value.trim(), zalo_url: $('cZalo').value.trim(),
    trial_credits: num('cTrial'), reexport_hours: num('cReexp'), redo_exports: num('cRedoExp'), redo_tts: num('cRedoTts'), tts_daily_chars: num('cTts'),
    unlimited_daily_exports: num('cUnl'), signup_per_ip_day: num('cIp'),
    ref_bonus: num('cRef'), ref_max_month: num('cRefMax'), trial_guard: $('cGuard').checked,
    promo_percent: num('cPromo'), promo_hours: num('cPromoH'),
  };
  const warn = [];
  if (p.tts_daily_chars !== null && p.tts_daily_chars < 3000) warn.push('Giới hạn ký tự giọng AI nên từ 3.000 trở lên (1 video cần khoảng 1.000–1.500 ký tự).');
  if (p.unlimited_daily_exports !== null && p.unlimited_daily_exports < 1) warn.push('Gói không giới hạn cần ít nhất 1 video/ngày.');
  if (p.signup_per_ip_day !== null && p.signup_per_ip_day < 1) warn.push('Số tài khoản mới mỗi mạng cần ít nhất 1.');
  if (warn.length) { $('cfgMsg').textContent = warn.join(' '); $('cfgMsg').className = 'hint err'; return; }
  const hook = $('cHook').value.trim();
  const nk = $('cNewKey').value;
  if (hook && hook.length < 8) { $('cfgMsg').textContent = 'Khoá webhook cần ít nhất 8 ký tự.'; return; }
  if (nk && nk.length < 10) { $('cfgMsg').textContent = 'Mã quản trị mới cần ít nhất 10 ký tự.'; return; }
  if (hook) p.webhook_key = hook;
  if (nk) p.new_admin_key = nk;
  try {
    await call('vt_admin_save_config', { p });
    if (nk) { adminKey = nk; try { sessionStorage.setItem(KEY, nk); } catch { /* bỏ qua */ } }
    $('cfgMsg').textContent = 'Đã lưu.';
    $('cfgMsg').className = 'hint ok';
    loadSettings(); loadStats();
  } catch (err) { $('cfgMsg').textContent = err.message; $('cfgMsg').className = 'hint err'; }
}
async function savePackage(e) {
  const b = e.target.closest('button[data-save]');
  if (!b) return;
  await savePkgRow(b.closest('.pkg-edit'));
}
// Bấm tick "Đang bán"/"Nổi bật" là lưu luôn gói đó (gói đã có mã)
function pkgToggle(e) {
  const c = e.target.closest('input[type="checkbox"][data-k]');
  if (!c) return;
  const row = c.closest('.pkg-edit');
  if (row.dataset.pkg) savePkgRow(row);
}
async function savePkgRow(row) {
  const v = k => row.querySelector(`[data-k="${k}"]`);
  const p = {
    id: v('id').value.trim().toLowerCase(), name: v('name').value.trim(), description: v('description').value.trim(),
    price_vnd: parseInt(v('price_vnd').value, 10), credits: parseInt(v('credits').value, 10) || 0, days: parseInt(v('days').value, 10) || 0,
    sort: parseInt(v('sort').value, 10) || 0, active: v('active').checked, highlight: v('highlight').checked,
  };
  if (!p.price_vnd || p.price_vnd < 1000) { $('pkgMsg').textContent = 'Nhập giá gói (đồng).'; return; }
  if (!p.credits && !p.days) { $('pkgMsg').textContent = 'Gói cần có số lượt hoặc số ngày.'; return; }
  try {
    await call('vt_admin_save_package', { p });
    $('pkgMsg').textContent = `Đã lưu gói ${p.name || p.id}.`;
    $('pkgMsg').className = 'hint ok';
    loadSettings();
  } catch (err) { $('pkgMsg').textContent = err.message; $('pkgMsg').className = 'hint err'; }
}

// ---------- Phễu & chăm sóc ----------
let funDays = 30;
const pct = (a, b) => (b > 0 ? Math.round(100 * a / b) + '%' : '—');
const SRC_NAME = { facebook: 'Facebook', tiktok: 'TikTok', google: 'Google', zalo: 'Zalo', youtube: 'YouTube', 'truc-tiep': 'Trực tiếp / không rõ', 'khong-ro': 'Trước khi đo nguồn', 'gioi-thieu-ban': 'Bạn bè giới thiệu', 'app-da-cai': 'Mở từ app đã cài' };
async function loadFunnel() {
  const steps = $('funSteps');
  steps.innerHTML = '<p class="hint">Đang tải…</p>';
  try {
    const f = await call('vt_admin_funnel', { p_days: funDays });
    const card = (n, label, sub, cls = '') => `<div class="fun-step ${cls}"><b>${n}</b><span>${label}</span>${sub ? `<em>${sub}</em>` : ''}</div>`;
    steps.innerHTML = [
      card(Number(f.visits_landing).toLocaleString('vi-VN'), 'Lượt vào trang giới thiệu'),
      card(Number(f.visits_app).toLocaleString('vi-VN'), 'Lượt vào app', f.opens_installed ? `${f.opens_installed} lượt mở từ app đã cài` : ''),
      card(f.installs ?? 0, 'Lượt cài app', 'Android, máy tính (iPhone không báo)'),
      card(f.signups, 'Đăng ký mới', f.visits_landing ? `${pct(f.signups, f.visits_landing)} so với lượt vào trang giới thiệu` : ''),
      card(f.exported, 'Đã xuất video', `${pct(f.exported, f.signups)} người đăng ký`),
      card(f.paid, 'Đã mua gói', `${pct(f.paid, f.signups)} người đăng ký`),
      card(money(f.revenue), `Doanh thu ${f.days} ngày`, `${f.orders_paid} đơn đã trả`, 'money'),
      card(f.ref_signups, 'Đăng ký qua giới thiệu', f.signups ? `${pct(f.ref_signups, f.signups)} người đăng ký` : ''),
    ].join('');
    const rows = {};
    for (const v of f.visit_sources) rows[v.source] = { source: v.source, landing: v.landing, app: v.app, signups: 0, exported: 0, paid: 0 };
    for (const u of f.by_source) rows[u.source] = { landing: 0, app: 0, ...(rows[u.source] || {}), source: u.source, signups: u.signups, exported: u.exported, paid: u.paid };
    const list = Object.values(rows).sort((a, b) => b.signups - a.signups || (b.landing + b.app) - (a.landing + a.app));
    $('funSrc').innerHTML = list.map(r => `<tr><td>${esc(SRC_NAME[r.source] || r.source)}</td><td class="num">${r.landing}</td><td class="num">${r.app}</td><td class="num">${r.signups}</td><td class="num">${r.exported}</td><td class="num">${r.paid}</td><td class="num">${pct(r.paid, r.signups)}</td></tr>`).join('')
      || '<tr><td colspan="7" class="muted">Chưa có dữ liệu.</td></tr>';
    const maxV = Math.max(1, ...f.daily.map(d => d.visits));
    $('funDaily').innerHTML = f.daily.map(d => `<tr><td class="num">${String(d.day).split('-').reverse().join('/')}</td><td class="num">${d.visits}<span class="mini-bar" style="width:${Math.round(80 * d.visits / maxV)}px"></span></td><td class="num">${d.installs ?? 0}</td><td class="num">${d.signups}</td><td class="num">${d.exports}</td><td class="num">${d.paid}</td></tr>`).join('');
  } catch (e) { steps.innerHTML = `<p class="hint err">${esc(e.message)}</p>`; }
  loadFollowups();
  loadDormant();
  loadMapUsage();
}
const MAP_NAME = { 'vietmap-route': 'Vietmap · đường đi (tính phí)', 'vietmap-reverse': 'Vietmap · tên xã/tỉnh (tính phí)', 'vietmap-loi': 'Vietmap lỗi / hết lượt (đã chuyển dự phòng)',
  cache: 'Bộ nhớ đệm (miễn phí)', osrm: 'OSRM · đường đi (miễn phí)', nominatim: 'OpenStreetMap · địa chỉ, ranh KCN (miễn phí)', photon: 'Photon · tìm địa điểm (miễn phí)' };
async function loadMapUsage() {
  const tb = $('mapRows');
  try {
    const rows = await call('vt_admin_map_usage');
    tb.innerHTML = rows.map(r => `<tr><td>${esc(MAP_NAME[r.source] || r.source)}</td><td class="num">${Number(r.today).toLocaleString('vi-VN')}</td><td class="num">${Number(r.month).toLocaleString('vi-VN')}</td></tr>`).join('')
      || '<tr><td colspan="3" class="muted">Chưa có lượt gọi nào trong tháng.</td></tr>';
  } catch (e) { tb.innerHTML = `<tr><td colspan="3" class="hint err">${esc(e.message)}</td></tr>`; }
}
async function loadFollowups() {
  const tb = $('funFollow');
  tb.innerHTML = '<tr><td colspan="6" class="muted">Đang tải…</td></tr>';
  try {
    const list = await call('vt_admin_followups');
    tb.innerHTML = list.map(u => {
      const phone = /^0\d{9}$/.test(u.login) ? u.login : '';
      const contact = phone ? `<a class="btn btn-quiet" href="https://zalo.me/${phone}" target="_blank" rel="noopener">Nhắn Zalo</a>`
        : `<a class="btn btn-quiet" href="mailto:${esc(u.login)}">Gửi email</a>`;
      return `<tr><td>${esc(u.name || '—')}<span class="sub">${esc(u.login)}</span>${u.note ? `<span class="sub">📝 ${esc(u.note)}</span>` : ''}</td>
        <td class="num">${u.credits}</td><td class="num">${u.exports}</td><td class="num">${fmt(u.last_export)}</td>
        <td>${esc(SRC_NAME[u.source] || u.source || '—')}</td><td><div class="acts">${contact}</div></td></tr>`;
    }).join('') || '<tr><td colspan="6" class="muted">Chưa có khách nào cần chăm sóc.</td></tr>';
  } catch (e) { tb.innerHTML = `<tr><td colspan="6" class="hint err">${esc(e.message)}</td></tr>`; }
}

// Khách ĐÃ TRẢ TIỀN mà ≥ 7 ngày không xuất/tạo giọng (2/11): tin nhắn soạn sẵn theo lượt còn lại để Giang chép rồi nhắn Zalo
function dormantMsg(u) {
  const live = u.unlimited_until && new Date(u.unlimited_until) > Date.now();
  const left = live ? `Gói không giới hạn của anh/chị còn hạn tới ${new Date(u.unlimited_until).toLocaleDateString('vi-VN')}`
    : u.credits > 0 ? `Tài khoản của anh/chị còn ${u.credits} lượt video` : '';
  const nm = (u.name || '').trim();
  const hi = !nm ? 'Chào anh/chị' : /^(anh|chị|chi|cô|chú|em)\s/i.test(nm) ? 'Chào ' + nm : 'Chào anh/chị ' + nm; // tên đã có "Anh …" thì không lặp
  return `${hi}, em là Vị Trí Studio ạ. ${left ? left + '. ' : ''}`
    + 'Tuần này anh/chị có căn mới không ạ? Chỉ cần dán link Google Maps của căn vào vitristudio.com là có video vị trí trong khoảng 2 phút'
    + (u.page_views > 0 ? `, kèm trang web căn (các trang của anh/chị đã có ${u.page_views} lượt xem)` : '')
    + '. Anh/chị gửi em link căn, em làm giúp luôn ạ.';
}
async function loadDormant() {
  const tb = $('funDormant');
  if (!tb) return;
  tb.innerHTML = '<tr><td colspan="6" class="muted">Đang tải…</td></tr>';
  try {
    const list = await call('vt_admin_dormant', { p_days: 7 });
    tb.innerHTML = list.map((u, i) => {
      const phone = /^0\d{9}$/.test(u.login) ? u.login : '';
      const msg = dormantMsg(u);
      const contact = phone ? `<a class="btn btn-quiet" href="https://zalo.me/${phone}" target="_blank" rel="noopener">Nhắn Zalo</a>`
        : u.login.includes('@') ? `<a class="btn btn-quiet" href="mailto:${esc(u.login)}?subject=${encodeURIComponent('Vị Trí Studio — căn mới tuần này?')}&body=${encodeURIComponent(msg)}">Gửi email</a>` : '';
      const live = u.unlimited_until && new Date(u.unlimited_until) > Date.now();
      return `<tr><td>${esc(u.name || '—')}<span class="sub">${esc(u.login)}${u.tg ? ' · có Telegram' : ''}</span>${u.note ? `<span class="sub">📝 ${esc(u.note)}</span>` : ''}</td>
        <td class="num">${live ? 'Không giới hạn' : u.credits}</td><td class="num">${money(u.paid_total)}</td><td class="num">${u.exports}</td>
        <td class="num">${u.last_use ? fmt(u.last_use) : '—'}</td>
        <td><div class="acts"><button type="button" class="btn btn-quiet" data-dmsg="${i}">Chép tin nhắn</button>${contact}</div></td></tr>`;
    }).join('') || '<tr><td colspan="6" class="muted">Khách đã trả tiền đều đang dùng đều. 👍</td></tr>';
    tb.onclick = async e => {
      const b = e.target.closest('[data-dmsg]');
      if (!b) return;
      const msg = dormantMsg(list[+b.dataset.dmsg]);
      try { await navigator.clipboard.writeText(msg); b.textContent = 'Đã chép ✓'; }
      catch { prompt('Chép tin nhắn:', msg); }
    };
  } catch (e) { tb.innerHTML = `<tr><td colspan="6" class="hint err">${esc(e.message)}</td></tr>`; }
}

// ---------- Gắn sự kiện ----------
function showTab(tab) {
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  for (const p of document.querySelectorAll('[data-pane]')) p.hidden = p.dataset.pane !== tab;
  ({ orders: loadOrders, funnel: loadFunnel, users: loadUsers, payments: loadPayments, settings: loadSettings })[tab]();
}
$('loginBox').addEventListener('submit', submitLogin);
$('logoutBtn').addEventListener('click', logout);
document.querySelector('.tabs').addEventListener('click', e => { const b = e.target.closest('button[data-tab]'); if (b) showTab(b.dataset.tab); });
$('orderStatus').addEventListener('change', loadOrders);
$('funDays').addEventListener('click', e => {
  const b = e.target.closest('button[data-v]');
  if (!b) return;
  funDays = +b.dataset.v;
  for (const x of $('funDays').querySelectorAll('button')) x.setAttribute('aria-checked', String(x === b));
  loadFunnel();
});
$('funReload').addEventListener('click', loadFunnel);
$('orderReload').addEventListener('click', () => { loadOrders(); loadStats(); });
let qt;
$('orderQ').addEventListener('input', () => { clearTimeout(qt); qt = setTimeout(loadOrders, 350); });
$('userQ').addEventListener('input', () => { clearTimeout(qt); qt = setTimeout(loadUsers, 350); });
$('userReload').addEventListener('click', loadUsers);
$('orderRows').addEventListener('click', orderAction);
$('userRows').addEventListener('click', e => { const b = e.target.closest('button[data-edit]'); if (b) openUserEdit(b.dataset.edit); });
$('cfgForm').addEventListener('submit', saveConfig);
$('pkgRows').addEventListener('click', savePackage);
$('pkgRows').addEventListener('change', pkgToggle);
$('pkgAdd').addEventListener('click', () => $('pkgRows').insertAdjacentHTML('beforeend', pkgRow()));

(async () => {
  try { adminKey = sessionStorage.getItem(KEY) || ''; } catch { adminKey = ''; }
  $('tgSetup')?.addEventListener('click', async () => {
    const m = $('tgSetupMsg');
    m.textContent = 'Đang kết nối…';
    try {
      const r = await fetch('/api/telegram/setup', { method: 'POST', headers: { 'x-admin-key': adminKey } }).then(x => x.json());
      m.textContent = r.ok ? `Đã kết nối bot @${r.bot}. Môi giới bấm Khách quan tâm › Thông báo › Kết nối Telegram là nhận tin.` : (r.error || r.detail || 'Chưa kết nối được');
    } catch (e) { m.textContent = e.message; }
  });
  if (adminKey) {
    try { await call('vt_admin_overview'); enter(); return; } catch { /* nhập lại */ }
  }
  showLogin();
})();
