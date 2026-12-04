const API_BASE = "http://127.0.0.1:19557"
const PALETTE_BASE = "http://127.0.0.1:19556"

const MENU_CLIP = "turtle-moodboard-clip"
const MENU_CLIP_ANALYZE = "turtle-moodboard-clip-analyze"
const MENU_CLIP_VIDEO = "turtle-moodboard-clip-video"

function ensureMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_CLIP,
      title: "Clip to Turtle Moodboard",
      contexts: ["image"],
    })
    chrome.contextMenus.create({
      id: MENU_CLIP_ANALYZE,
      title: "Clip & Analyze Vibe",
      contexts: ["image"],
    })
    chrome.contextMenus.create({
      id: MENU_CLIP_VIDEO,
      title: "Clip Video (mp4 + Color Script)",
      contexts: ["page", "video"],
    })
  })
}

chrome.runtime.onInstalled.addListener(ensureMenus)
chrome.runtime.onStartup.addListener(ensureMenus)

async function getSettings() {
  const stored = await chrome.storage.local.get({
    analyze: false,
    boardId: "",
  })
  return stored
}

async function fetchImageBlobInWorker(imageUrl) {
  const res = await fetch(imageUrl, { credentials: "include" })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const blob = await res.blob()
  if (!blob.type.startsWith("image/") && blob.size < 64) {
    throw new Error("not an image")
  }
  return blob
}

function guessFilename(imageUrl, mimeType) {
  try {
    const u = new URL(imageUrl)
    const last = u.pathname.split("/").filter(Boolean).pop()
    if (last && /\.[a-z0-9]{2,5}$/i.test(last)) return last
  } catch {}
  const ext = (mimeType || "image/png").split("/")[1]?.split(";")[0] || "png"
  return `clip-${Date.now()}.${ext}`
}

/**
 * Fallback inside the active tab when a CDN rejects service-worker fetches
 * (e.g., strict SameSite cookies or hotlink referer headers).
 */
async function fetchBlobInTab(tabId, imageUrl) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (url) => {
      try {
        const r = await fetch(url, { credentials: "include" })
        if (!r.ok) return null
        const buf = await r.arrayBuffer()
        const bytes = new Uint8Array(buf)
        let bin = ""
        const chunk = 0x8000
        for (let i = 0; i < bytes.length; i += chunk) {
          bin += String.fromCharCode(...bytes.subarray(i, i + chunk))
        }
        return { base64: btoa(bin), type: r.headers.get("content-type") || "image/png" }
      } catch {
        return null
      }
    },
    args: [imageUrl],
  })
  if (!result?.base64) return null
  const bin = atob(result.base64)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
  return new Blob([arr], { type: result.type })
}

async function showPageToast(tabId, payload) {
  if (!tabId) return
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["toast.js"],
    })
    await chrome.tabs.sendMessage(tabId, { type: "turtle-moodboard-toast", payload })
  } catch {
    // Restricted pages (chrome://) can't host content scripts
  }
}

export async function clipImage({ imageUrl, pageUrl, title, tabId, analyze, boardId }) {
  const settings = await getSettings()
  const shouldAnalyze = analyze ?? settings.analyze
  const targetBoardId = boardId !== undefined ? boardId : settings.boardId

  await showPageToast(tabId, {
    status: "loading",
    message: shouldAnalyze ? "Clipping & analyzing vibe..." : "Clipping to Turtle Moodboard...",
  })

  try {
    let blob = null
    if (imageUrl.startsWith("data:")) {
      blob = await (await fetch(imageUrl)).blob()
    } else {
      try {
        blob = await fetchImageBlobInWorker(imageUrl)
      } catch {
        if (tabId) blob = await fetchBlobInTab(tabId, imageUrl)
      }
    }

    let res
    if (blob && blob.size > 0) {
      const form = new FormData()
      const filename = guessFilename(imageUrl, blob.type)
      form.append("file", new File([blob], filename, { type: blob.type || "image/png" }))
      form.append("sourceUrl", imageUrl)
      if (pageUrl) form.append("pageUrl", pageUrl)
      if (title) form.append("title", title)
      if (shouldAnalyze) form.append("analyze", "true")
      if (targetBoardId) form.append("boardId", targetBoardId)
      res = await fetch(`${API_BASE}/api/uploads`, { method: "POST", body: form })
    } else {
      res = await fetch(`${API_BASE}/api/uploads`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          url: imageUrl,
          pageUrl,
          title,
          // Unchecked means "queue it": the server analyzes every clip in the background.
          analyze: shouldAnalyze || undefined,
          boardId: targetBoardId || undefined,
        }),
      })
    }

    const data = await res.json().catch(() => null)
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || `Server returned ${res.status}`)
    }

    const paletteHash = (data.palette || []).map((h) => h.replace(/^#/, "").toLowerCase()).join("-")
    const payload = {
      status: "ok",
      palette: data.palette || [],
      meta: data.meta || null,
      graphSynced: Boolean(data.graphSynced),
      pinnedBoardId: data.pinnedBoardId || null,
      analysisError: data.analysisError || null,
      moodboardUrl: `${API_BASE}/?palette=${paletteHash}`,
      paletteUrl: paletteHash ? `${PALETTE_BASE}/#${paletteHash}` : PALETTE_BASE,
    }
    await showPageToast(tabId, payload)
    return { ok: true, ...payload }
  } catch (err) {
    const message =
      err instanceof TypeError
        ? "Turtle Moodboard offline (:19557) — run: turtle moodboard"
        : err?.message || "Clip failed"
    await showPageToast(tabId, { status: "error", message })
    return { ok: false, error: message }
  }
}

async function togglePickerOnTab(tab) {
  if (!tab?.id) return
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["toast.js", "picker.js"],
    })
    await chrome.tabs.sendMessage(tab.id, { type: "turtle-moodboard-toggle-picker" })
  } catch {}
}

export async function clipVideo({ pageUrl, tabId, analyze, boardId }) {
  const settings = await getSettings()
  const shouldAnalyze = analyze ?? settings.analyze
  const targetBoardId = boardId !== undefined ? boardId : settings.boardId

  await showPageToast(tabId, {
    status: "loading",
    message: "Downloading mp4 & extracting Color Script...",
  })

  try {
    const res = await fetch(`${API_BASE}/api/videos/ingest`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: pageUrl,
        analyze: shouldAnalyze || undefined,
        boardId: targetBoardId || undefined,
      }),
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || !data?.ok || !data?.video) {
      throw new Error(data?.error || `Server returned ${res.status}`)
    }
    const palette = data.video.colorScript || []
    const paletteHash = palette.map((h) => h.replace(/^#/, "").toLowerCase()).join("-")
    const payload = {
      status: "ok",
      palette,
      meta: data.video.meta || null,
      graphSynced: Boolean(data.graphSynced),
      pinnedBoardId: data.pinnedBoardId || null,
      analysisError: data.analysisError || null,
      moodboardUrl: `${API_BASE}/?palette=${paletteHash}`,
      paletteUrl: paletteHash ? `${PALETTE_BASE}/#${paletteHash}` : PALETTE_BASE,
    }
    await showPageToast(tabId, payload)
    return { ok: true, ...payload }
  } catch (err) {
    const message =
      err instanceof TypeError
        ? "Turtle Moodboard offline (:19557) — run: turtle moodboard"
        : err?.message || "Video clip failed"
    await showPageToast(tabId, { status: "error", message })
    return { ok: false, error: message }
  }
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_CLIP_VIDEO) {
    const targetUrl = info.pageUrl || tab?.url || ""
    if (!targetUrl) return
    void clipVideo({ pageUrl: targetUrl, tabId: tab?.id })
    return
  }
  if (!info.srcUrl) return
  const analyze = info.menuItemId === MENU_CLIP_ANALYZE
  void clipImage({
    imageUrl: info.srcUrl,
    pageUrl: info.pageUrl || tab?.url || "",
    title: tab?.title || "",
    tabId: tab?.id,
    analyze,
  })
})

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-picker") return
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  await togglePickerOnTab(tab)
})

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "turtle-moodboard-clip") {
    void clipImage({
      imageUrl: msg.imageUrl,
      pageUrl: msg.pageUrl || sender.tab?.url || "",
      title: msg.title || sender.tab?.title || "",
      tabId: msg.tabId ?? sender.tab?.id,
      analyze: msg.analyze,
      boardId: msg.boardId,
    }).then(sendResponse)
    return true
  }
  if (msg?.type === "turtle-moodboard-clip-video") {
    void clipVideo({
      pageUrl: msg.pageUrl || sender.tab?.url || "",
      tabId: msg.tabId ?? sender.tab?.id,
      analyze: msg.analyze,
      boardId: msg.boardId,
    }).then(sendResponse)
    return true
  }
  if (msg?.type === "turtle-moodboard-start-picker") {
    void chrome.tabs.query({ active: true, currentWindow: true }).then(async ([tab]) => {
      await togglePickerOnTab(tab)
      sendResponse({ ok: true })
    })
    return true
  }
  return false
})
