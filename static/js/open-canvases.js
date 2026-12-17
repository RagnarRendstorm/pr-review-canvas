// @ts-check
// The home page's list of canvases published on open reviews. Opening a row opens the review,
// whose own discovery imports that canvas, so a row is a plain link. The list is read after the
// page paints: scanning the open reviews costs one request per review.
import { fetchJson, setApiBase } from './api.js'

/** @returns {{ base: string } | null} */
function readBootstrap() {
  const el = document.getElementById('bootstrap')
  if (!el?.textContent) {
    return null
  }
  try {
    return /** @type {{ base: string }} */ (JSON.parse(el.textContent))
  } catch {
    return null
  }
}

/**
 * @param {HTMLElement} root
 * @param {import('./contract-types.js').OpenCanvasesResponse} data
 * @param {string} base The project's base path, with a trailing slash.
 * @returns {void}
 */
export function renderOpenCanvases(root, data, base) {
  const doc = root.ownerDocument
  const plural = data.scanned === 1 ? '' : 's'
  if (data.canvases.length === 0) {
    const note = doc.createElement('p')
    note.className = 'muted'
    note.textContent =
      data.scanned === 0
        ? 'No open review to check for a published canvas.'
        : `No published canvas on the ${String(data.scanned)} most recently updated open review${plural}.`
    root.replaceChildren(note)
    return
  }
  const list = doc.createElement('ul')
  list.className = 'plain'
  for (const canvas of data.canvases) {
    const item = doc.createElement('li')
    const link = doc.createElement('a')
    link.href = `${base}review/${String(canvas.number)}`
    const number = doc.createElement('span')
    number.className = 'mono num'
    number.textContent = `#${String(canvas.number)}`
    link.append(number, ` ${canvas.title}`)
    const meta = doc.createElement('span')
    meta.className = 'muted'
    meta.textContent = ` ${canvas.canvasName} · posted by @${canvas.postedBy}`
    item.append(link, meta)
    list.append(item)
  }
  const note = doc.createElement('p')
  note.className = 'muted'
  note.textContent = `Checked the ${String(data.scanned)} most recently updated open review${plural}${
    data.truncated ? '; older ones were not checked' : ''
  }. Opening a review imports its canvas.`
  root.replaceChildren(list, note)
}

const root = document.querySelector('[data-open-canvases]')
const bootstrap = readBootstrap()
if (root instanceof HTMLElement && bootstrap !== null) {
  setApiBase(bootstrap.base)
  fetchJson('api/open-canvases').then(
    /** @param {unknown} data */
    data =>
      renderOpenCanvases(
        root,
        /** @type {import('./contract-types.js').OpenCanvasesResponse} */ (data),
        bootstrap.base
      ),
    (/** @type {unknown} */ err) => {
      const note = document.createElement('p')
      note.className = 'muted'
      note.textContent = `Could not check open reviews: ${err instanceof Error ? err.message : String(err)}`
      root.replaceChildren(note)
    }
  )
}
