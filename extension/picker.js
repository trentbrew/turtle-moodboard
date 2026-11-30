;(() => {
  if (window.__turtleMoodboardPickerInit) return
  window.__turtleMoodboardPickerInit = true

  let active = false
  let overlay = null
  let badge = null
  let hoveredInfo = null

  function extractUrlFromBg(bg) {
    const m = bg && bg.match(/url\(["']?(.*?)["']?\)/)
    return m ? m[1] : null
  }

  function resolveCandidate(el) {
    let cur = el
    for (let depth = 0; cur && depth < 5; depth++, cur = cur.parentElement) {
      if (cur.tagName === "IMG") {
        const src = cur.currentSrc || cur.src
        if (src && !src.startsWith("data:image/svg+xml")) {
          return {
            el: cur,
            url: src,
            title: cur.alt || document.title,
            rect: cur.getBoundingClientRect(),
          }
        }
      }
      const bg = getComputedStyle(cur).backgroundImage
      const bgUrl = extractUrlFromBg(bg)
      if (bgUrl) {
        return {
          el: cur,
          url: bgUrl,
          title: document.title,
          rect: cur.getBoundingClientRect(),
        }
      }
    }
    return null
  }

  function stopPicker() {
    active = false
    hoveredInfo = null
    document.removeEventListener("mousemove", onMove, true)
    document.removeEventListener("click", onClick, true)
    document.removeEventListener("keydown", onKeydown, true)
    overlay?.remove()
    badge?.remove()
    overlay = null
    badge = null
  }

  function onMove(e) {
    if (!active) return
    const candidate = resolveCandidate(e.target)
    if (!candidate || candidate.rect.width < 48 || candidate.rect.height < 48) {
      if (overlay) overlay.style.display = "none"
      hoveredInfo = null
      return
    }
    hoveredInfo = candidate
    if (overlay) {
      const r = candidate.rect
      overlay.style.display = "block"
      overlay.style.left = `${r.left}px`
      overlay.style.top = `${r.top}px`
      overlay.style.width = `${r.width}px`
      overlay.style.height = `${r.height}px`
      overlay.dataset.dims = `${Math.round(r.width)}×${Math.round(r.height)}`
    }
  }

  function onClick(e) {
    if (!active) return
    if (!hoveredInfo) return
    e.preventDefault()
    e.stopPropagation()

    const chosen = hoveredInfo
    chrome.runtime.sendMessage({
      type: "turtle-moodboard-clip",
      imageUrl: chosen.url,
      pageUrl: window.location.href,
      title: chosen.title,
    })

    if (!e.shiftKey) {
      stopPicker()
    }
  }

  function onKeydown(e) {
    if (e.key === "Escape") {
      e.preventDefault()
      stopPicker()
    }
  }

  function startPicker() {
    if (active) {
      stopPicker()
      return
    }
    active = true

    overlay = document.createElement("div")
    overlay.style.cssText = [
      "position: fixed",
      "display: none",
      "pointer-events: none",
      "z-index: 2147483645",
      "border: 2px solid #2a9d8f",
      "background: rgba(42,157,143,0.14)",
      "border-radius: 6px",
      "box-sizing: border-box",
    ].join(";")

    badge = document.createElement("div")
    badge.textContent = "Turtle Moodboard Picker · Click to clip (Shift+Click for multi · Esc to exit)"
    badge.style.cssText = [
      "position: fixed",
      "top: 12px",
      "left: 50%",
      "transform: translateX(-50%)",
      "z-index: 2147483646",
      "background: #14161a",
      "color: #f2f3f5",
      "border: 1px solid rgba(255,255,255,0.22)",
      "border-radius: 999px",
      "padding: 6px 14px",
      "font: 600 12px/1.2 Inter, system-ui, sans-serif",
      "box-shadow: 0 10px 28px rgba(0,0,0,0.5)",
      "pointer-events: none",
    ].join(";")

    document.documentElement.append(overlay, badge)
    document.addEventListener("mousemove", onMove, true)
    document.addEventListener("click", onClick, true)
    document.addEventListener("keydown", onKeydown, true)
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "turtle-moodboard-toggle-picker") {
      startPicker()
    }
  })
})()
