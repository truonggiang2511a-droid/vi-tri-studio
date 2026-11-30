// Xuất MP4 ngay trên máy: dựng từng khung bằng canvas, mã hoá H.264 (WebCodecs), ghép tiếng AAC.
// Trình duyệt không có WebCodecs thì quay thời gian thực bằng MediaRecorder.
// Gói xuất (site/xuat.js, dựng từ js/xuat-entry.js): Mediabunny + bộ mã hoá AAC WebAssembly, chỉ tải khi xuất
const XUAT_URL = new URL('xuat.js', document.baseURI).href;
let xuatMod = null;
async function loadXuat() {
  if (!xuatMod) {
    xuatMod = await import(/* @vite-ignore */ XUAT_URL);
    // Luôn dùng AAC WebAssembly: giống nhau trên mọi máy, không phụ thuộc trình duyệt điện thoại
    xuatMod.registerAacEncoder();
  }
  return xuatMod;
}
import { render, collectTiles, tilesAt } from './render.js';
import { scheduleSfx } from './sfx.js';

const SR = 48000;

export async function decodeAudioFile(file) {
  const buf = await file.arrayBuffer();
  const ctx = new OfflineAudioContext(2, SR, SR);
  return await ctx.decodeAudioData(buf);
}

// Trộn nhạc nền + giọng đọc (file ghi âm hoặc giọng AI từng đoạn) + SFX thành một dải tiếng dài đúng bằng video
export async function mixAudio({ music, voice, voiceSegs = [], sfx = null, duration, musicVol = 0.8, voiceDelay = 0.8 }) {
  const hasVoice = !!voice || voiceSegs.length > 0;
  if (!music && !hasVoice && !(sfx && sfx.events?.length && sfx.vol > 0)) return null;
  const len = Math.ceil(duration * SR);
  const ctx = new OfflineAudioContext(2, len, SR);
  if (music) {
    const src = ctx.createBufferSource();
    src.buffer = music;
    src.loop = true;
    const g = ctx.createGain();
    // 24/10 (Giang: nhạc nền hơi nhỏ): dưới giọng đọc giữ 42% (trước 26%, ~+4 dB) — giọng vẫn rõ, nhạc vẫn có lực
    const full = musicVol, duck = musicVol * 0.42;
    g.gain.setValueAtTime(0, 0);
    g.gain.linearRampToValueAtTime(voice ? duck : full, 0.6);
    // Giọng AI từng đoạn: nhạc nhỏ xuống khi đang đọc, to lên ở khoảng nghỉ
    for (const v of voiceSegs) {
      const a = Math.max(0.6, v.t - 0.25), b = v.t + v.buffer.duration + 0.15;
      g.gain.setTargetAtTime(duck, a, 0.08);
      g.gain.setTargetAtTime(full, b, 0.25);
    }
    g.gain.setTargetAtTime(0, Math.max(0.7, duration - 1.6), 0.35);
    src.connect(g).connect(ctx.destination);
    src.start(0);
  }
  if (voice) {
    const src = ctx.createBufferSource();
    src.buffer = voice;
    src.connect(ctx.destination);
    src.start(voiceDelay);
  }
  for (const v of voiceSegs) {
    const src = ctx.createBufferSource();
    src.buffer = v.buffer;
    const g = ctx.createGain();
    g.gain.value = 1.05;
    src.connect(g).connect(ctx.destination);
    src.start(Math.max(0, v.t));
  }
  if (sfx && sfx.events?.length && sfx.vol > 0) scheduleSfx(ctx, sfx.events, sfx.vol * (hasVoice ? 0.75 : 1));
  const out = await ctx.startRendering();
  // Chống rè: đỉnh vượt 0,97 thì hạ cả bản trộn xuống cho vừa (nhạc to hơn + giọng + SFX có thể cộng quá 1)
  let pk = 0;
  for (let c = 0; c < out.numberOfChannels; c++) { const d = out.getChannelData(c); for (let i = 0; i < d.length; i++) { const a = d[i] < 0 ? -d[i] : d[i]; if (a > pk) pk = a; } }
  if (pk > 0.97) { const k = 0.97 / pk; for (let c = 0; c < out.numberOfChannels; c++) { const d = out.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] *= k; } }
  return out;
}

// 1/11 (khách báo: nhiều PC/điện thoại xuất tới 60–80%, gần xong thì trang văng ra): bản cũ nạp TRƯỚC toàn bộ ô ảnh của
// cả video (~4.400 ô ở 1080p; trình duyệt giữ ảnh đã giải mã ~256 KB/ô, iPhone gần như không nhả) và giữ cả file MP4
// trong RAM rồi chép thêm 2–3 lần lúc ghép. Nay ô ảnh tải ngay trước khi cần (đi trước TILE_AHEAD giây), ô hết dùng trong
// cửa sổ thì nhả; cần lại thì trình duyệt lấy từ bộ nhớ đệm (ô ảnh có cache 24 h, cùng địa chỉ → không tải lại từ Esri).
// Tải trước 1,2 s video (≈ 4–7 s thực trên điện thoại — đủ để mạng kịp). Đo video mẫu 1080p: cửa sổ 3,4 s giữ trung bình
// 447 ô (tối đa 1.270), cửa sổ 1,4 s ~260 ô; ô lúc xuất là ImageBitmap đã giải mã (~256 KB) nên cửa sổ ngắn = ít RAM.
const TILE_AHEAD = 1.2;    // giây tải trước
const TILE_STEP = 0.2;     // bước lấy mẫu thời gian khi tải trước / chọn ô giữ lại
const TILE_WAIT = 25000;   // mạng treo: chờ tối đa chừng này cho một khung rồi vẽ bằng ô cha như bản cũ
// t0: thời điểm đầu tiên sẽ vẽ (AI đạo diễn chỉ vẽ timeline app cũ từ cảnh bán kính trở đi → không tải ô của cảnh đã bỏ)
export function tileFeeder(tl, scale, cache, t0 = 0) {
  const keyOf = k => cache.key(k[0], k[1], k[2]);
  const parentOf = k => [k[0] - 1, k[1] >> 1, k[2] >> 1];
  let preT = t0, dropT = -Infinity;
  const keepSet = t => {
    const keep = new Set();
    const t1 = Math.min(tl.duration, t + TILE_AHEAD + TILE_STEP);
    for (let s = Math.max(0, t - TILE_STEP); s <= t1 + 1e-6; s += TILE_STEP) {
      for (const k of tilesAt(tl, scale, s)) {
        const key = keyOf(k);
        keep.add(key);
        // Ô z19 "chưa có ảnh" / ô tải lỗi: drawTiles vẽ bằng ô cha → giữ cả ô cha
        const e = cache.entry(key);
        if (e && e.failed && k[0] > 0) keep.add(keyOf(parentOf(k)));
      }
    }
    return keep;
  };
  return {
    // Gọi ngay trước khi vẽ khung ở thời điểm t. Trả promise khi còn ô phải chờ, null khi đã đủ ô.
    before(t) {
      while (preT <= Math.min(tl.duration, t + TILE_AHEAD) + 1e-6) {
        for (const k of tilesAt(tl, scale, preT)) cache.request(k[0], k[1], k[2]);
        preT += TILE_STEP;
      }
      if (t - dropT >= 0.5) { dropT = t; cache.drop(keepSet(t)); }
      const wait = [];
      const need = k => {
        const e = cache.entry(keyOf(k));
        if (e && e.ok) return;
        if (e && e.failed) { if (k[0] > 0) need(parentOf(k)); return; }
        wait.push(cache.request(k[0], k[1], k[2], true));
      };
      for (const k of tilesAt(tl, scale, t)) need(k);
      if (!wait.length) return null;
      let tm = null;
      return Promise.race([Promise.all(wait), new Promise(r => { tm = setTimeout(r, TILE_WAIT); })])
        .finally(() => clearTimeout(tm));
    },
  };
}

// Tải đủ ô ảnh cho MỘT khung (ảnh bìa sau khi xuất — các ô đó có thể đã được nhả)
export async function loadTilesAt(tl, scale, cache, t, ms = 8000) {
  const wait = [];
  const need = k => {
    const e = cache.entry(cache.key(k[0], k[1], k[2]));
    if (e && e.ok) return;
    if (e && e.failed) { if (k[0] > 0) need([k[0] - 1, k[1] >> 1, k[2] >> 1]); return; }
    wait.push(cache.request(k[0], k[1], k[2], true));
  };
  for (const k of tilesAt(tl, scale, t)) need(k);
  let tm = null;
  if (wait.length) await Promise.race([Promise.all(wait), new Promise(r => { tm = setTimeout(r, ms); })]).finally(() => clearTimeout(tm));
}

// Dự phòng quay thời gian thực: không chờ được giữa các khung nên vẫn nạp trước toàn bộ ô ảnh
export async function preloadTiles(tl, scale, cache, onProgress, signal) {
  const list = collectTiles(tl, scale);
  let done = 0;
  onProgress?.(0, list.length);
  await Promise.all(list.map(([z, x, y]) => cache.request(z, x, y).then(() => {
    done++;
    if (!signal?.aborted) onProgress?.(done, list.length);
  })));
  return list.length;
}

// Bitrate: 0,1 bit/điểm ảnh (~6 Mbps ở 1080p) làm video nhoè (khách góp ý 24/10) → 0,23 (~14 Mbps) thì file quá nặng
// (100 giây ≈ 175 MB, khách góp ý 30/11 khó gửi Zalo). 30/11: 0,15 ≈ 9,3 Mbps ở 1080p/30 — vẫn ở chế độ chất lượng + VBR.
// 60 hình/giây (AI đạo diễn) KHÔNG nhân đôi bitrate: hình kề nhau gần giống hệt nên chỉ cần thêm ~25%
// (trước 30/11 nhân đủ 2 lần ≈ 28 Mbps).
const BPP = 0.15;
async function pickVideoCodec(w, h, fps) {
  const bitrate = Math.round(w * h * Math.min(fps, 30) * BPP * (fps > 30 ? 1.25 : 1));
  const tries = [['avc', 'avc1.640028'], ['avc', 'avc1.4d0028'], ['avc', 'avc1.42e028'], ['avc', 'avc1.640032'], ['avc', 'avc1.42e032'],
    // Máy tính không có H.264 (Linux): dùng VP9 trong MP4 (điện thoại luôn có H.264)
    ['vp9', 'vp09.00.40.08']];
  for (const [kind, codec] of tries) {
    const base = { codec, width: w, height: h, bitrate, framerate: fps, ...(kind === 'avc' ? { avc: { format: 'avc' } } : {}) };
    // Ưu tiên chế độ chất lượng (mã hoá kỹ hơn, không ép thời gian thực); máy không nhận thì bỏ dần tuỳ chọn
    for (const cfg of [{ ...base, latencyMode: 'quality', bitrateMode: 'variable' }, { ...base, latencyMode: 'quality' }, base]) {
      try {
        const s = await VideoEncoder.isConfigSupported(cfg);
        if (s.supported) return { cfg, kind };
      } catch { /* thử cấu hình khác */ }
    }
  }
  return null;
}

// AudioContext phải được tạo/mở khoá ngay trong cú bấm của khách (iPhone chặn âm thanh nếu tạo sau đó).
// Gọi hàm này đồng bộ ở đầu nút Xuất video, truyền kết quả vào exportRealtime.
export function unlockAudioContext() {
  try {
    const ctx = new AudioContext({ sampleRate: SR });
    ctx.resume().catch(() => {});
    // Phát một mẫu im lặng để iOS chắc chắn mở khoá
    const b = ctx.createBuffer(1, 1, SR);
    const s = ctx.createBufferSource();
    s.buffer = b; s.connect(ctx.destination); s.start(0);
    return ctx;
  } catch { return null; }
}

// Chỉnh màu lúc xuất: video H.264 phát trên iPhone/Zalo/Facebook thường bạc màu, thiếu tương phản so với xem trên máy.
// Dựng khung vào canvas phụ rồi vẽ sang canvas mã hoá qua bộ lọc nhẹ để bù (xem trước trong app không đổi).
const PHONE_GRADE = 'contrast(1.07) saturate(1.14) brightness(1.01)';
function gradedRenderer(width, height) {
  const out = document.createElement('canvas');
  out.width = width; out.height = height;
  const octx = out.getContext('2d', { alpha: false });
  let src = null, sctx = null, ok = false;
  try { octx.filter = PHONE_GRADE; ok = octx.filter === PHONE_GRADE; octx.filter = 'none'; } catch { ok = false; }
  if (ok) {
    src = document.createElement('canvas');
    src.width = width; src.height = height;
    sctx = src.getContext('2d', { alpha: false });
  }
  return {
    canvas: out,
    draw(tl, t, opts) {
      if (!ok) { render(octx, tl, t, opts); return; }
      render(sctx, tl, t, opts);
      octx.setTransform(1, 0, 0, 1, 0, 0);
      octx.filter = PHONE_GRADE;
      octx.drawImage(src, 0, 0);
      octx.filter = 'none';
    },
  };
}

export function canEncodeMp4() {
  return typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
}

// Nhận dữ liệu MP4 từ Mediabunny (StreamTarget) và dồn thành các Blob ~8 MB — file video KHÔNG nằm lại trong bộ nhớ của
// trang (Chrome/Safari giữ dữ liệu Blob ở tiến trình khác, nhiều thì Chrome ghi ra đĩa). Lúc hoàn tất, Mediabunny ghi moov
// vào chỗ đã chừa ở ĐẦU file (fastStart 'reserve') → đọc lại đúng mẩu Blob đó, sửa rồi thay.
function blobSink() {
  const parts = [];   // { pos, size, blob }
  let pend = [], pendPos = 0, pendSize = 0, end = 0;
  const FLUSH = 8 * 1048576;
  const flush = () => {
    if (!pendSize) return;
    parts.push({ pos: pendPos, size: pendSize, blob: new Blob(pend) });
    pend = []; pendSize = 0;
  };
  const append = data => {
    if (!data.byteLength) return;
    if (!pendSize) pendPos = end;
    pend.push(data); pendSize += data.byteLength; end += data.byteLength;
    if (pendSize >= FLUSH) flush();
  };
  const patch = async (pos, data) => {
    flush();
    for (const p of parts) {
      const a = Math.max(pos, p.pos), b = Math.min(pos + data.byteLength, p.pos + p.size);
      if (a >= b) continue;
      const u8 = new Uint8Array(await p.blob.arrayBuffer());
      u8.set(data.subarray(a - pos, b - pos), a - p.pos);
      p.blob = new Blob([u8]);
    }
  };
  const writable = new WritableStream({
    async write({ data, position }) {
      if (position > end) append(new Uint8Array(position - end));
      if (position === end) { append(data); return; }
      const over = position + data.byteLength - end;
      if (over > 0) {
        await patch(position, data.subarray(0, data.byteLength - over));
        append(data.subarray(data.byteLength - over));
      } else await patch(position, data);
    },
  });
  return {
    writable,
    get size() { return end; },
    blob(type) { flush(); return new Blob(parts.map(p => p.blob), { type }); },
  };
}

// source (tuỳ chọn, kiểu vẽ 3D AI đạo diễn — js/dd3d.js): { canvas, prepare(t) → promise, draw(tl, t) } thay cho render() + ô ảnh
export async function exportMp4({ tl, width, height, fps = 30, cache = {}, audioBuffer, onProgress, signal, prepFrame = null, tiles = true, source = null }) {
  const scale = width / tl.LW;
  const pv = await pickVideoCodec(width, height, fps);
  if (!pv) throw new Error('Máy này không mã hoá được video ở độ phân giải ' + width + 'x' + height + '. Thử chất lượng 720p.');
  let MB;
  try { MB = await loadXuat(); }
  catch { throw Object.assign(new Error('Không tải được bộ xuất video, kiểm tra mạng rồi thử lại.'), { code: 'NO_MUXER' }); }

  const frames = Math.round(tl.duration * fps);
  // 1/11: trước đây BufferTarget + fastStart 'in-memory' — giữ mọi gói video trong RAM tới cuối rồi chép sang ArrayBuffer
  // (gấp đôi dần), cắt ra bản sao, rồi chép tiếp sang Blob: video 2,5 phút ~14 Mbps (~260 MB) cần ~1–1,3 GB lúc ghép →
  // máy ít RAM văng ở 96–99%. Nay ghi dần ra Blob, moov vẫn ở đầu file (fastStart 'reserve' = chừa chỗ trước).
  const sink = blobSink();
  let moovAudio = false;
  const output = new MB.Output({
    format: new MB.Mp4OutputFormat({ fastStart: 'reserve', onMoov: d => { moovAudio = hasAudioTrack(d); } }),
    target: new MB.StreamTarget(sink.writable),
  });
  const vsrc = new MB.EncodedVideoPacketSource(pv.kind);
  output.addVideoTrack(vsrc, { frameRate: fps, maximumPacketCount: frames + 120 });
  let asrc = null;
  if (audioBuffer) {
    asrc = new MB.AudioBufferSource({ codec: 'aac', bitrate: 160000 });
    // Gói AAC = 1024 mẫu; chừa dư 25% + phần đệm đầu của bộ mã hoá
    output.addAudioTrack(asrc, { maximumPacketCount: Math.ceil(audioBuffer.length / 1024 * 1.25) + 512 });
  }
  await output.start();

  // Âm thanh mã hoá TRƯỚC (vài MB): với fastStart 'reserve', Mediabunny chỉ bắt đầu ghi ra file khi mọi luồng đã có dữ liệu —
  // để âm thanh sau cùng như trước thì toàn bộ video sẽ bị giữ trong RAM chờ âm thanh.
  if (asrc) {
    onProgress?.('audio', 0, 1);
    try {
      const total = Math.min(audioBuffer.length, Math.round(tl.duration * SR));
      let buf = audioBuffer;
      // Bản trộn dài hơn video ≤ 0,05 s thì dùng luôn (khỏi chép thêm ~60 MB cho video 2,5 phút)
      if (audioBuffer.length - total > SR / 20 || audioBuffer.numberOfChannels !== 2) {
        buf = new AudioBuffer({ numberOfChannels: 2, length: total, sampleRate: audioBuffer.sampleRate });
        const L = audioBuffer.getChannelData(0), R = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : L;
        buf.copyToChannel(L.subarray(0, total), 0);
        buf.copyToChannel(R.subarray(0, total), 1);
      }
      await asrc.add(buf);
      asrc.close();
    } catch (e) {
      try { await output.cancel(); } catch { /* bỏ qua */ }
      throw e;
    }
  }

  // Gói video phải đưa vào theo đúng thứ tự: xếp hàng bằng một chuỗi promise
  let chain = Promise.resolve();
  let encErr = null;
  const venc = new VideoEncoder({
    output: (chunk, meta) => {
      // Ghi rõ hệ màu BT.709 vào file để điện thoại không đoán sai (đoán sai → màu lệch/bạc)
      if (meta?.decoderConfig && !meta.decoderConfig.colorSpace?.matrix) {
        meta = { ...meta, decoderConfig: { ...meta.decoderConfig, colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false } } };
      }
      chain = chain.then(() => vsrc.add(MB.EncodedPacket.fromEncodedChunk(chunk), meta)).catch(e => { encErr = encErr || e; });
    },
    error: e => { encErr = e; },
  });
  venc.configure(pv.cfg);

  const gr = source || gradedRenderer(width, height);
  const canvas = gr.canvas;
  const feed = tiles && !source ? tileFeeder(tl, scale, cache) : null;
  const bmPrev = cache.bitmap;
  if (feed) cache.bitmap = true;   // ô tải trong lúc xuất là ImageBitmap → nhả là trả RAM ngay (render.js TileCache)
  const us = 1e6 / fps;
  try {
    for (let i = 0; i < frames; i++) {
      if (signal?.aborted) throw new DOMException('Đã huỷ', 'AbortError');
      if (encErr) throw encErr;
      // Ô ảnh vệ tinh của khung này (tải đúng lúc; mạng chậm thì báo khách đang tải ảnh)
      const tw = feed && feed.before(i / fps);
      if (tw) {
        const slow = setTimeout(() => onProgress?.('tiles', i + 1, frames), 700);
        await tw;
        clearTimeout(slow);
        if (signal?.aborted) throw new DOMException('Đã huỷ', 'AbortError');
      }
      // Video thực tế: tua đúng khung hình trong file trước khi vẽ (chỉ ở các cảnh có video)
      const pf = prepFrame && prepFrame(i / fps);
      if (pf) await pf;
      if (source) { const sp = source.prepare(i / fps); if (sp) await sp; }
      gr.draw(tl, i / fps, { cache, scale, request: false });
      const frame = new VideoFrame(canvas, { timestamp: Math.round(i * us), duration: Math.round(us) });
      venc.encode(frame, { keyFrame: i % (fps * 2) === 0 });
      frame.close();
      if (venc.encodeQueueSize > 6) {
        await new Promise(r => {
          const check = () => (venc.encodeQueueSize <= 3 ? r() : setTimeout(check, 4));
          check();
        });
      }
      if (i % 3 === 0) {
        onProgress?.('frames', i + 1, frames);
        await new Promise(r => setTimeout(r, 0));
      }
    }
    await venc.flush();
    venc.close();
    await chain;
    if (encErr) throw encErr;
    vsrc.close();
    onProgress?.('mux', 1, 1);
    await output.finalize();
  } catch (e) {
    try { venc.close(); } catch { /* đã đóng */ }
    try { await output.cancel(); } catch { /* bỏ qua */ }
    throw e;
  } finally {
    cache.bitmap = bmPrev;
  }
  onProgress?.('done', 1, 1);
  // Tự kiểm tra: có tiếng mà file không có luồng âm thanh thì báo lỗi thay vì đưa file câm cho khách
  if (audioBuffer && !moovAudio) {
    throw Object.assign(new Error('File xuất bị thiếu âm thanh'), { code: 'NO_AUDIO_ENCODER' });
  }
  return sink.blob('video/mp4');
}

// Tìm hộp 'mp4a' (âm thanh AAC) trong file MP4
function hasAudioTrack(b) {
  for (let i = 0; i + 4 < b.length; i++) {
    if (b[i] === 0x6d && b[i + 1] === 0x70 && b[i + 2] === 0x34 && b[i + 3] === 0x61) return true;
  }
  return false;
}

// Dự phòng: phát thời gian thực và ghi lại canvas
export async function exportRealtime({ tl, width, height, fps = 30, cache, audioBuffer, audioCtx = null, onProgress, signal, onTick = null }) {
  const scale = width / tl.LW;
  const gr = gradedRenderer(width, height);
  const canvas = gr.canvas;
  gr.draw(tl, 0, { cache, scale });
  const stream = canvas.captureStream(fps);
  let actx = null, src = null, ownCtx = false;
  if (audioBuffer) {
    actx = audioCtx && audioCtx.state !== 'closed' ? audioCtx : (ownCtx = true, new AudioContext({ sampleRate: SR }));
    try { await actx.resume(); } catch { /* xử lý bên dưới */ }
    if (actx.state !== 'running') {
      throw Object.assign(new Error('Trình duyệt đang chặn âm thanh. Bấm Xuất video lại một lần nữa (không bị trừ thêm lượt).'), { code: 'AUDIO_BLOCKED' });
    }
    const dest = actx.createMediaStreamDestination();
    src = actx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(dest);
    dest.stream.getAudioTracks().forEach(tr => stream.addTrack(tr));
  }
  // Ưu tiên MP4 có AAC (phát được trên iPhone, Zalo, Facebook); WebM chỉ là đường cuối
  const types = ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4',
    'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  const mimeType = types.find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
  const rec = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 9_000_000, audioBitsPerSecond: 160_000 });
  const chunks = [];
  rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  const stopped = new Promise(r => (rec.onstop = r));
  rec.start(500);
  // Hình và tiếng bắt đầu cùng lúc với lúc ghi
  src?.start();
  const t0 = performance.now();
  try {
    await new Promise((resolve, reject) => {
      const tick = () => {
        if (signal?.aborted) { reject(new DOMException('Đã huỷ', 'AbortError')); return; }
        const t = (performance.now() - t0) / 1000;
        onTick?.(Math.min(t, tl.duration));
        gr.draw(tl, Math.min(t, tl.duration), { cache, scale });
        onProgress?.('frames', Math.min(t, tl.duration), tl.duration);
        if (t >= tl.duration) resolve(); else requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  } finally {
    if (rec.state !== 'inactive') rec.stop();
    try { src?.stop(); } catch { /* đã dừng */ }
  }
  await stopped;
  if (ownCtx) actx?.close();
  const type = (rec.mimeType || mimeType || 'video/webm').split(';')[0];
  return new Blob(chunks, { type });
}
