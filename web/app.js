const $ = (s) => document.querySelector(s);
let assistBrief = null; // the owner's own text behind an assistant-written prompt (see the prompt assistant below)
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const usd = (n) => `$${(n ?? 0).toFixed(n < 1 ? 3 : 2)}`;
const CONFIRM_ABOVE_USD = 20;

const state = { models: [], model: null, refs: [], values: {}, estimate: null, jobs: [], tab: "queue", budget: null };

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    headers: { "X-Studio": "1", ...(opts.body && !(opts.body instanceof Blob) ? { "Content-Type": "application/json" } : {}), ...opts.headers },
    body: opts.body && !(opts.body instanceof Blob) && typeof opts.body !== "string" ? JSON.stringify(opts.body) : opts.body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

// ---------------- top bar ----------------

function renderBudget(b) {
  state.budget = b;
  const cap = b.cap;
  $("#spendText").innerHTML = cap == null
    ? `${b.month}: <b>${usd(b.spent)}</b> spent · <span class="warn" style="color:var(--warn)">no cap set</span>`
    : `${b.month}: <b>${usd(b.spent)}</b> of ${usd(cap)} cap`;
  const pct = cap ? Math.min(100, (b.spent / cap) * 100) : 0;
  $("#spendBar").style.width = `${pct}%`;
  $("#spendBar").style.background = pct > 90 ? "var(--bad)" : pct > 70 ? "var(--warn)" : "var(--good)";
}

$("#capBtn").onclick = async () => {
  const v = prompt("Monthly spending cap in USD (hard limit — generation stops when reached):", state.budget?.cap ?? 500);
  if (v == null) return;
  try {
    renderBudget(await api("/api/settings", { method: "POST", body: { monthly_cap_usd: Number(v) } }));
    refreshEstimate();
  } catch (e) { alert(e.message); }
};

// Provider chips: key status, live balance where the provider reports it, and a top-up link.
const LOW_BALANCE_USD = 3;
function renderBalances(list) {
  const byProvider = Object.fromEntries(list.map((b) => [b.provider, b]));
  const chips = [["fal", "fal"], ["modelark", "ModelArk"], ["evolink", "EvoLink"], ["dashscope", "Alibaba"], ["gemini", "Google"], ["bfl", "BFL"]]
    .filter(([id]) => !["evolink", "dashscope", "gemini", "bfl"].includes(id) || state.keys[id])
    .map(([id, label]) => {
      if (!state.keys[id]) return `<span class="badge missing" title="Add key to ${esc(state.envFile)} (no restart needed)">${label} ✗</span>`;
      const b = byProvider[id];
      if (!b) return `<span class="badge ok">${label} ✓</span>`;
      const low = b.usd != null && b.usd < LOW_BALANCE_USD;
      const amount = b.usd != null ? `$${b.usd.toFixed(2)}` : "✓";
      const tip = b.usd != null ? `${label} balance ${amount}${low ? " — running low" : ""}. Click to top up.` : `${b.note || "Balance not available"}. Click to open billing.`;
      return `<a class="badge ${low ? "warn" : "ok"} bal" href="${b.topUpUrl}" target="_blank" rel="noopener" title="${esc(tip)}">${label} <b>${amount}</b> <span class="plus">＋</span></a>`;
    });
  $("#keys").innerHTML = chips.join("");
}
async function loadBalances(fresh = false) {
  try { renderBalances((await api(`/api/balances${fresh ? "?fresh=1" : ""}`)).balances); } catch {}
}
// Coming back from a provider's billing tab: show the new balance right away.
document.addEventListener("visibilitychange", () => { if (!document.hidden && state.keys) loadBalances(true); });

// ---------------- create form ----------------

// Last-used settings per model (this browser), so switching tools and back keeps e.g. 16:9 / 1080p.
// Seed and draft are deliberately not remembered: a stale seed or a forgotten draft switch would surprise.
const NOT_REMEMBERED = new Set(["seed", "draft"]);
function rememberedSettings(modelId) {
  try { return JSON.parse(localStorage.getItem("studio.settings") || "{}")[modelId] || {}; } catch { return {}; }
}
function rememberSettings() {
  if (!state.model) return;
  try {
    const all = JSON.parse(localStorage.getItem("studio.settings") || "{}");
    all[state.model.id] = Object.fromEntries(Object.entries(state.values).filter(([k]) => !NOT_REMEMBERED.has(k)));
    localStorage.setItem("studio.settings", JSON.stringify(all));
  } catch {}
}

function selectModel(id, keep) {
  state.model = state.models.find((m) => m.id === id) || state.models[0];
  $("#model").value = state.model.id;
  try { localStorage.setItem("studio.model", state.model.id); } catch {}
  $("#modelNote").textContent = state.model.note || "";
  // Voice models speak the text as typed and lip sync ignores it, so the English prompt assistant is hidden for both.
  const speaks = state.model.kind === "audio";
  $("#assistBtn").hidden = speaks || !!state.model.noPrompt;
  $("#prompt").placeholder = speaks ? "Type the exact words to speak — any language"
    : state.model.noPrompt ? "Not used by this model — add the files below"
    : "Describe the shot (Hebrew is fine)… type @ to pick a reference";
  const r = state.model.refs;
  $("#refLimits").textContent = ["image", "video", "audio"].filter((k) => r[k]).map((k) => `${k} ≤${r[k]}`).join(" · ") || "none";
  keep ??= rememberedSettings(state.model.id); // explicit settings (Reuse) win over remembered ones
  state.values = {};
  for (const p of state.model.params) {
    let v = keep[p.key] !== undefined ? keep[p.key] : p.default;
    v = p.aliases?.[v] ?? v; // older jobs may use renamed option values
    if (p.type === "select" && !p.options.includes(v)) v = p.default; // option no longer offered
    state.values[p.key] = v;
  }
  renderParams();
  renderRefs();
  refreshEstimate();
}

function renderParams() {
  const box = $("#params");
  box.innerHTML = "";
  for (const p of state.model.params) {
    const wrap = document.createElement("label");
    wrap.className = "field";
    wrap.innerHTML = `<span>${esc(p.label)}</span>`;
    let input;
    if (p.type === "select") {
      input = document.createElement("select");
      for (const o of p.options) input.add(new Option(o, o));
      input.value = state.values[p.key];
      input.onchange = () => { state.values[p.key] = input.value; renderRefs(); refreshEstimate(); };
    } else if (p.type === "boolean") {
      input = document.createElement("select");
      input.add(new Option("on", "true"));
      input.add(new Option("off", "false"));
      input.value = String(state.values[p.key]);
      input.onchange = () => {
        state.values[p.key] = input.value === "true";
        // Drafts are always 480p.
        if (p.key === "draft" && state.values.draft && "resolution" in state.values) {
          state.values.resolution = "480p";
          return renderParams(), refreshEstimate();
        }
        refreshEstimate();
      };
    } else {
      input = document.createElement("input");
      input.type = "number";
      if (p.min != null) input.min = p.min;
      if (p.max != null) input.max = p.max;
      input.placeholder = p.default == null ? "random" : "";
      input.value = state.values[p.key] ?? "";
      input.oninput = () => { state.values[p.key] = input.value === "" ? null : Number(input.value); refreshEstimate(); };
    }
    wrap.append(input);
    box.append(wrap);
    if (p.help) box.insertAdjacentHTML("beforeend", `<div class="help">${esc(p.label)}: ${esc(p.help)}</div>`);
  }
}

// ModelArk and fal refuse Seedance references that show realistic people; say so before a failed attempt,
// with a one-click switch to the EvoLink route of the same Seedance version.
const PEOPLE_ROUTE = { "seedance-2.5": "seedance-2.5-evolink", "seedance-2.0": "seedance-2.0-evolink", "seedance-2.5-fal": "seedance-2.5-evolink" };
function renderPeopleNote() {
  const box = $("#peopleNote");
  const target = PEOPLE_ROUTE[state.model?.id];
  const hasVisual = state.refs.some((a) => a.kind === "image" || a.kind === "video");
  box.hidden = !(target && hasVisual && state.models.some((m) => m.id === target));
  if (box.hidden) return;
  box.innerHTML = `People in the reference? This route blocks realistic faces. <button class="ghost" id="peopleSwitch">Switch to EvoLink</button>`;
  $("#peopleSwitch").onclick = () => selectModel(target, { ...state.values, draft: false });
}

// Frame mode: images are a start frame (+ optional end frame) rather than @Image references.
// Kling always works this way; Seedance / MiniMax do when "Images as" is first_frame or first_last.
function frameMode() {
  const role = state.values.image_role;
  if (state.model?.frames === "always" || role === "first_last") return 2;
  return role === "first_frame" ? 1 : 0;
}

function refLabels() {
  const n = { image: 0, video: 0, audio: 0 };
  const frames = frameMode();
  return state.refs.map((a) => {
    const i = ++n[a.kind];
    if (a.kind === "image" && frames && i <= frames) return i === 1 ? "Start frame" : "End frame";
    return `@${a.kind[0].toUpperCase()}${a.kind.slice(1)} ${i}`;
  });
}

function renderRefs() {
  const labels = refLabels();
  $("#refs").innerHTML = state.refs.map((a, i) => {
    const thumb = a.uploading ? `<div class="thumb">…</div>`
      : a.kind === "image" ? `<img class="thumb" src="${a.url}">`
      : a.kind === "video" ? videoThumb(a.url, 'class="thumb"')
      : `<div class="thumb">♪</div>`;
    const info = a.duration ? ` · ${a.duration.toFixed(1)}s` : "";
    return `<div class="ref ${a.uploading ? "uploading" : ""}">${thumb}<span class="tag ${labels[i].endsWith("frame") ? "frame" : ""}">${labels[i]}</span>
      <button class="x" data-i="${i}" title="Remove">×</button><div class="name" title="${esc(a.name)}">${esc(a.name)}${info}</div></div>`;
  }).join("");
  $("#refs").querySelectorAll(".x").forEach((b) => (b.onclick = () => { state.refs.splice(Number(b.dataset.i), 1); renderRefs(); refreshEstimate(); }));
  // Two frames: one click swaps which image opens the shot and which one ends it.
  const images = state.refs.filter((a) => a.kind === "image" && !a.uploading);
  if (frameMode() === 2 && images.length === 2) {
    const swap = document.createElement("button");
    swap.className = "ghost swap";
    swap.textContent = "⇄ Swap start / end";
    swap.onclick = () => {
      const [i, j] = images.map((a) => state.refs.indexOf(a));
      [state.refs[i], state.refs[j]] = [state.refs[j], state.refs[i]];
      renderRefs();
      refreshEstimate();
    };
    $("#refs").append(swap);
  }
  renderPeopleNote();
  const hint = frameMode() === 2 ? "Drop a start frame, then an optional end frame" : frameMode() === 1 ? "Drop the start frame" : "Drop images / videos / audio";
  $("#dropText").textContent = hint;
}

// Camera originals (30-40 MB, 8K) are rejected by the providers' moderation ("use smaller media inputs") and add
// nothing to the result, so big photos are shrunk in the browser before upload. Small files go up untouched.
const REF_MAX_SIDE = 3072;
const REF_MAX_BYTES = 6 * 1024 * 1024;
async function shrinkImage(f) {
  // HEIC (iPhone) is converted here when the browser can read it (Safari); otherwise the server converts it.
  const heic = /^image\/hei[cf]$/.test(f.type) || /\.hei[cf]$/i.test(f.name);
  if (!heic && !/^image\/(jpeg|png|webp)$/.test(f.type)) return f;
  let bmp;
  try {
    bmp = await createImageBitmap(f, { imageOrientation: "from-image" });
    const scale = Math.min(1, REF_MAX_SIDE / Math.max(bmp.width, bmp.height));
    // WebP is re-saved as JPEG even when small: some video providers cannot read it as a reference.
    if (scale === 1 && f.size <= REF_MAX_BYTES && f.type !== "image/webp" && !heic) return f;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; // JPEG has no transparency
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.9));
    if (!blob || (blob.size >= f.size && f.type !== "image/webp" && !heic)) return f;
    return new File([blob], f.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return f; // Not decodable here — upload as is and let the server decide.
  } finally {
    bmp?.close?.();
  }
}

async function addFiles(files) {
  for (const original of files) {
    const f = await shrinkImage(original);
    const placeholder = { uploading: true, name: f.name, kind: (f.type.split("/")[0] || "image") };
    state.refs.push(placeholder);
    renderRefs();
    try {
      const asset = await api("/api/assets", { method: "POST", body: f, headers: { "Content-Type": f.type || "application/octet-stream", "X-Filename": encodeURIComponent(f.name) } });
      state.refs[state.refs.indexOf(placeholder)] = asset;
    } catch (e) {
      state.refs.splice(state.refs.indexOf(placeholder), 1);
      showError(e.message);
    }
    renderRefs();
  }
  refreshEstimate();
}

const drop = $("#drop");
drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
drop.ondragleave = () => drop.classList.remove("over");
drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove("over"); addFiles([...e.dataTransfer.files]); };
$("#fileInput").onchange = (e) => { addFiles([...e.target.files]); e.target.value = ""; };
document.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) addFiles(files);
});

function request() {
  const text = $("#prompt").value;
  return {
    model: state.model.id,
    params: state.values,
    refs: state.refs.filter((a) => !a.uploading).map((a) => a.id),
    prompts: $("#shotList").checked ? text.split("\n") : [text],
    brief: assistBrief || undefined,
    count: Number($("#count").value) || 1,
    vary_seed: $("#varySeed").checked,
  };
}

let estTimer;
function refreshEstimate() {
  rememberSettings();
  clearTimeout(estTimer);
  estTimer = setTimeout(async () => {
    showError("");
    try {
      const est = await api("/api/estimate", { method: "POST", body: request() });
      state.estimate = est;
      renderBudget(est.budget);
      const b = est.budget;
      const over = b.cap != null && b.spent + est.total > b.cap;
      $("#cost").innerHTML = `
        <div class="total">${est.perJob.approx ? "~" : ""}${usd(est.total)}</div>
        <div>${est.jobs} job${est.jobs > 1 ? "s" : ""} × ${usd(est.perJob.usd)}</div>
        ${est.perJob.lines.map((l) => `<div>${esc(l)}</div>`).join("")}
        ${est.perJob.warnings.map((w) => `<div class="warn">⚠ ${esc(w)}</div>`).join("")}
        ${b.cap == null ? `<div class="over">Set a monthly cap first (top bar → Cap)</div>` : ""}
        ${over ? `<div class="over">Exceeds the monthly cap (${usd(b.remaining)} left)</div>` : ""}`;
      $("#go").disabled = b.cap == null || over || state.refs.some((a) => a.uploading);
      $("#go").textContent = `Generate ${est.jobs > 1 ? `${est.jobs} · ` : "· "}${est.perJob.approx ? "~" : ""}${usd(est.total)}`;
    } catch (e) {
      state.estimate = null;
      $("#cost").innerHTML = `<div class="over">${esc(e.message)}</div>`;
      $("#go").disabled = true;
      $("#go").textContent = "Generate";
    }
  }, 200);
}

["#prompt", "#count"].forEach((s) => $(s).addEventListener("input", refreshEstimate));
["#shotList", "#varySeed"].forEach((s) => $(s).addEventListener("change", refreshEstimate));
$("#model").onchange = () => selectModel($("#model").value);

$("#go").onclick = async () => {
  const est = state.estimate;
  if (!est) return;
  if (est.total >= CONFIRM_ABOVE_USD && !confirm(`This will spend about ${usd(est.total)}. Continue?`)) return;
  $("#go").disabled = true;
  try {
    const out = await api("/api/jobs", { method: "POST", body: { ...request(), confirmedTotal: est.total } });
    renderBudget(out.budget);
    switchTab("queue");
    await loadJobs();
  } catch (e) {
    showError(e.message);
  }
  refreshEstimate();
};

function showError(msg) {
  $("#error").hidden = !msg;
  $("#error").textContent = msg;
}

// ---------------- results ----------------

function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".tabs > button").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  for (const t of ["queue", "library", "spend"]) $(`#${t}`).hidden = t !== tab;
  if (tab === "spend") loadSpend();
  else renderJobs();
}
document.querySelectorAll(".tabs > button").forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)));
$("#filterModel").onchange = () => loadJobs();
$("#search").oninput = () => { clearTimeout(loadJobs.t); loadJobs.t = setTimeout(loadJobs, 250); };

// Video thumbnails are still images, not <video> elements: Chrome allows only ~75 live players per page, and a
// long queue plus the library used them all up, so the video in the detail view stayed blank. One frame of each
// video is grabbed once (one player at a time), cached, and shown as an <img>.
const BLANK = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
const posters = new Map(); // video url → data URL (or null when the frame could not be read)
let posterChain = Promise.resolve();
function videoThumb(url, attrs = "") {
  return `<img data-video="${url}" ${attrs} src="${posters.get(url) || BLANK}" style="background:#000">`;
}
function grabFrame(url) {
  return new Promise((done) => {
    const v = document.createElement("video");
    let finished = false;
    const finish = (data) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      v.removeAttribute("src");
      v.load(); // releases the player
      done(data);
    };
    const timer = setTimeout(() => finish(null), 20_000);
    v.muted = true;
    v.preload = "auto";
    v.onloadedmetadata = () => (v.currentTime = Math.min(0.5, (v.duration || 1) / 2));
    v.onseeked = () => {
      try {
        const scale = Math.min(1, 480 / Math.max(v.videoWidth, v.videoHeight));
        const c = document.createElement("canvas");
        c.width = Math.round(v.videoWidth * scale);
        c.height = Math.round(v.videoHeight * scale);
        c.getContext("2d").drawImage(v, 0, 0, c.width, c.height);
        finish(c.toDataURL("image/jpeg", 0.8));
      } catch { finish(null); }
    };
    v.onerror = () => finish(null);
    v.src = url;
  });
}
function fillPosters(root = document) {
  for (const img of root.querySelectorAll("img[data-video]")) {
    const url = img.dataset.video;
    if (posters.get(url)) { if (img.src !== posters.get(url)) img.src = posters.get(url); continue; }
    if (posters.has(url)) continue; // being grabbed, or failed
    posters.set(url, null);
    posterChain = posterChain.then(() => grabFrame(url)).then((data) => {
      if (!data) return;
      posters.set(url, data);
      for (const el of document.querySelectorAll("img[data-video]")) if (el.dataset.video === url) el.src = data;
    });
  }
}
new MutationObserver(() => fillPosters()).observe(document.body, { childList: true, subtree: true });
// Library tiles play on hover: the still is swapped for a real player only while the pointer is on it.
document.addEventListener("mouseover", (e) => {
  const img = e.target.closest?.("img[data-video][data-hover]");
  if (!img || img.style.display === "none") return;
  const v = document.createElement("video");
  Object.assign(v, { src: img.dataset.video, muted: true, loop: true, playsInline: true, autoplay: true });
  img.style.display = "none";
  img.after(v);
  v.onmouseleave = () => { v.removeAttribute("src"); v.load(); v.remove(); img.style.display = ""; };
});

function mediaTag(o, attrs = "") {
  if (!o) return "";
  // #t=0.5 makes the browser show a real frame instead of the (often black) first frame.
  return o.kind === "video" ? videoThumb(o.url, attrs)
    : o.kind === "audio" ? `<div class="audio-thumb" title="Audio">♪</div>`
    : `<img src="${o.url}" loading="lazy">`;
}

const ACTIVE = ["queued", "submitting", "running", "downloading"];
// Seedance through ModelArk / fal refuses references with realistic people; EvoLink's route accepts them.
const faceBlocked = (j) => j.status === "failed" && j.model.startsWith("seedance") && !j.model.endsWith("-evolink") && /real person|realistic faces|likeness/i.test(j.error || "");

function renderJobs() {
  const active = state.jobs.filter((j) => ACTIVE.includes(j.status)).length;
  $("#activeCount").textContent = active || "";
  if (state.tab === "queue") {
    $("#queue").innerHTML = state.jobs.length ? state.jobs.map((j) => `
      <div class="job" data-id="${j.id}">
        <div class="media">${j.outputs[0] ? mediaTag(j.outputs[0]) : esc(j.status)}</div>
        <div style="min-width:0">
          <div class="prompt">${esc(j.prompt || "(no prompt)")}</div>
          <div class="meta"><span class="status ${j.status}">${j.status}</span>${j.params.draft ? ` · <b>draft</b>` : ""} · ${esc(j.model)} · ${j.cost_actual != null ? usd(j.cost_actual) : `~${usd(j.cost_estimate)}`} · ${new Date(j.created_at).toLocaleString()}</div>
          ${j.error ? `<div class="err">${esc(j.error)}</div>` : ""}
        </div>
        <div class="row-actions">
          <button class="ghost reuse" data-id="${j.id}" title="Load this prompt, settings and references back into the form">Reuse</button>
          ${faceBlocked(j) ? `<button class="ghost evolink" data-id="${j.id}" title="Load this request with Seedance 2.5 via EvoLink, which accepts people in references">Try EvoLink</button>` : ""}
          ${j.outputs.map((o, i) => `<a class="ghost dl" href="${o.url}" download title="Save a copy to this device">Download${j.outputs.length > 1 ? ` ${i + 1}` : ""}</a>`).join("")}
          ${j.status === "queued" ? `<button class="ghost cancel" data-id="${j.id}">Cancel</button>` : ""}
        </div>
      </div>`).join("") : `<div class="empty">No jobs yet.</div>`;
    $("#queue").querySelectorAll(".job").forEach((el) => (el.onclick = (e) => {
      if (e.target.closest(".row-actions")) return;
      openDetail(el.dataset.id);
    }));
    $("#queue").querySelectorAll(".evolink").forEach((b) => (b.onclick = async () => {
      try {
        const j = await api(`/api/jobs/${b.dataset.id}`);
        // Keep the same Seedance generation the request was made for (2.0 stays 2.0, which is also cheaper).
        const target = j.model === "seedance-2.0" ? "seedance-2.0-evolink" : "seedance-2.5-evolink";
        await detailAction("rerun", { ...j, model: target, params: { ...j.params, draft: false } });
      } catch (e) { alert(e.message); }
    }));
    $("#queue").querySelectorAll(".reuse").forEach((b) => (b.onclick = async () => {
      try { await detailAction("rerun", await api(`/api/jobs/${b.dataset.id}`)); } catch (e) { alert(e.message); }
    }));
    $("#queue").querySelectorAll(".cancel").forEach((b) => (b.onclick = async () => {
      try { await api(`/api/jobs/${b.dataset.id}/cancel`, { method: "POST" }); loadJobs(); } catch (e) { alert(e.message); }
    }));
  } else if (state.tab === "library") {
    const tiles = state.jobs.filter((j) => j.status === "done").flatMap((j) => j.outputs.map((o, i) => ({ j, o, i })));
    $("#library").innerHTML = tiles.length ? tiles.map(({ j, o }) => `
      <div class="tile" data-id="${j.id}">${mediaTag(o, "data-hover")}
        <div class="cap">${esc(j.model)} · ${esc(j.prompt.slice(0, 60))}</div></div>`).join("") : `<div class="empty">Nothing generated yet.</div>`;
    $("#library").querySelectorAll(".tile").forEach((el) => (el.onclick = () => openDetail(el.dataset.id)));
  }
}

async function loadJobs() {
  const qs = new URLSearchParams({ limit: "200" });
  if ($("#filterModel").value) qs.set("model", $("#filterModel").value);
  if ($("#search").value) qs.set("q", $("#search").value);
  try {
    const data = await api(`/api/jobs?${qs}`);
    const sig = JSON.stringify(data.jobs.map((j) => [j.id, j.status, j.error, j.outputs.length]));
    renderBudget(data.budget);
    if (sig !== loadJobs.sig) {
      if (loadJobs.sig) { refreshEstimate(); loadBalances(true); }
      loadJobs.sig = sig;
      state.jobs = data.jobs;
      renderJobs();
    }
  } catch (e) {
    console.error(e);
  }
}

async function loadSpend() {
  const s = await api("/api/spend");
  renderBudget(s);
  const rows = (list, key) => list.map((r) => `<tr><td>${esc(r[key])}</td><td class="num">${r.jobs}</td><td class="num">${usd(r.total || 0)}</td></tr>`).join("");
  $("#spend").innerHTML = `
    <h3>This month by model</h3>
    <table class="spend"><tr><th>Model</th><th class="num">Jobs</th><th class="num">Spend</th></tr>${rows(s.byModel, "model") || `<tr><td colspan=3 class="empty">—</td></tr>`}</table>
    <h3>By month</h3>
    <table class="spend"><tr><th>Month</th><th class="num">Jobs</th><th class="num">Spend</th></tr>${rows(s.byMonth, "month") || `<tr><td colspan=3 class="empty">—</td></tr>`}</table>
    <p class="note">Spend = exact provider cost where reported (ModelArk), otherwise the pre-run estimate. Failed jobs are not counted.</p>`;
}

// ---------------- detail ----------------

async function openDetail(id) {
  const j = await api(`/api/jobs/${id}`);
  const dlg = $("#detail");
  const video = j.outputs.find((o) => o.kind === "video");
  dlg.innerHTML = `
    <button class="close-x" data-act="close" title="Close (Esc)" aria-label="Close">×</button>
    <div class="detail">
      <div class="viewer">${j.outputs.map((o) => o.kind === "video" ? `<video src="${o.url}" controls autoplay playsinline></video>` : o.kind === "audio" ? `<audio src="${o.url}" controls autoplay style="width:min(420px,90%)"></audio>` : mediaTag(o)).join("") || `<div class="empty">${esc(j.status)}</div>`}</div>
      <div class="side">
        <div><span class="status ${j.status}">${j.status}</span> · <b>${esc(j.model)}</b></div>
        <div class="meta">${j.cost_actual != null ? `Cost ${usd(j.cost_actual)} (actual)` : `Cost ~${usd(j.cost_estimate)} (estimate)`} · ${new Date(j.created_at).toLocaleString()}</div>
        ${j.error ? `<div class="error">${esc(j.error)}</div>` : ""}
        ${j.brief ? `<div class="meta">My original text</div><pre dir="auto">${esc(j.brief)}</pre><div class="meta">English prompt</div>` : ""}
        <pre>${esc(j.prompt || "(no prompt)")}</pre>
        <pre>${esc(JSON.stringify(j.params, null, 1))}</pre>
        ${j.refs.length ? `<div class="refs">${j.refs.map((a) => `<div class="ref">${a.kind === "image" ? `<img class="thumb" src="${a.url}">` : `<div class="thumb">${a.kind}</div>`}<div class="name">${esc(a.name)}</div></div>`).join("")}</div>` : ""}
        <div class="actions">
          <button data-act="rerun" title="Load this prompt, settings and references back into the form">Reuse settings</button>
          <button data-act="vary">Variations</button>
          ${j.outputs.length ? `<button data-act="ref">Use as reference</button>` : ""}
          ${isDraft(j) ? `<button data-act="final">Final 1080p (same take)</button>` : ""}
          ${video ? `<button data-act="upscale">Upscale (Topaz)</button>` : ""}
          ${j.outputs.map((o, i) => `<a class="btn" href="${o.url}" download>Download${j.outputs.length > 1 ? ` ${i + 1}` : ""}</a>`).join("")}
          <button data-act="close">Close</button>
        </div>
        ${j.outputs.map((o) => `<div class="path">~/Studio/library/${esc(decodeURIComponent(o.url.replace("/library/", "")))}</div>`).join("")}
      </div>
    </div>`;
  dlg.querySelectorAll("[data-act]").forEach((b) => (b.onclick = () => detailAction(b.dataset.act, j).catch((e) => alert(e.message))));
  dlg.showModal();
}

// Click outside a dialog's content closes it; closing also stops any playing video.
for (const dlg of document.querySelectorAll("dialog")) {
  dlg.addEventListener("click", (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener("close", () => dlg.querySelectorAll("video").forEach((v) => v.pause()));
}

const isDraft = (j) => j.params.draft && j.status === "done";

async function detailAction(act, j) {
  const dlg = $("#detail");
  if (act === "close") return dlg.close();
  if (act === "final") {
    const est = await api("/api/estimate", { method: "POST", body: { draft_of: j.id } });
    if (!confirm(`Render this take in native 1080p for ${usd(est.total)}?`)) return;
    await api("/api/jobs", { method: "POST", body: { draft_of: j.id, confirmedTotal: est.total } });
    dlg.close();
    switchTab("queue");
    return loadJobs();
  }
  if (act === "rerun" || act === "vary") {
    $("#prompt").value = j.prompt;
    offerBrief(j.brief);
    $("#shotList").checked = false;
    state.refs = j.refs;
    selectModel(j.model, act === "vary" ? { ...j.params, seed: null } : j.params);
    $("#count").value = act === "vary" ? 4 : 1;
    $("#varySeed").checked = true;
  } else if (act === "ref" || act === "upscale") {
    const outIndex = act === "upscale" ? j.outputs.findIndex((o) => o.kind === "video") : 0;
    const asset = await api("/api/assets/from-job", { method: "POST", body: { jobId: j.id, index: outIndex } });
    if (act === "upscale") {
      state.refs = [asset];
      selectModel("topaz-upscale");
    } else {
      state.refs.push(asset);
      renderRefs();
      refreshEstimate();
    }
  }
  dlg.close();
  $("#prompt").focus();
  $(".create").scrollTo({ top: 0, behavior: "smooth" });
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// ---------------- @ mentions ----------------
// Typing @ in the prompt lists the attached references (with thumbnails); picking one inserts its label.

const mention = { open: false, start: 0, items: [], index: 0 };

function mentionCandidates(query) {
  const labels = refLabels();
  return state.refs
    .map((a, i) => ({ a, label: labels[i] }))
    .filter(({ a, label }) => !a.uploading && label.startsWith("@") && label.toLowerCase().replace(/\s/g, "").includes(query.toLowerCase().replace(/\s/g, "")));
}

function closeMention() {
  mention.open = false;
  $("#mention").hidden = true;
}

function renderMention() {
  const box = $("#mention");
  box.hidden = false;
  box.innerHTML = mention.items.length ? mention.items.map(({ a, label }, i) => `
    <div class="mention-item ${i === mention.index ? "on" : ""}" data-i="${i}">
      ${a.kind === "image" ? `<img src="${a.url}">` : a.kind === "video" ? videoThumb(a.url) : `<span class="audio">♪</span>`}
      <b>${esc(label)}</b><span class="name">${esc(a.name)}</span>
    </div>`).join("")
    : `<div class="mention-empty">${state.refs.length ? "These images are start / end frames — no @ label needed." : "No references yet — add one below, then type @."}</div>`;
  box.querySelectorAll(".mention-item").forEach((el) => (el.onmousedown = (e) => { e.preventDefault(); pickMention(Number(el.dataset.i)); }));
}

function updateMention() {
  const t = $("#prompt");
  const before = t.value.slice(0, t.selectionStart);
  const m = before.match(/@([A-Za-z]*\s?\d*)$/);
  if (!m) return closeMention();
  if (!mention.open) mention.index = 0; // each new @ starts on the first reference
  mention.open = true;
  mention.start = before.length - m[0].length;
  mention.items = mentionCandidates(m[1]);
  mention.index = Math.min(mention.index, Math.max(0, mention.items.length - 1));
  renderMention();
}

function pickMention(i) {
  const item = mention.items[i];
  if (!item) return closeMention();
  const t = $("#prompt");
  const end = t.selectionStart;
  const insert = `${item.label} `;
  t.value = t.value.slice(0, mention.start) + insert + t.value.slice(end);
  t.selectionStart = t.selectionEnd = mention.start + insert.length;
  closeMention();
  t.focus();
  refreshEstimate();
}

$("#prompt").addEventListener("input", updateMention);
$("#prompt").addEventListener("input", () => state.model?.kind === "audio" && refreshEstimate()); // speech is priced by text length
$("#prompt").addEventListener("click", updateMention);
$("#prompt").addEventListener("blur", () => setTimeout(closeMention, 150));
$("#prompt").addEventListener("keydown", (e) => {
  if (!mention.open) return;
  if (e.key === "Escape") return e.preventDefault(), closeMention();
  if (!mention.items.length) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const n = mention.items.length;
    mention.index = (mention.index + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
    renderMention();
  } else if (e.key === "Enter" || e.key === "Tab") {
    e.preventDefault();
    pickMention(mention.index);
  }
});

// ---------------- prompt assistant ----------------

let beforeAssist = null;
// The owner's own text behind the English prompt now in the box. Saved with each generation so that
// "Back to my text" still works when the image is reopened later.
function offerBrief(brief) {
  assistBrief = brief || null;
  beforeAssist = assistBrief;
  $("#assistUndo").hidden = !assistBrief;
  $("#assistUndo").textContent = "↩ Back to my text";
  $("#assistNote").textContent = "";
}
$("#assistBtn").onclick = async () => {
  const text = $("#prompt").value.trim();
  if (!text) return showError("Write what you want first (Hebrew is fine)");
  const btn = $("#assistBtn");
  btn.disabled = true;
  btn.textContent = "✨ Writing…";
  showError("");
  try {
    const r = await api("/api/assist", {
      method: "POST",
      body: { model: state.model.id, params: state.values, refs: state.refs.filter((a) => !a.uploading).map((a) => a.id), text },
    });
    beforeAssist = text;
    assistBrief = text;
    $("#prompt").value = r.prompt;
    $("#shotList").checked = false;
    $("#assistUndo").hidden = false;
    $("#assistUndo").textContent = "↩ Back to my text";
    $("#assistNote").textContent = `written for ${state.model.label.split(" · ")[0]} · ${usd(r.cost)}`;
    renderBudget(r.budget);
    refreshEstimate();
  } catch (e) {
    showError(e.message);
  }
  btn.disabled = false;
  btn.textContent = "✨ Write English prompt";
};
// Clearing keeps the text one click away, so an accidental clear is not a loss.
$("#clearPrompt").onclick = () => {
  const text = $("#prompt").value;
  if (!text) return;
  beforeAssist = text;
  assistBrief = null;
  $("#prompt").value = "";
  $("#assistUndo").hidden = false;
  $("#assistUndo").textContent = "↩ Restore text";
  $("#assistNote").textContent = "";
  $("#prompt").focus();
  refreshEstimate();
};

$("#assistUndo").onclick = () => {
  if (beforeAssist != null) $("#prompt").value = beforeAssist;
  assistBrief = null;
  $("#assistUndo").hidden = true;
  $("#assistUndo").textContent = "↩ Back to my text";
  $("#assistNote").textContent = "";
  refreshEstimate();
};

// ---------------- saved references ----------------

async function openSaved() {
  const { assets } = await api("/api/assets");
  const dlg = $("#saved");
  const picked = () => new Set(state.refs.map((a) => a.id));
  const render = () => {
    const on = picked();
    dlg.innerHTML = `
      <button class="close-x" id="savedClose" aria-label="Close">×</button>
      <div class="body">
        <h2>Saved references</h2>
        <p>Everything you've uploaded stays here. Click to add or remove from this generation.</p>
        <div class="saved-grid">${assets.length ? assets.map((a) => `
          <div class="saved-item ${on.has(a.id) ? "on" : ""}" data-id="${a.id}" title="${esc(a.name)}">
            ${a.kind === "image" ? `<img src="${a.url}" loading="lazy">`
              : a.kind === "video" ? videoThumb(a.url)
              : `<div class="audio">♪</div>`}
            <span class="tag">${a.kind}${a.duration ? ` · ${a.duration.toFixed(0)}s` : ""}</span>
            <button class="x" data-hide="${a.id}" title="Remove from saved">×</button>
            <div class="name">${esc(a.name)}</div>
          </div>`).join("") : `<div class="empty">Nothing saved yet — upload a reference once and it appears here.</div>`}</div>
        <div class="actions"><button class="ghost" id="savedDone">Done</button></div>
      </div>`;
    $("#savedClose").onclick = $("#savedDone").onclick = () => dlg.close();
    dlg.querySelectorAll(".saved-item").forEach((el) => (el.onclick = async (e) => {
      const id = el.dataset.id;
      if (e.target.dataset.hide) {
        if (!confirm("Remove this reference from the saved list? (The file itself is kept.)")) return;
        await api(`/api/assets/${id}/hide`, { method: "POST" });
        assets.splice(assets.findIndex((a) => a.id === id), 1);
      } else if (on.has(id)) {
        state.refs = state.refs.filter((a) => a.id !== id);
      } else {
        state.refs.push(assets.find((a) => a.id === id));
      }
      renderRefs();
      refreshEstimate();
      render();
    }));
  };
  render();
  if (!dlg.open) dlg.showModal();
}
$("#savedBtn").onclick = () => openSaved().catch((e) => showError(e.message));

// ---------------- other devices ----------------

async function openRemote(update) {
  const r = update ? await api("/api/remote", { method: "POST", body: update }) : await api("/api/remote");
  const dlg = $("#remote");
  dlg.innerHTML = `
    <div class="body">
      <h2>Use Shai Studio on other devices</h2>
      <p>Turn this on, then open one of the links below on your other computer or phone. The link contains a private
        access code — don't share it. This Mac must be on and running Shai Studio.</p>
      <label class="switch"><input type="checkbox" id="remoteOn" ${r.enabled ? "checked" : ""}> Allow access from my other devices</label>
      ${r.enabled ? (r.links.length ? r.links.map((l) => `
        <div class="link-row"><span class="lbl">${esc(l.label)}</span><code>${esc(l.url)}</code>
          <button class="ghost copy" data-url="${esc(l.url)}">Copy</button></div>`).join("")
        : `<p>No network found — connect this Mac to Wi-Fi.</p>`) : ""}
      <p>Away from home? Install <b>Tailscale</b> (free) on this Mac and the other device, sign in with the same account,
        and a "Tailscale — works anywhere" link appears here.</p>
      <div class="actions">
        ${r.enabled ? `<button class="ghost" id="rotate" title="Old links stop working">New link (revoke old)</button>` : ""}
        <button class="ghost" id="remoteClose">Close</button>
      </div>
    </div>`;
  $("#remoteOn").onchange = (e) => openRemote({ enabled: e.target.checked }).catch((err) => alert(err.message));
  $("#remoteClose").onclick = () => dlg.close();
  if ($("#rotate")) $("#rotate").onclick = () => confirm("Create a new link? Devices using the old one will need the new link.") && openRemote({ rotate: true });
  dlg.querySelectorAll(".copy").forEach((b) => (b.onclick = async () => {
    await navigator.clipboard.writeText(b.dataset.url);
    b.textContent = "Copied ✓";
  }));
  if (!dlg.open) dlg.showModal();
}
$("#remoteBtn").onclick = () => openRemote().catch((e) => alert(e.message));

// ---------------- keys ----------------

const KEY_FIELDS = [
  ["FAL_KEY", "fal", "fal.ai", "https://fal.ai/dashboard/keys", "Images, MiniMax, Kling, upscaling, the prompt assistant and hosting of reference files. Needed for almost everything."],
  ["EVOLINK_API_KEY", "evolink", "EvoLink", "https://evolink.ai", "Optional. Seedance with people in the references, and MAGI-2."],
  ["ARK_API_KEY", "modelark", "BytePlus ModelArk", "https://console.byteplus.com/ark", "Optional. Seedance direct — the cheapest route."],
  ["BFL_API_KEY", "bfl", "Black Forest Labs (FLUX)", "https://dashboard.bfl.ai", "Optional. FLUX 3.1 Video straight from BFL. Create the key in the BFL dashboard → API Keys."],
  ["GEMINI_API_KEY", "gemini", "Google Gemini API", "https://aistudio.google.com/apikey", "Optional. Nano Banana 3 straight from Google. The key's project needs billing turned on (no free tier)."],
  ["DASHSCOPE_API_KEY", "dashscope", "Alibaba Model Studio key", "https://modelstudio.console.alibabacloud.com", "Optional. HappyWan straight from Alibaba. Create the key in Model Studio → API Key."],
  ["DASHSCOPE_BASE_URL", "dashscope_url", "Alibaba workspace URL", "https://modelstudio.console.alibabacloud.com", "Goes with the Alibaba key, e.g. https://ws-xxxx.us-east-1.maas.aliyuncs.com. A US, Frankfurt, Tokyo or Hong Kong workspace is about 17% cheaper than Singapore."],
];
function openKeys(firstRun = false) {
  const dlg = $("#keysDlg");
  dlg.innerHTML = `
    <div class="body">
      <h2>${firstRun ? "Welcome — add your API keys" : "Your API keys"}</h2>
      <p>Shai Studio works with your own accounts at the AI providers: you pay them directly and see the price before every
        run. Create a key on the provider's site, paste it here and press Save. Keys are stored only on this computer
        (${esc(state.envFile)}) and are never shown again.</p>
      ${KEY_FIELDS.map(([name, id, label, url, help]) => `
        <label class="field">
          <span>${label} ${state.keys[id] ? `<b style="color:var(--good)">✓ saved</b>` : `<b style="color:var(--warn)">not set</b>`}
            · <a href="${url}" target="_blank" rel="noopener">get a key</a></span>
          <input type="${name.endsWith("_URL") ? "text" : "password"}" data-key="${name}" autocomplete="off" spellcheck="false" placeholder="${state.keys[id] ? "leave empty to keep the saved key" : "paste the key here"}">
          <small class="note" style="margin:4px 0 0">${help}</small>
        </label>`).join("")}
      <p id="keysError" class="error" hidden></p>
      <div class="actions">
        <button class="ghost" id="keysClose">Close</button>
        <button class="primary" id="keysSave">Save</button>
      </div>
    </div>`;
  $("#keysClose").onclick = () => dlg.close();
  $("#keysSave").onclick = async () => {
    const body = {};
    for (const input of dlg.querySelectorAll("input[data-key]")) if (input.value.trim()) body[input.dataset.key] = input.value.trim();
    try {
      if (Object.keys(body).length) {
        state.keys = (await api("/api/keys", { method: "POST", body })).keys;
        loadBalances(true);
      }
      dlg.close();
    } catch (e) {
      $("#keysError").textContent = e.message;
      $("#keysError").hidden = false;
    }
  };
  if (!dlg.open) dlg.showModal();
}
$("#keysBtn").onclick = () => openKeys();

// Backup chip: when the library was last copied to the cloud folder. Click (on the Mac itself) to back up now.
function renderBackup(b) {
  const btn = $("#backupBtn");
  if (!b) return;
  btn.hidden = false;
  if (!b.dir) {
    btn.textContent = "Backup off";
    btn.title = "No Google Drive folder was found on this Mac. Install Google Drive for desktop, or set STUDIO_BACKUP.";
    btn.onclick = () => alert(btn.title);
    return;
  }
  const days = b.lastAt ? Math.floor((Date.now() - Date.parse(b.lastAt)) / 86_400_000) : null;
  btn.textContent = b.error ? "Backup failed" : days == null ? "Backup: never" : days === 0 ? "Backed up today" : `Backed up ${days}d ago`;
  btn.style.color = b.error || days == null || days > 2 ? "var(--warn)" : "";
  btn.title = `${b.error ? `Last error: ${b.error}\n` : ""}Daily copy to ${b.dir}${b.lastAt ? `\nLast: ${new Date(b.lastAt).toLocaleString()}` : ""}\nClick to back up now.`;
  btn.onclick = async () => {
    btn.textContent = "Backing up…";
    btn.disabled = true;
    try { renderBackup(await api("/api/backup", { method: "POST" })); }
    catch (e) { alert(e.message); renderBackup({ ...b, error: e.message }); }
    finally { btn.disabled = false; }
  };
}

// ---------------- boot ----------------

async function boot() {
  const s = await api("/api/state");
  state.models = s.models;
  $("#mockBadge").hidden = !s.mock;
  state.keys = s.keys;
  state.envFile = s.envFile;
  renderBalances([]);
  loadBalances();
  renderBackup(s.backup);
  if (!s.mock && !Object.values(s.keys).some(Boolean)) openKeys(true);
  setInterval(loadBalances, 90_000);
  for (const m of s.models) {
    let group = [...$("#model").children].find((g) => g.label === m.group);
    if (!group) {
      group = document.createElement("optgroup");
      group.label = m.group;
      $("#model").append(group);
    }
    group.append(new Option(m.label, m.id));
    $("#filterModel").add(new Option(m.label, m.id));
  }
  renderBudget(s.budget);
  // The "Other devices" panel is only available on this Mac itself.
  api("/api/remote").then(() => ($("#remoteBtn").hidden = false)).catch(() => {});
  let last = null;
  try { last = localStorage.getItem("studio.model"); } catch {}
  selectModel(last || s.models[0].id);
  await loadJobs();
  const loop = async () => {
    await loadJobs();
    setTimeout(loop, state.jobs.some((j) => ACTIVE.includes(j.status)) ? 2000 : 8000);
  };
  setTimeout(loop, 2000);
}
boot();
