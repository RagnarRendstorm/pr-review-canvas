// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderOpenCanvases } from './open-canvases.js'

const CANVAS = {
  number: 42,
  title: 'Widget',
  headSha: 'a'.repeat(40),
  webUrl: 'https://github.com/acme/widgets/pull/42',
  author: 'acme-dev',
  canvasName: 'pr-42-20260910t120000z-aaaaaaaa-acme-widgets-canvas.zip',
  postedBy: 'octo',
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
    expect(root.textContent).toContain('posted by @octo')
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
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ...EMPTY, canvases: [CANVAS] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    )
    vi.stubGlobal('fetch', fetch)
    vi.resetModules()
    await import('./open-canvases.js')
    await vi.waitFor(() => {
      expect(document.querySelector('[data-open-canvases] li')).not.toBeNull()
    })
    expect(fetch).toHaveBeenCalledWith('/acme/widgets/api/open-canvases', expect.anything())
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
