import { FFmpeg } from "./vendor/ffmpeg/index.js";

const AUDIO_KBPS = 96;
const MIN_VIDEO_KBPS = 300; // di bawah ini kualitas biasanya sudah jelek
const MAX_FALLBACK_BYTES = 800 * 1024 * 1024;

const $ = (id) => document.getElementById(id);
const el = {
  file: $("file"), drop: $("drop"), fname: $("fname"), info: $("info"),
  target: $("target"), maxsec: $("maxsec"),
  go: $("go"), cancel: $("cancel"),
  prog: $("prog"), bar: $("bar"), step: $("step"), log: $("log"),
  result: $("result"), resultInfo: $("resultInfo"), preview: $("preview"),
  save: $("save"), share: $("share"), install: $("install"),
};

let ffmpeg = null;
let wasmUrl = null;
let busy = false;
let cancelled = false;
let wakeLock = null;
let resultUrl = null;
let chosen = null; // { file, size, dur }
const prog = { dur: 0, from: 0, to: 1, label: "" };

/* ---------- tampilan ---------- */
const fmtMB = (b) => (b / 1048576).toFixed(1);
function setStep(t) { el.step.textContent = t; }
function setBar(f) {
  if (f == null) { el.bar.classList.add("indet"); return; }
  el.bar.classList.remove("indet");
  el.bar.style.width = Math.round(Math.max(0, Math.min(1, f)) * 100) + "%";
}
function addLog(t) { el.log.textContent += (el.log.textContent ? "\n" : "") + t; }
function showResultMsg(text, bad) {
  el.result.hidden = false;
  el.resultInfo.textContent = text;
  el.resultInfo.classList.toggle("bad", !!bad);
}

/* ---------- pilih file ---------- */
function videoDuration(file) {
  return new Promise((resolve) => {
    const v = document.createElement("video");
    const url = URL.createObjectURL(file);
    const done = (d) => { URL.revokeObjectURL(url); resolve(d); };
    v.preload = "metadata";
    v.onloadedmetadata = () => done(isFinite(v.duration) ? v.duration : NaN);
    v.onerror = () => done(NaN);
    setTimeout(() => done(NaN), 8000);
    v.src = url;
  });
}

async function chooseFile(file) {
  if (!file || busy) return;
  chosen = { file, size: file.size, dur: NaN };
  el.fname.textContent = file.name;
  el.info.hidden = false;
  el.info.textContent = `Ukuran ${fmtMB(file.size)} MB`;
  el.go.disabled = false;
  el.result.hidden = true;
  el.prog.hidden = true;
  const d = await videoDuration(file);
  if (chosen && chosen.file === file && isFinite(d)) {
    chosen.dur = d;
    el.info.textContent = `Ukuran ${fmtMB(file.size)} MB · durasi ${d.toFixed(1)} detik`;
  }
}

el.file.addEventListener("change", () => chooseFile(el.file.files[0]));
["dragenter", "dragover"].forEach((ev) =>
  el.drop.addEventListener(ev, (e) => { e.preventDefault(); el.drop.classList.add("over"); }));
["dragleave", "drop"].forEach((ev) =>
  el.drop.addEventListener(ev, (e) => { e.preventDefault(); el.drop.classList.remove("over"); }));
el.drop.addEventListener("drop", (e) => {
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) chooseFile(f);
});

/* ---------- mesin ffmpeg ---------- */
const absUrl = (p) => new URL(p, location.href).href;

async function getWasmUrl() {
  if (wasmUrl) return wasmUrl;
  setBar(0);
  const res = await fetch("vendor/core/ffmpeg-core.wasm.gz");
  if (!res.ok) throw new Error("Gagal mengunduh mesin kompres (kode " + res.status + "). Cek koneksi internet.");
  const total = Number(res.headers.get("content-length")) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    setStep(`Mengunduh mesin kompres… ${fmtMB(got)} MB`);
    if (total) setBar(got / total);
  }
  let blob = new Blob(chunks);
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (head[0] === 0x1f && head[1] === 0x8b) { // masih gzip: buka dulu
    if (typeof DecompressionStream === "undefined") {
      throw new Error("Browser kamu terlalu lama. Perbarui Chrome atau Safari lalu coba lagi.");
    }
    blob = await new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).blob();
  }
  wasmUrl = URL.createObjectURL(new Blob([blob], { type: "application/wasm" }));
  return wasmUrl;
}

function onProgress({ progress, time }) {
  let f = progress;
  if (prog.dur && typeof time === "number" && time > 0) f = time / 1e6 / prog.dur;
  f = Math.max(0, Math.min(1, f || 0));
  setBar(prog.from + (prog.to - prog.from) * f);
  setStep(`${prog.label} · ${Math.round(f * 100)}%`);
}

async function startEngine() {
  setStep("Menyiapkan mesin kompres…");
  const url = await getWasmUrl();
  setBar(null);
  setStep("Menyalakan mesin kompres…");
  const f = new FFmpeg();
  f.on("progress", onProgress);
  await f.load({ coreURL: absUrl("vendor/core/ffmpeg-core.js"), wasmURL: url });
  ffmpeg = f;
}

function stopEngine() {
  if (ffmpeg) { try { ffmpeg.terminate(); } catch (e) { /* abaikan */ } ffmpeg = null; }
}

async function run(args) {
  const code = await ffmpeg.exec(args);
  if (code !== 0) throw new Error("Pemrosesan video gagal (kode " + code + "). Coba video lain.");
}

async function probe(inPath, fallbackDur) {
  await ffmpeg.ffprobe([
    "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=width,height,r_frame_rate:format=duration",
    "-of", "json", inPath, "-o", "probe.json",
  ]);
  let d = null;
  try { d = JSON.parse(await ffmpeg.readFile("probe.json", "utf8")); } catch (e) { /* d tetap null */ }
  const st = d && d.streams && d.streams[0];
  if (!st) throw new Error("File ini tidak terbaca sebagai video.");
  const [n, m] = String(st.r_frame_rate || "30/1").split("/");
  const fps = Number(m) ? Number(n) / Number(m) : 30;
  let dur = parseFloat(d.format && d.format.duration);
  if (!isFinite(dur) || dur <= 0) dur = fallbackDur;
  if (!isFinite(dur) || dur <= 0) throw new Error("Durasi video tidak terbaca.");
  return { w: st.width, h: st.height, fps: fps || 30, dur };
}

/* ---------- layar tetap menyala selama proses ---------- */
async function lockScreen() {
  try { if ("wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen"); } catch (e) { /* tidak wajib */ }
}
function unlockScreen() {
  try { if (wakeLock) wakeLock.release(); } catch (e) { /* abaikan */ }
  wakeLock = null;
}
document.addEventListener("visibilitychange", () => {
  if (busy && document.visibilityState === "visible") lockScreen();
});

/* ---------- proses kompres ---------- */
async function compress() {
  const file = chosen.file;
  let target = Number(el.target.value) || 9.5;
  target = Math.max(1, Math.min(9.9, target));
  const maxsec = Math.max(0, Math.floor(Number(el.maxsec.value) || 0));
  const sizeMB = file.size / 1048576;

  if (sizeMB <= target && !maxsec) {
    showResultMsg(`Ukuran video sudah ${sizeMB.toFixed(1)} MB, di bawah batas ${target} MB, jadi tidak perlu dikompres.`);
    return;
  }

  const ext = (file.name.match(/\.[a-z0-9]{1,5}$/i) || [".mp4"])[0].toLowerCase();
  const inFile = new File([file], "input" + ext, { type: file.type });
  let inPath = "/in/input" + ext;
  let mounted = false;

  await startEngine();
  if (cancelled) return;

  try {
    setStep("Membaca video…");
    setBar(null);
    try {
      await ffmpeg.createDir("/in");
      await ffmpeg.mount("WORKERFS", { files: [inFile] }, "/in");
      mounted = true;
    } catch (e) {
      if (file.size > MAX_FALLBACK_BYTES) throw new Error("Video terlalu besar untuk diproses di browser ini.");
      inPath = "input" + ext;
      await ffmpeg.writeFile(inPath, new Uint8Array(await file.arrayBuffer()));
    }

    const info = await probe(inPath, chosen.dur);
    const dur = maxsec ? Math.min(info.dur, maxsec) : info.dur;
    prog.dur = dur;
    addLog(`Resolusi ${info.w}x${info.h} | ${info.fps.toFixed(0)} fps | ${dur.toFixed(1)} detik | ukuran awal ${sizeMB.toFixed(1)} MB`);

    const totalKbps = target * 1024 * 1024 * 8 / dur / 1000;
    let vkbps = Math.floor((totalKbps - AUDIO_KBPS) * 0.95); // sisakan ruang untuk overhead
    if (vkbps < MIN_VIDEO_KBPS) {
      addLog(`Peringatan: video terlalu panjang untuk muat di ${target} MB tanpa turun kualitas (bitrate cuma ${vkbps} kbps). Saran: isi "Potong maksimal detik" dengan 30.`);
      vkbps = Math.max(vkbps, 100);
    }

    const vf = [];
    if (info.fps > 30.5) vf.push("fps=30");
    vf.push("scale=trunc(iw/2)*2:trunc(ih/2)*2"); // libx264 butuh ukuran genap
    const trim = maxsec ? ["-t", String(maxsec)] : [];
    const maps = ["-map", "0:v:0", "-map", "0:a:0?"];

    let finalBytes = 0;
    let ok = false;
    for (let i = 1; i <= 3; i++) {
      const common = [
        "-c:v", "libx264", "-preset", "veryfast", "-b:v", `${vkbps}k`,
        "-maxrate", `${Math.floor(vkbps * 1.5)}k`, "-bufsize", `${vkbps * 2}k`,
        "-pix_fmt", "yuv420p", "-vf", vf.join(","), "-passlogfile", "pass",
      ];
      addLog(`Percobaan ${i}, bitrate video ${vkbps} kbps`);

      Object.assign(prog, { from: 0, to: 0.4, label: `Percobaan ${i} · tahap 1 dari 2` });
      await run(["-i", inPath, ...trim, ...maps, ...common, "-pass", "1", "-an", "-f", "null", "/dev/null"]);

      Object.assign(prog, { from: 0.4, to: 1, label: `Percobaan ${i} · tahap 2 dari 2` });
      try { await ffmpeg.deleteFile("out.mp4"); } catch (e) { /* belum ada */ }
      await run(["-i", inPath, ...trim, ...maps, ...common, "-pass", "2",
        "-c:a", "aac", "-b:a", `${AUDIO_KBPS}k`, "-movflags", "+faststart", "out.mp4"]);

      const data = await ffmpeg.readFile("out.mp4");
      finalBytes = data.length;
      const mb = finalBytes / 1048576;
      if (mb <= target + 0.4 && mb <= 10) {
        ok = true;
        publishResult(data, file.name, mb, true);
        break;
      }
      if (i === 3) { publishResult(data, file.name, mb, false); break; }
      addLog(`Hasil ${mb.toFixed(2)} MB masih terlalu besar, diturunkan sedikit…`);
      vkbps = Math.floor(vkbps * 0.88);
    }
    if (ok) setStep("Selesai");
  } finally {
    try { if (mounted) await ffmpeg.unmount("/in"); } catch (e) { /* abaikan */ }
  }
}

function publishResult(data, origName, mb, ok) {
  if (resultUrl) URL.revokeObjectURL(resultUrl);
  const base = origName.replace(/\.[^.]+$/, "") || "video";
  const outName = base + "_wa.mp4";
  const blob = new Blob([data], { type: "video/mp4" });
  resultUrl = URL.createObjectURL(blob);
  const outFile = new File([blob], outName, { type: "video/mp4" });

  showResultMsg(
    ok ? `Selesai: ${mb.toFixed(2)} MB`
       : `Ukuran akhir ${mb.toFixed(2)} MB, masih agak besar. Coba isi "Potong maksimal detik" dengan 30.`,
    !ok);
  el.preview.src = resultUrl;
  el.save.href = resultUrl;
  el.save.download = outName;
  el.share.hidden = true;
  if (navigator.canShare && navigator.canShare({ files: [outFile] })) {
    el.share.hidden = false;
    el.share.onclick = () => navigator.share({ files: [outFile], title: outName }).catch(() => {});
  }
  setBar(1);
}

async function onGo() {
  if (busy || !chosen) return;
  busy = true;
  cancelled = false;
  el.go.disabled = true;
  el.cancel.hidden = false;
  el.file.disabled = true;
  el.result.hidden = true;
  el.log.textContent = "";
  el.prog.hidden = false;
  setBar(0);
  setStep("Memulai…");
  await lockScreen();
  try {
    await compress();
    if (!el.result.hidden && !cancelled) el.prog.hidden = el.resultInfo.classList.contains("bad") ? false : true;
  } catch (e) {
    if (cancelled) {
      setStep("Dibatalkan.");
    } else {
      console.error(e);
      el.prog.hidden = false;
      setStep("Gagal");
      addLog(e && e.message ? e.message : String(e));
      showResultMsg("Gagal memproses video. Coba video lain atau muat ulang halaman.", true);
    }
  } finally {
    stopEngine(); // bebaskan memori
    unlockScreen();
    busy = false;
    el.cancel.hidden = true;
    el.go.disabled = false;
    el.file.disabled = false;
  }
}

el.go.addEventListener("click", onGo);
el.cancel.addEventListener("click", () => { cancelled = true; stopEngine(); });

/* ---------- pasang sebagai aplikasi ---------- */
let deferredInstall = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstall = e;
  el.install.hidden = false;
});
el.install.addEventListener("click", async () => {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  try { await deferredInstall.userChoice; } catch (e) { /* abaikan */ }
  deferredInstall = null;
  el.install.hidden = true;
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
if (typeof WebAssembly === "undefined") {
  el.go.disabled = true;
  el.info.hidden = false;
  el.info.textContent = "Browser kamu tidak mendukung WebAssembly. Pakai Chrome atau Safari terbaru.";
}
