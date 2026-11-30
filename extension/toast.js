;(() => {
  if (window.__turtleMoodboardToastInit) return
  window.__turtleMoodboardToastInit = true

  const ROOT_ID = "__turtle_moodboard_toast_root"
  let hideTimer = null

  function ensureRoot() {
    let el = document.getElementById(ROOT_ID)
    if (!el) {
      el = document.createElement("div")
      el.id = ROOT_ID
      el.style.cssText = [
        "position: fixed",
        "right: 16px",
        "bottom: 16px",
        "z-index: 2147483647",
        "max-width: 340px",
        "background: #14161a",
        "color: #f2f3f5",
        "border: 1px solid rgba(255,255,255,0.2)",
        "border-radius: 12px",
        "padding: 10px 12px",
        "font: 500 12px/1.45 Inter, system-ui, sans-serif",
        "box-shadow: 0 18px 44px rgba(0,0,0,0.6)",
      ].join(";")
      document.documentElement.appendChild(el)
    }
    return el
  }

  function renderToast(payload) {
    const root = ensureRoot()
    if (hideTimer) clearTimeout(hideTimer)
    root.textContent = ""

    if (payload.status === "loading" || payload.status === "error") {
      const line = document.createElement("div")
      line.textContent = payload.message || ""
      if (payload.status === "error") line.style.color = "#fca5a5"
      root.appendChild(line)
      if (payload.status === "error") {
        hideTimer = setTimeout(() => root.remove(), 4500)
      }
      return
    }

    const head = document.createElement("div")
    head.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:7px;font-weight:700;"
    const title = document.createElement("span")
    title.textContent = payload.graphSynced ? "Clipped to Trellis Graph" : "Clipped Locally"
    const close = document.createElement("button")
    close.textContent = "×"
    close.style.cssText = "background:none;border:none;color:#8b929e;cursor:pointer;font-size:15px;padding:0;"
    close.onclick = () => root.remove()
    head.append(title, close)
    root.appendChild(head)

    if (Array.isArray(payload.palette) && payload.palette.length > 0) {
      const strip = document.createElement("div")
      strip.style.cssText = "display:grid;grid-template-columns:repeat(5,1fr);height:26px;border-radius:7px;overflow:hidden;border:1px solid rgba(255,255,255,0.16);margin-bottom:7px;"
      for (const hex of payload.palette.slice(0, 5)) {
        const sw = document.createElement("button")
        sw.title = `Copy ${hex}`
        sw.style.cssText = `background:${hex};border:none;cursor:pointer;padding:0;`
        sw.onclick = () => navigator.clipboard?.writeText(hex)
        strip.appendChild(sw)
      }
      root.appendChild(strip)
    }

    if (payload.meta) {
      const metaLine = document.createElement("div")
      metaLine.style.cssText = "font-size:11px;color:#cbd5e1;margin-bottom:6px;"
      const key = payload.meta.synaesthesia?.keySignature ? ` · ${payload.meta.synaesthesia.keySignature}` : ""
      metaLine.textContent = `${payload.meta.mood}${key}`
      root.appendChild(metaLine)
    } else if (payload.analysisError) {
      const errLine = document.createElement("div")
      errLine.style.cssText = "font-size:11px;color:#fde68a;margin-bottom:6px;"
      errLine.textContent = `Vibe skipped: ${payload.analysisError}`
      root.appendChild(errLine)
    }

    const links = document.createElement("div")
    links.style.cssText = "display:flex;gap:10px;font-size:11px;"
    const mkLink = (label, href) => {
      const a = document.createElement("a")
      a.textContent = label
      a.href = href
      a.target = "_blank"
      a.rel = "noreferrer"
      a.style.cssText = "color:#93c5fd;text-decoration:none;font-weight:600;"
      return a
    }
    if (payload.moodboardUrl) links.appendChild(mkLink("Open in Moodboard ↗", payload.moodboardUrl))
    if (payload.paletteUrl) links.appendChild(mkLink("Turtle Palette ↗", payload.paletteUrl))
    root.appendChild(links)

    hideTimer = setTimeout(() => root.remove(), 5500)
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "turtle-moodboard-toast" && msg.payload) {
      renderToast(msg.payload)
    }
  })
})()
