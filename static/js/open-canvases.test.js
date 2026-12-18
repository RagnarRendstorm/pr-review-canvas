// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { paintProgress, renderOpenCanvases } from './open-canvases.js'

/** @param {unknown} body */
const answer = body =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })

/** @type {import('./contract-types.js').OpenCanvasInfo} */
const CANVAS = {
  number: 42,
  title: 'Widget',
  headSha: 'a'.repeat(40),
  webUrl: 'https://github.com/acme/widgets/pull/42',
  author: 'acme-dev',
  assignees: ['octo', 'reviewer'],
  canvasName: 'pr-42-20260910t120000z-aaaaaaaa-acme-widgets-canvas.zip',
  state: 'current',
  postedAt: '2026-09-10T10:00:00Z',
}

const EMPTY = {
  scanned: 3,
  truncated: false,
  checkedAt: '2026-09-10T12:00:00.000Z',
  canvases: [],
  warnings: [],
}

describe('renderOpenCanvases', () => {
  it('links each canvas to its review', () => {
    const root = document.createElement('div')
    renderOpenCanvases(root, { ...EMPTY, canvases: [CANVAS] }, '/acme/widgets/')
    const link = root.querySelector('li a')
    expect(link?.getAttribute('href')).toBe('/acme/widgets/review/42')
    expect(link?.textContent).toBe('#42 Widget')
    expect(root.textContent).toContain(CANVAS.canvasName)
    expect(root.textContent).toContain('@octo, @reviewer')
    expect(root.textContent).not.toContain('posted by')
    expect(root.querySelector('.pill')).toBeNull()
  })

  it('marks a canvas that names an older commit as stale', () => {
    const root = document.createElement('div')
    renderOpenCanvases(root, { ...EMPTY, canvases: [{ ...CANVAS, state: 'stale' }] }, '/acme/widgets/')
    expect(root.querySelector('li .pill.stale')?.textContent).toBe('stale')
  })

  it('says when no open review carries a canvas', () => {
    const root = document.createElement('div')
    renderOpenCanvases(root, EMPTY, '/acme/widgets/')
    expect(root.textContent).toBe('No published canvas on the 3 most recently updated open reviews.')
  })

  it('says when no review is open', () => {
    const root = document.createElement('div')
    renderOpenCanvases(root, { ...EMPTY, scanned: 0 }, '/acme/widgets/')
    expect(root.textContent).toBe('No open review to check for a published canvas.')
  })

  it('names a single review in the singular', () => {
    const root = document.createElement('div')
    renderOpenCanvases(root, { ...EMPTY, canvases: [CANVAS], scanned: 1 }, '/')
    expect(root.textContent).toContain('Checked the 1 most recently updated open review. Opening')
  })

  it('names the older reviews it did not check', () => {
    const root = document.createElement('div')
    renderOpenCanvases(root, { ...EMPTY, canvases: [CANVAS], scanned: 50, truncated: true }, '/')
    expect(root.textContent).toContain(
      'Checked the 50 most recently updated open reviews; older ones were not checked.'
    )
  })
})

describe('paintProgress', () => {
  it('shows how far the scan has come once it knows the total', () => {
    const root = document.createElement('div')
    paintProgress(root, { checked: 12, total: 50 })
    const line = root.querySelector('.pline')
    expect(line?.classList.contains('indeterminate')).toBe(false)
    expect(line?.getAttribute('role')).toBe('progressbar')
    expect(line?.getAttribute('aria-valuenow')).toBe('12')
    expect(line?.getAttribute('aria-valuemax')).toBe('50')
    expect(root.querySelector('.ptext')?.textContent).toBe('Checked 12 of 50 open reviews…')
  })

  it('slides the bar until the scan knows its total', () => {
    const root = document.createElement('div')
    paintProgress(root, { checked: 0, total: null })
    expect(root.querySelector('.pline')?.classList.contains('indeterminate')).toBe(true)
    expect(root.querySelector('.ptext')?.textContent).toBe('Checking open reviews for a published canvas…')
    expect(root.querySelector('.ptext')?.getAttribute('aria-live')).toBe('polite')
  })
})

describe('the home page panel', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
    document.body.innerHTML = ''
  })

  /** @param {unknown} value */
  const bootstrap = value => {
    document.body.innerHTML = `<script id="bootstrap" type="application/json">${JSON.stringify(value)}</script><section data-open-canvases></section>`
  }

  it('reads the scan and paints it', async () => {
    bootstrap({ base: '/acme/widgets/' })
    const fetch = vi.fn(async () => answer({ ...EMPTY, canvases: [CANVAS] }))
    vi.stubGlobal('fetch', fetch)
    vi.resetModules()
    await import('./open-canvases.js')
    await vi.waitFor(() => {
      expect(document.querySelector('[data-open-canvases] li')).not.toBeNull()
    })
    expect(fetch).toHaveBeenCalledWith('/acme/widgets/api/open-canvases', expect.anything())
  })

  it('asks again for the answer the scan behind the stored one found', async () => {
    bootstrap({ base: '/acme/widgets/' })
    const newer = { ...EMPTY, checkedAt: '2026-09-10T12:05:00.000Z', canvases: [CANVAS] }
    let scans = 0
    let polls = 0
    const fetch = vi.fn(async url => {
      if (String(url).endsWith('/progress')) {
        polls += 1
        return answer(
          polls === 1
            ? { running: true, checked: 2, total: 50, storedAt: null }
            : { running: false, checked: 0, total: null, storedAt: newer.checkedAt }
        )
      }
      scans += 1
      return answer(scans === 1 ? EMPTY : newer)
    })
    vi.stubGlobal('fetch', fetch)
    vi.resetModules()
    await import('./open-canvases.js')
    await vi.waitFor(() => {
      expect(document.querySelector('[data-open-canvases] li a')?.textContent).toBe('#42 Widget')
    })
    expect(scans).toBe(2)
  })

  it('says why the scan failed', async () => {
    bootstrap({ base: '/acme/widgets/' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw 'offline'
      })
    )
    vi.resetModules()
    await import('./open-canvases.js')
    await vi.waitFor(() => {
      expect(document.querySelector('[data-open-canvases] p')?.textContent).toBe(
        'Could not check open reviews: offline'
      )
    })
  })

  it('says why the scan failed when the failure is an Error', async () => {
    bootstrap({ base: '/acme/widgets/' })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline')
      })
    )
    vi.resetModules()
    await import('./open-canvases.js')
    await vi.waitFor(() => {
      expect(document.querySelector('[data-open-canvases] p')?.textContent).toBe(
        'Could not check open reviews: offline'
      )
    })
  })

  it('reads nothing when the page carries a bootstrap that is not JSON', async () => {
    document.body.innerHTML =
      '<script id="bootstrap" type="application/json">{</script><section data-open-canvases></section>'
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.resetModules()
    await import('./open-canvases.js')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reads nothing when the page carries no bootstrap', async () => {
    document.body.innerHTML = '<section data-open-canvases></section>'
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    vi.resetModules()
    await import('./open-canvases.js')
    expect(fetch).not.toHaveBeenCalled()
  })
})
