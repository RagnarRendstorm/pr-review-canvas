// @ts-check
// The home page's list of canvases published on open reviews. Opening a row opens the review,
// whose own discovery imports that canvas, so a row is a plain link. The scan behind the list
// costs one request per review, so this module paints how far it has come, and asks again until
// the answer it painted is the one the scan found.
import { fetchJson, setApiBase } from './api.js'

/** How often the panel asks how the scan is going. */
const POLL_MS = 300
/** How long the panel waits for a fresher answer before it shows the one it has. */
const WAIT_MS = 60_000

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
 * Draws the scan's progress in the panel, replacing whatever is there. The bar is determinate
 * once the server knows how many reviews the scan reads, and slides until then.
 * @param {HTMLElement} root
 * @param {{ checked: number, total: number | null }} progress
 * @returns {void}
 */
export function paintProgress(root, progress) {
  const doc = root.ownerDocument
  let bar = root.querySelector('[data-open-canvases-progress]')
  if (bar === null) {
    bar = doc.createElement('div')
    bar.className = 'progress'
    bar.setAttribute('data-open-canvases-progress', '')
    const line = doc.createElement('div')
    line.className = 'pline indeterminate'
    line.append(doc.createElement('span'))
    const text = doc.createElement('span')
    text.className = 'ptext'
    text.setAttribute('role', 'status')
    text.setAttribute('aria-live', 'polite')
    bar.append(line, text)
    root.replaceChildren(bar)
  }
  const line = bar.querySelector('.pline')
  const fill = line?.querySelector('span') ?? null
  const text = bar.querySelector('.ptext')
  const total = progress.total
  if (line !== null && fill instanceof HTMLElement && typeof total === 'number' && total > 0) {
    const checked = Math.min(Math.max(progress.checked, 0), total)
    line.classList.remove('indeterminate')
    line.setAttribute('role', 'progressbar')
    line.setAttribute('aria-valuemin', '0')
    line.setAttribute('aria-valuemax', String(total))
    line.setAttribute('aria-valuenow', String(checked))
    line.setAttribute('aria-label', 'Open reviews checked for a published canvas')
    fill.style.width = `${String(Math.round((checked / total) * 100))}%`
    if (text !== null) {
      text.textContent = `Checked ${String(checked)} of ${String(total)} open reviews…`
    }
    return
  }
  if (text !== null) {
    text.textContent = 'Checking open reviews for a published canvas…'
  }
}

/**
 * The server's report of its scan, normalized so a missing field cannot stop the panel. Null when
 * the request fails, which the panel treats as one it cannot wait for.
 * @returns {Promise<import('./contract-types.js').OpenCanvasesProgress | null>}
 */
async function readProgress() {
  try {
    const raw = /** @type {Partial<import('./contract-types.js').OpenCanvasesProgress>} */ (
      await fetchJson('api/open-canvases/progress')
    )
    return {
      running: raw.running === true,
      checked: typeof raw.checked === 'number' ? raw.checked : 0,
      total: typeof raw.total === 'number' ? raw.total : null,
      storedAt: typeof raw.storedAt === 'string' ? raw.storedAt : null,
    }
  } catch {
    return null
  }
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Paints the scan's progress until `stop` is called, so a long first scan never looks stuck.
 * @param {HTMLElement} root
 * @returns {() => void}
 */
function watchProgress(root) {
  let busy = false
  const timer = setInterval(() => {
    if (busy) {
      return
    }
    busy = true
    void (async () => {
      const progress = await readProgress()
      busy = false
      if (progress?.running === true) {
        paintProgress(root, progress)
      }
    })()
  }, POLL_MS)
  return () => clearInterval(timer)
}

/**
 * The same answer, once the scan that was reading behind it has finished: the page paints a stored
 * answer at once, and waits here for the one that scan found.
 * @param {HTMLElement} root
 * @param {import('./contract-types.js').OpenCanvasesResponse} painted
 * @returns {Promise<import('./contract-types.js').OpenCanvasesResponse>}
 */
async function settle(root, painted) {
  const deadline = Date.now() + WAIT_MS
  let answer = painted
  while (Date.now() < deadline) {
    const progress = await readProgress()
    if (progress === null) {
      return answer
    }
    if (progress.running) {
      paintProgress(root, progress)
      await sleep(POLL_MS)
      continue
    }
    if (progress.storedAt === null || progress.storedAt === answer.checkedAt) {
      return answer
    }
    try {
      answer = await fetchJson('api/open-canvases')
    } catch {
      return answer
    }
  }
  return answer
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
    item.append(link)
    if (canvas.state === 'stale') {
      const state = doc.createElement('span')
      state.className = 'pill stale'
      state.textContent = 'stale'
      item.append(' ', state)
    }
    const meta = doc.createElement('span')
    meta.className = 'muted'
    const assigned = canvas.assignees.map(login => `@${login}`).join(', ')
    meta.textContent = ` ${[assigned, canvas.canvasName].filter(part => part !== '').join(' · ')}`
    item.append(meta)
    list.append(item)
  }
  const note = doc.createElement('p')
  note.className = 'muted'
  note.textContent = `Checked the ${String(data.scanned)} most recently updated open review${plural}${
    data.truncated ? '; older ones were not checked' : ''
  }. Opening a review imports its canvas.`
  root.replaceChildren(list, note)
}

/**
 * Paints the list, and keeps painting the scan's progress until the answer is current.
 * @param {HTMLElement} root
 * @param {string} base
 * @returns {Promise<void>}
 */
async function load(root, base) {
  const stop = watchProgress(root)
  /** @type {import('./contract-types.js').OpenCanvasesResponse} */
  let data
  try {
    data = await fetchJson('api/open-canvases')
  } finally {
    stop()
  }
  renderOpenCanvases(root, await settle(root, data), base)
}

const root = document.querySelector('[data-open-canvases]')
const bootstrap = readBootstrap()
if (root instanceof HTMLElement && bootstrap !== null) {
  setApiBase(bootstrap.base)
  load(root, bootstrap.base).catch((/** @type {unknown} */ err) => {
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = `Could not check open reviews: ${err instanceof Error ? err.message : String(err)}`
    root.replaceChildren(note)
  })
}
