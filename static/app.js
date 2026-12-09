const MODEL_URL = "https://cdn.jsdelivr.net/npm/@vladmandic/face-api/model/";

let modelsLoaded = false;
let modelsPromise = null;
let ssdLoaded = false;
let stream = null;
let detectTimer = null;
let isDetecting = false;
let stableFrames = 0;
let liveSamples = [];
let latestDetection = null; // { age, gender, emotion, emotionPct, confidence, descriptor }
let policiesCache = [];

const modelStatusDot = document.querySelector("#modelStatus .dot");
const modelStatusText = document.getElementById("modelStatusText");
const video = document.getElementById("video");
const uploadedPreview = document.getElementById("uploadedPreview");
const overlay = document.getElementById("overlay");
const camPlaceholder = document.getElementById("camPlaceholder");
const scanLine = document.getElementById("scanLine");
const hudBadge = document.getElementById("hudBadge");
const hudText = document.getElementById("hudText");
const readoutEmotion = document.getElementById("readoutEmotion");
const readoutAge = document.getElementById("readoutAge");
const readoutGender = document.getElementById("readoutGender");
const zoneSelect = document.getElementById("zoneSelect");
const verifyResult = document.getElementById("verifyResult");
const themeToggleBtn = document.getElementById("themeToggleBtn");

// Light / Dark Theme Toggle
function applyTheme(theme) {
  const isLight = theme === "light";
  document.documentElement.setAttribute("data-theme", isLight ? "light" : "dark");
  themeToggleBtn.textContent = isLight ? "🌙 Dark Mode" : "☀️ Light Mode";
  localStorage.setItem("biogate_theme", isLight ? "light" : "dark");
}

applyTheme(localStorage.getItem("biogate_theme") || "dark");

themeToggleBtn.addEventListener("click", () => {
  const current = document.documentElement.getAttribute("data-theme") || "dark";
  applyTheme(current === "light" ? "dark" : "light");
});

// Top navigation tabs
document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
  });
});

// Terminal mode switcher (Webcam / Sample Faces / Upload Photo)
const modeBtns = {
  webcam: document.getElementById("btnModeWebcam"),
  samples: document.getElementById("btnModeSamples"),
  upload: document.getElementById("btnModeUpload"),
};
const modeStrips = {
  webcam: document.getElementById("webcamControls"),
  samples: document.getElementById("sampleControls"),
  upload: document.getElementById("uploadControls"),
};

function setTerminalMode(mode) {
  Object.keys(modeBtns).forEach((k) => {
    modeBtns[k].classList.toggle("active", k === mode);
    modeStrips[k].classList.toggle("hidden", k !== mode);
  });
  if (mode !== "webcam") stopCamera();
}

modeBtns.webcam.addEventListener("click", () => {
  setTerminalMode("webcam");
  startCamera();
});
modeBtns.samples.addEventListener("click", () => setTerminalMode("samples"));
modeBtns.upload.addEventListener("click", () => setTerminalMode("upload"));

// Load face-api models (including ssdMobilenetv1 for high accuracy & faceExpressionNet for emotion)
function loadModels() {
  if (modelsPromise) return modelsPromise;
  modelsPromise = (async () => {
    try {
      if (typeof faceapi === "undefined") throw new Error("face-api.js not loaded");
      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
        faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
        faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
        faceapi.nets.ageGenderNet.loadFromUri(MODEL_URL),
        faceapi.nets.faceExpressionNet.loadFromUri(MODEL_URL),
      ]);
      modelsLoaded = true;
      // Load SSD MobileNet v1 for higher accuracy against backgrounds/glare/filters
      try {
        await faceapi.nets.ssdMobilenetv1.loadFromUri(MODEL_URL);
        ssdLoaded = true;
      } catch (e) {
        console.warn("SSD MobileNet v1 optional load skipped:", e);
      }
      modelStatusDot.className = "dot ready";
      modelStatusText.textContent = "AI Models Ready";
    } catch (err) {
      console.warn("Model load failed:", err);
      modelStatusDot.className = "dot error";
      modelStatusText.textContent = "Offline / Models Unavailable";
    }
  })();
  return modelsPromise;
}

// Policies
async function refreshPolicies() {
  const res = await fetch("/api/policies");
  policiesCache = await res.json();

  zoneSelect.innerHTML = "";
  policiesCache.forEach((p) => {
    const opt = document.createElement("option");
    opt.value = p.id;
    opt.textContent = `${p.zone_name}${p.is_active ? "" : " (Disabled)"}`;
    zoneSelect.appendChild(opt);
  });

  const adultPolicy = policiesCache.find((p) => p.min_age >= 18);
  if (adultPolicy) zoneSelect.value = String(adultPolicy.id);
  updateRuleBox();

  const tbody = document.getElementById("policiesTableBody");
  tbody.innerHTML = "";
  policiesCache.forEach((p) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><strong>${escapeHtml(p.zone_name)}</strong></td>
      <td>${p.min_age}–${p.max_age}</td>
      <td>${escapeHtml(p.allowed_gender)}</td>
      <td>${p.require_registered_match ? "Yes" : "No"}</td>
      <td><span class="badge ${p.is_active ? "granted" : "neutral"}">${p.is_active ? "Active" : "Disabled"}</span></td>
      <td>
        <button class="btn secondary sm" onclick="togglePolicy(${p.id})">Toggle</button>
        <button class="btn danger sm" onclick="deletePolicy(${p.id})">Delete</button>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

function updateRuleBox() {
  const p = policiesCache.find((x) => String(x.id) === zoneSelect.value);
  if (!p) return;
  document.getElementById("activeRuleTitle").textContent = p.zone_name;
  document.getElementById("activeRuleDesc").textContent =
    p.description || `Age ${p.min_age}–${p.max_age}, Gender: ${p.allowed_gender}`;
}

zoneSelect.addEventListener("change", () => {
  updateRuleBox();
  if (latestDetection) verifyCurrentDetection();
});

document.getElementById("btnChangeRule").addEventListener("click", () => {
  document.getElementById("zoneSelectorWrap").classList.toggle("hidden");
});

// Camera controls with automatic face capture & multi-pass accuracy enhancement
async function startCamera() {
  if (stream) return;
  const webcamHelper = document.getElementById("webcamHelper");
  try {
    uploadedPreview.hidden = true;
    video.hidden = false;
    verifyResult.className = "auth-alert hidden";
    latestDetection = null;
    stableFrames = 0;
    liveSamples = [];
    hudBadge.classList.add("hidden");
    readoutEmotion.textContent = "Waiting for face...";
    readoutAge.textContent = "Waiting for face...";
    readoutGender.textContent = "Waiting for face...";
    if (webcamHelper) webcamHelper.textContent = "Auto-capture armed: hold your face steady inside the frame.";

    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: "user",
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
    });
    video.srcObject = stream;
    camPlaceholder.style.display = "none";
    scanLine.classList.add("scanning");
    document.getElementById("btnStartCam").disabled = true;
    document.getElementById("btnStopCam").disabled = false;

    video.onloadedmetadata = async () => {
      await loadModels();
      overlay.width = video.videoWidth;
      overlay.height = video.videoHeight;
      if (detectTimer) clearInterval(detectTimer);
      detectTimer = setInterval(processLiveFrame, 350);
    };
  } catch (err) {
    if (webcamHelper) webcamHelper.textContent = "Could not access webcam: " + err.message;
    alert("Could not access webcam: " + err.message);
  }
}

async function processLiveFrame() {
  if (!stream || isDetecting || !modelsLoaded || video.readyState < 2) return;
  isDetecting = true;
  try {
    const detected = await runDetection(video, true);
    if (detected && latestDetection) {
      stableFrames += 1;
      liveSamples.push({ ...latestDetection });
      const webcamHelper = document.getElementById("webcamHelper");
      if (stableFrames === 1 && webcamHelper) {
        webcamHelper.textContent = "Face locked! Stabilizing & capturing...";
      }
      if (stableFrames >= 2) {
        // Capture high-res snapshot from live video and run full enhanced scan
        const snapCanvas = document.createElement("canvas");
        snapCanvas.width = video.videoWidth;
        snapCanvas.height = video.videoHeight;
        snapCanvas.getContext("2d").drawImage(video, 0, 0, snapCanvas.width, snapCanvas.height);
        const capturedDataUrl = snapCanvas.toDataURL("image/jpeg", 0.96);
        const savedSamples = [...liveSamples];
        if (webcamHelper) webcamHelper.textContent = "Image captured & enhanced scan complete! Click Start / Retake to scan again.";
        await scanImageSource(capturedDataUrl, true, savedSamples);
      }
    } else {
      stableFrames = 0;
      liveSamples = [];
    }
  } finally {
    isDetecting = false;
  }
}

document.getElementById("btnStartCam").addEventListener("click", startCamera);
document.getElementById("btnStopCam").addEventListener("click", stopCamera);

function stopCamera() {
  if (detectTimer) clearInterval(detectTimer);
  detectTimer = null;
  isDetecting = false;
  stableFrames = 0;
  liveSamples = [];
  if (stream) {
    stream.getTracks().forEach((t) => t.stop());
    stream = null;
  }
  video.srcObject = null;
  scanLine.classList.remove("scanning");
  document.getElementById("btnStartCam").disabled = false;
  document.getElementById("btnStopCam").disabled = true;
}

// Load and scan any image URL or DataURL in the terminal viewport
async function scanImageSource(src, autoVerify = false, priorSamples = []) {
  stopCamera();
  video.hidden = true;
  uploadedPreview.hidden = false;
  camPlaceholder.style.display = "none";
  verifyResult.className = "auth-alert hidden";

  // Clear previous readout & show scanning state
  latestDetection = null;
  hudBadge.classList.add("hidden");
  readoutEmotion.textContent = "Scanning...";
  readoutAge.textContent = "Scanning...";
  readoutGender.textContent = "Scanning...";
  scanLine.classList.add("scanning");

  const ctx = overlay.getContext("2d");
  ctx.clearRect(0, 0, overlay.width, overlay.height);

  uploadedPreview.onload = async () => {
    await loadModels();
    overlay.width = uploadedPreview.naturalWidth;
    overlay.height = uploadedPreview.naturalHeight;

    const detected = await runDetection(uploadedPreview, false, priorSamples);
    setTimeout(() => {
      if (!stream) scanLine.classList.remove("scanning");
    }, 1200);

    if (detected && autoVerify) {
      await verifyCurrentDetection();
    }
  };

  uploadedPreview.onerror = () => {
    scanLine.classList.remove("scanning");
    readoutEmotion.textContent = "—";
    readoutAge.textContent = "—";
    readoutGender.textContent = "—";
    verifyResult.className = "auth-alert denied";
    verifyResult.textContent = `Could not load image: ${src}`;
  };

  uploadedPreview.src = src;
}

// Upload Photo
document.getElementById("scanFileInput").addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (!file) return;
  document.getElementById("fileNameLabel").textContent = file.name;
  const reader = new FileReader();
  reader.onload = () => scanImageSource(reader.result, false);
  reader.readAsDataURL(file);
});

// Sample Faces chips -> display picture from static/image/ and scan it
document.querySelectorAll(".chip-btn").forEach((chip) => {
  chip.addEventListener("click", () => {
    if (chip.dataset.user) {
      document.getElementById("authUsername").value = chip.dataset.user;
      document.getElementById("authPassword").value = "password123";
    }
    scanImageSource(chip.dataset.url, true);
  });
});

// Demo Test Profiles pills -> display picture from static/image/, scan emotion/age/gender, and output result
document.querySelectorAll(".demo-pill").forEach((pill) => {
  pill.addEventListener("click", () => {
    document.getElementById("authUsername").value = pill.dataset.user;
    document.getElementById("authPassword").value = "password123";
    scanImageSource(pill.dataset.url, true);
  });
});

// Create a lighting/filter/glare-normalized offscreen canvas (optional center crop to ignore busy background)
function buildEnhancedCanvas(inputEl, centerCrop = false) {
  const srcW = inputEl.videoWidth || inputEl.naturalWidth || inputEl.width;
  const srcH = inputEl.videoHeight || inputEl.naturalHeight || inputEl.height;
  if (!srcW || !srcH) return null;

  const cropRatio = centerCrop ? 0.68 : 1.0;
  const sx = Math.round((srcW * (1 - cropRatio)) / 2);
  const sy = Math.round((srcH * (1 - cropRatio)) / 2);
  const sw = Math.round(srcW * cropRatio);
  const sh = Math.round(srcH * cropRatio);

  const canvas = document.createElement("canvas");
  canvas.width = sw;
  canvas.height = sh;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(inputEl, sx, sy, sw, sh, 0, 0, sw, sh);

  const imgData = ctx.getImageData(0, 0, sw, sh);
  const data = imgData.data;
  const pixelCount = sw * sh;

  // Gray-world channel averages (neutralizes color filters / screen reflection tint)
  let sumR = 0, sumG = 0, sumB = 0;
  const lumaHist = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i], g = data[i + 1], b = data[i + 2];
    sumR += r; sumG += g; sumB += b;
    const luma = Math.min(255, Math.round(0.299 * r + 0.587 * g + 0.114 * b));
    lumaHist[luma]++;
  }

  const avgR = sumR / pixelCount || 1;
  const avgG = sumG / pixelCount || 1;
  const avgB = sumB / pixelCount || 1;
  const grayAvg = (avgR + avgG + avgB) / 3;
  // Soft gray-world gain (blended 60% so natural skin tone is preserved)
  const gainR = 1 + 0.6 * ((grayAvg / avgR) - 1);
  const gainG = 1 + 0.6 * ((grayAvg / avgG) - 1);
  const gainB = 1 + 0.6 * ((grayAvg / avgB) - 1);

  // Find 2% and 98% luminance percentiles for anti-glare & low-light contrast stretch
  const lowTarget = pixelCount * 0.02;
  const highTarget = pixelCount * 0.98;
  let cum = 0, pLow = 0, pHigh = 255;
  for (let v = 0; v < 256; v++) {
    cum += lumaHist[v];
    if (cum >= lowTarget && pLow === 0) pLow = v;
    if (cum >= highTarget) { pHigh = v; break; }
  }
  const range = Math.max(24, pHigh - pLow);

  // Adaptive gamma based on mean brightness (lifts dark shadows, tames harsh reflection)
  const normMean = grayAvg / 255;
  const gamma = normMean < 0.38 ? 0.78 : normMean > 0.68 ? 1.22 : 1.0;

  for (let i = 0; i < data.length; i += 4) {
    let r = ((data[i] * gainR) - pLow) * (255 / range);
    let g = ((data[i + 1] * gainG) - pLow) * (255 / range);
    let b = ((data[i + 2] * gainB) - pLow) * (255 / range);
    r = Math.max(0, Math.min(255, r));
    g = Math.max(0, Math.min(255, g));
    b = Math.max(0, Math.min(255, b));
    if (gamma !== 1.0) {
      r = 255 * Math.pow(r / 255, gamma);
      g = 255 * Math.pow(g / 255, gamma);
      b = 255 * Math.pow(b / 255, gamma);
    }
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
  }

  ctx.putImageData(imgData, 0, 0);
  return { canvas, offsetX: sx, offsetY: sy };
}

// Select the largest & most centered foreground face (ignores background faces/posters)
function pickPrimaryFace(results, width, height) {
  if (!results || results.length === 0) return null;
  if (results.length === 1) return results[0];

  const cxFrame = width / 2;
  const cyFrame = height / 2;
  const maxDist = Math.hypot(cxFrame, cyFrame) || 1;

  let best = results[0];
  let bestScore = -1;
  for (const r of results) {
    const box = r.detection.box;
    const area = box.width * box.height;
    const cx = box.x + box.width / 2;
    const cy = box.y + box.height / 2;
    const centerWeight = 1 - 0.55 * (Math.hypot(cx - cxFrame, cy - cyFrame) / maxDist);
    const score = area * centerWeight * r.detection.score;
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }
  return best;
}

async function detectAllOnSource(sourceEl, useSSD) {
  const options = useSSD && ssdLoaded
    ? new faceapi.SsdMobilenetv1Options({ minConfidence: 0.32 })
    : new faceapi.TinyFaceDetectorOptions({ inputSize: 416, scoreThreshold: 0.28 });

  const results = await faceapi
    .detectAllFaces(sourceEl, options)
    .withFaceLandmarks()
    .withFaceDescriptors()
    .withAgeAndGender()
    .withFaceExpressions();

  const w = sourceEl.videoWidth || sourceEl.naturalWidth || sourceEl.width;
  const h = sourceEl.videoHeight || sourceEl.naturalHeight || sourceEl.height;
  return pickPrimaryFace(results, w, h);
}

// Run multi-pass face-api detection resilient to backgrounds, reflections, and filters
async function runDetection(inputEl, isLiveStream, priorSamples = []) {
  if (!modelsLoaded) return false;
  const ctx = overlay.getContext("2d");
  ctx.clearRect(0, 0, overlay.width, overlay.height);

  let offsetX = 0;
  let offsetY = 0;

  // Pass 1: Direct detection (SSD MobileNet v1 on captures/uploads, TinyFace on live stream)
  let result = await detectAllOnSource(inputEl, !isLiveStream);

  // Pass 2: Anti-glare / white-balance / contrast-normalized full frame fallback
  if (!result || (!isLiveStream && result.detection.score < 0.52)) {
    const enhanced = buildEnhancedCanvas(inputEl, false);
    if (enhanced) {
      const enhancedRes = await detectAllOnSource(enhanced.canvas, !isLiveStream);
      if (enhancedRes && (!result || enhancedRes.detection.score > result.detection.score)) {
        result = enhancedRes;
        offsetX = enhanced.offsetX;
        offsetY = enhanced.offsetY;
      }
    }
  }

  // Pass 3: Center-cropped enhanced frame to isolate foreground subject from busy background
  if (!result && !isLiveStream) {
    const cropped = buildEnhancedCanvas(inputEl, true);
    if (cropped) {
      const croppedRes = await detectAllOnSource(cropped.canvas, true);
      if (croppedRes) {
        result = croppedRes;
        offsetX = cropped.offsetX;
        offsetY = cropped.offsetY;
      }
    }
  }

  if (!result) {
    latestDetection = null;
    hudBadge.classList.add("hidden");
    readoutEmotion.textContent = "No face";
    readoutAge.textContent = "No face";
    readoutGender.textContent = "No face";
    if (!isLiveStream) {
      verifyResult.className = "auth-alert denied";
      verifyResult.textContent = "Could not detect a clear face in this image. Please choose another portrait.";
    }
    return false;
  }

  // Stabilize age across locked webcam samples + final high-accuracy capture
  let age = Math.round(result.age);
  if (priorSamples.length > 0) {
    const allAges = [...priorSamples.map((s) => s.age), age];
    age = Math.round(allAges.reduce((a, b) => a + b, 0) / allAges.length);
  }
  const gender = result.gender.charAt(0).toUpperCase() + result.gender.slice(1);
  const genderConf = Math.round(result.genderProbability * 100);

  // Determine top detected emotion
  let topEmotion = "Neutral";
  let topScore = 0;
  if (result.expressions) {
    for (const [emo, score] of Object.entries(result.expressions)) {
      if (score > topScore) {
        topScore = score;
        topEmotion = emo.charAt(0).toUpperCase() + emo.slice(1);
      }
    }
  }
  const emotionPct = Math.round(topScore * 100);

  latestDetection = {
    age,
    gender,
    emotion: topEmotion,
    emotionPct,
    confidence: result.genderProbability,
    descriptor: Array.from(result.descriptor),
  };

  // Update HUD badge & under-image Emotion / Age / Gender readout
  hudBadge.classList.remove("hidden");
  hudText.textContent = `${age} YRS | ${gender.toUpperCase()} (${genderConf}%)`;
  readoutEmotion.textContent = `${topEmotion} (${emotionPct}%)`;
  readoutAge.textContent = `${age} yrs`;
  readoutGender.textContent = `${gender} (${genderConf}%)`;

  // Sync Enroll tab inputs
  document.getElementById("enrollAge").value = age;
  document.getElementById("enrollGender").value = gender;
  document.getElementById("enrollDescriptorStatus").textContent =
    "Live biometric face descriptor captured and ready to enroll.";

  // Draw cyan bounding box and facial landmarks aligned to full viewport
  const box = result.detection.box;
  ctx.save();
  ctx.translate(offsetX, offsetY);
  ctx.strokeStyle = "#06b6d4";
  ctx.lineWidth = Math.max(2, overlay.width * 0.005);
  ctx.strokeRect(box.x, box.y, box.width, box.height);

  if (result.landmarks && faceapi.draw?.drawFaceLandmarks) {
    faceapi.draw.drawFaceLandmarks(overlay, result);
  }
  ctx.restore();
  return true;
}

// Verify & Authenticate against backend policy
async function verifyCurrentDetection() {
  if (!latestDetection) {
    verifyResult.className = "auth-alert denied";
    verifyResult.textContent = "No biometric scan detected. Upload a photo, start webcam, or click a Demo Test Profile.";
    return;
  }

  const username = document.getElementById("authUsername").value.trim();

  const res = await fetch("/api/verify", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      policy_id: Number(zoneSelect.value),
      username: username || undefined,
      detected_age: latestDetection.age,
      detected_gender: latestDetection.gender,
      detected_emotion: latestDetection.emotion,
      confidence: latestDetection.confidence,
      face_descriptor: latestDetection.descriptor,
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    alert(data.error || "Verification failed");
    return;
  }

  verifyResult.className = `auth-alert ${data.decision === "GRANTED" ? "granted" : "denied"}`;
  verifyResult.innerHTML = `
    <strong>${data.decision === "GRANTED" ? "✅ ACCESS GRANTED" : "⛔ ACCESS DENIED"}</strong> —
    ${escapeHtml(data.zone_name)}<br>
    <span>Detected: <strong>${escapeHtml(data.detected_emotion)}</strong> | <strong>${data.detected_age} yrs</strong> | <strong>${escapeHtml(data.detected_gender)}</strong></span><br>
    <span>${escapeHtml(data.reason)}</span>
  `;

  await refreshLogs();
}

document.getElementById("authForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  await verifyCurrentDetection();
});

// Enroll User
document.getElementById("enrollForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const descriptor = latestDetection?.descriptor?.length
    ? latestDetection.descriptor
    : Array.from({ length: 128 }, () => Number((Math.random() * 0.2 - 0.1).toFixed(4)));

  const res = await fetch("/api/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      full_name: document.getElementById("enrollName").value,
      role: document.getElementById("enrollRole").value,
      department: document.getElementById("enrollDept").value,
      registered_gender: document.getElementById("enrollGender").value,
      registered_age: Number(document.getElementById("enrollAge").value),
      face_descriptor: descriptor,
    }),
  });

  if (!res.ok) {
    const err = await res.json();
    alert(err.error || "Failed to enroll user");
    return;
  }
  document.getElementById("enrollName").value = "";
  await refreshUsers();
});

async function refreshUsers() {
  const res = await fetch("/api/users");
  const users = await res.json();
  const tbody = document.getElementById("usersTableBody");
  tbody.innerHTML = "";
  users.forEach((u) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><strong>${escapeHtml(u.full_name)}</strong></td>
      <td>${escapeHtml(u.role)}</td>
      <td>${u.registered_age}</td>
      <td>${escapeHtml(u.registered_gender)}</td>
      <td><button class="btn danger sm" onclick="deleteUser(${u.id})">Delete</button></td>
    `;
    tbody.appendChild(tr);
  });
}

window.deleteUser = async (id) => {
  await fetch(`/api/users/${id}`, { method: "DELETE" });
  await refreshUsers();
};

// Policies CRUD
document.getElementById("policyForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await fetch("/api/policies", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      zone_name: document.getElementById("polZone").value,
      description: document.getElementById("polDesc").value,
      min_age: Number(document.getElementById("polMinAge").value),
      max_age: Number(document.getElementById("polMaxAge").value),
      allowed_gender: document.getElementById("polGender").value,
      require_registered_match: document.getElementById("polRequireMatch").checked,
    }),
  });
  if (!res.ok) {
    const err = await res.json();
    alert(err.error || "Could not create policy");
    return;
  }
  e.target.reset();
  await refreshPolicies();
});

window.togglePolicy = async (id) => {
  await fetch(`/api/policies/${id}/toggle`, { method: "PATCH" });
  await refreshPolicies();
};

window.deletePolicy = async (id) => {
  await fetch(`/api/policies/${id}`, { method: "DELETE" });
  await refreshPolicies();
};

// Audit Logs
async function refreshLogs() {
  const filter = document.getElementById("logFilter").value;
  const res = await fetch(`/api/logs${filter ? `?decision=${filter}` : ""}`);
  const logs = await res.json();
  const tbody = document.getElementById("logsTableBody");
  tbody.innerHTML = "";
  logs.forEach((l) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(l.timestamp)}</td>
      <td>${escapeHtml(l.user_name)}</td>
      <td>${escapeHtml(l.zone_name)}</td>
      <td>${l.detected_age} yrs / ${escapeHtml(l.detected_gender)}${l.detected_emotion ? ` / ${escapeHtml(l.detected_emotion)}` : ""}</td>
      <td><span class="badge ${l.decision === "GRANTED" ? "granted" : "denied"}">${l.decision}</span></td>
      <td>${escapeHtml(l.reason)}</td>
    `;
    tbody.appendChild(tr);
  });
}

document.getElementById("logFilter").addEventListener("change", refreshLogs);
document.getElementById("btnClearLogs").addEventListener("click", async () => {
  await fetch("/api/logs", { method: "DELETE" });
  await refreshLogs();
});

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

(async function init() {
  await Promise.all([refreshPolicies(), refreshUsers(), refreshLogs()]);
  loadModels();
})();
