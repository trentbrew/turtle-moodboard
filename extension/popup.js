const API_BASE = "http://127.0.0.1:19557"

const statusEl = document.getElementById("status")
const boardSelect = document.getElementById("boardSelect")
const analyzeToggle = document.getElementById("analyzeToggle")
const pickerBtn = document.getElementById("pickerBtn")
const scanBtn = document.getElementById("scanBtn")
const videoBtn = document.getElementById("videoBtn")
const scanGrid = document.getElementById("scanGrid")
const hintEl = document.getElementById("hint")

async function init() {
  const stored = await chrome.storage.local.get({ analyze: false, boardId: "" })
  analyzeToggle.checked = Boolean(stored.analyze)

  try {
    const [healthRes, boardsRes] = await Promise.all([
      fetch(`${API_BASE}/health`),
      fetch(`${API_BASE}/api/boards`),
    ])
    if (healthRes.ok) {
      statusEl.textContent = "connected :19557"
      statusEl.className = "status ok"
    } else {
      throw new Error("bad health")
    }
    if (boardsRes.ok) {
      const data = await boardsRes.json()
      for (const b of data.docs || []) {
        const opt = document.createElement("option")
        opt.value = b.id
        opt.textContent = `${b.name} (${(b.items || []).length})`
        boardSelect.appendChild(opt)
      }
      if (stored.boardId) boardSelect.value = stored.boardId
    }
  } catch {
    statusEl.textContent = "offline (:19557)"
    statusEl.className = "status err"
  }
}

analyzeToggle.addEventListener("change", () => {
  void chrome.storage.local.set({ analyze: analyzeToggle.checked })
})

boardSelect.addEventListener("change", () => {
  void chrome.storage.local.set({ boardId: boardSelect.value })
})

pickerBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "turtle-moodboard-start-picker" })
  window.close()
})

videoBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.url) return
  videoBtn.disabled = true
  videoBtn.textContent = "Downloading & extracting..."
  await chrome.runtime.sendMessage({
    type: "turtle-moodboard-clip-video",
    pageUrl: tab.url,
    tabId: tab.id,
    analyze: analyzeToggle.checked,
    boardId: boardSelect.value,
  })
  window.close()
})

scanBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.id) return
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => {
      const seen = new Set()
      const found = []
      for (const img of document.querySelectorAll("img")) {
        const rect = img.getBoundingClientRect()
        const src = img.currentSrc || img.src
        if (!src || seen.has(src)) continue
        if (Math.max(rect.width, img.naturalWidth || 0) < 110) continue
        seen.add(src)
        found.push({ url: src, title: img.alt || document.title })
      }
      return found.slice(0, 30)
    },
  })

  scanGrid.textContent = ""
  const items = result || []
  scanGrid.hidden = items.length === 0
  hintEl.textContent = items.length ? `${items.length} images found — click to clip` : "No large images found"

  for (const img of items) {
    const btn = document.createElement("button")
    btn.className = "thumb"
    btn.title = img.title
    const el = document.createElement("img")
    el.src = img.url
    btn.appendChild(el)
    btn.onclick = async () => {
      btn.style.opacity = "0.45"
      await chrome.runtime.sendMessage({
        type: "turtle-moodboard-clip",
        imageUrl: img.url,
        pageUrl: tab.url,
        title: img.title,
        tabId: tab.id,
        analyze: analyzeToggle.checked,
        boardId: boardSelect.value,
      })
      btn.style.outline = "2px solid #2a9d8f"
      btn.style.opacity = "1"
    }
    scanGrid.appendChild(btn)
  }
})

void init()
