// @vitest-environment node
import { rm } from 'node:fs/promises'
import { vi } from 'vitest'
import { buildCanvasZipName } from '../canvas/name.js'
import type { IssueComment } from '../contract/comments.js'
import {
  createFakeGh,
  type FakeGh,
  type FakeGhRoute,
  ghError,
  ghJson,
  makeTempDir,
  makeTestContext,
  TEST_REPO,
} from '../testing/fakes.js'
import { HEAD_SHA } from '../testing/synthetic.js'
import { createOpenCanvasScanner } from './open-canvases.js'

const NAME = buildCanvasZipName({
  repo: TEST_REPO,
  headSha: HEAD_SHA,
  generatedAt: '2026-09-10T12:00:00Z',
  prNumber: 42,
})

/** The comment the tool posts when it shares a canvas, as the host reports it. */
function canvasComment(opts: { login: string; association: string; name?: string }): IssueComment {
  return {
    id: 1,
    author: opts.login,
    body: `PR Review Canvas for commit ${HEAD_SHA}.\n\n<!-- pr-review-canvas:v1\n${opts.name ?? NAME}\nYWJj\n-->`,
    createdAt: '2026-09-10T10:00:00Z',
    updatedAt: '2026-09-10T10:00:00Z',
    url: 'https://github.com/acme/widgets/pull/42#issuecomment-1',
    authorAssociation: opts.association,
  }
}

/** The comment as GitHub's REST API sends it, which is what the listing maps. */
function rawComment(opts: { login: string; association: string; name?: string }) {
  const comment = canvasComment(opts)
  return {
    id: comment.id,
    user: { login: comment.author },
    body: comment.body,
    created_at: comment.createdAt,
    updated_at: comment.updatedAt,
    html_url: comment.url,
    author_association: comment.authorAssociation,
  }
}

function openPull(number: number) {
  return {
    number,
    title: `Widget ${String(number)}`,
    body: '',
    user: { login: 'acme-dev' },
    assignees: [{ login: 'reviewer' }],
    head: { sha: HEAD_SHA },
    updated_at: '2026-09-10T11:00:00Z',
    html_url: `https://github.com/acme/widgets/pull/${String(number)}`,
  }
}

const PULLS_PATH = 'repos/acme/widgets/pulls'
const commentsPath = (number: number) => `repos/acme/widgets/issues/${String(number)}/comments`

/** A host with one open pull request that carries a canvas. */
function canvasHost(): FakeGh {
  return createFakeGh({
    routes: {
      [PULLS_PATH]: ghJson([openPull(42)]),
      [commentsPath(42)]: ghJson([rawComment({ login: 'octo', association: 'MEMBER' })]),
    },
  })
}

describe('createOpenCanvasScanner', () => {
  it('lists the canvas published on an open pull request', async () => {
    const gh = createFakeGh({
      routes: {
        [PULLS_PATH]: ghJson([openPull(42)]),
        [commentsPath(42)]: ghJson([rawComment({ login: 'octo', association: 'MEMBER' })]),
      },
    })
    const { ctx } = await makeTestContext({ gh })
    expect(await createOpenCanvasScanner(ctx).scan()).toEqual({
      scanned: 1,
      truncated: false,
      checkedAt: '2026-09-10T12:00:00.000Z',
      canvases: [
        {
          number: 42,
          title: 'Widget 42',
          headSha: HEAD_SHA,
          webUrl: 'https://github.com/acme/widgets/pull/42',
          author: 'acme-dev',
          assignees: ['reviewer'],
          canvasName: NAME,
          state: 'current',
          postedAt: '2026-09-10T10:00:00Z',
        },
      ],
      warnings: [],
    })
  })

  it('marks a canvas that names an older commit as stale', async () => {
    const older = buildCanvasZipName({
      repo: TEST_REPO,
      headSha: 'b'.repeat(40),
      generatedAt: '2026-09-10T12:00:00Z',
      prNumber: 42,
    })
    const gh = createFakeGh({
      routes: {
        [PULLS_PATH]: ghJson([openPull(42)]),
        [commentsPath(42)]: ghJson([rawComment({ login: 'octo', association: 'MEMBER', name: older })]),
      },
    })
    const body = await createOpenCanvasScanner((await makeTestContext({ gh })).ctx).scan()
    expect(body.canvases).toMatchObject([{ number: 42, canvasName: older, state: 'stale' }])
  })

  it('reads the review a listed row opens, ahead of the click', async () => {
    const { ctx } = await makeTestContext({ gh: canvasHost() })
    const warm = vi.fn(async () => undefined)
    await createOpenCanvasScanner(ctx, warm).scan()
    await vi.waitFor(() => {
      expect(warm).toHaveBeenCalledWith(42)
    })
  })

  it('answers a scan before it reads the reviews behind its rows', async () => {
    const { ctx } = await makeTestContext({ gh: canvasHost() })
    const never = Promise.withResolvers<void>().promise
    const body = await createOpenCanvasScanner(ctx, () => never).scan()
    expect(body.canvases.map(canvas => canvas.number)).toEqual([42])
  })

  it('reads each row at most once per head', async () => {
    const { ctx } = await makeTestContext({ gh: canvasHost() })
    const warm = vi.fn(async () => undefined)
    const scanner = createOpenCanvasScanner(ctx, warm)
    await scanner.scan()
    await vi.waitFor(() => {
      expect(warm).toHaveBeenCalledTimes(1)
    })
    await scanner.scan({ refresh: true })
    expect(warm).toHaveBeenCalledTimes(1)
  })

  it('reads no review when no row has a canvas', async () => {
    const gh = createFakeGh({
      routes: { [PULLS_PATH]: ghJson([openPull(42)]), [commentsPath(42)]: ghJson([]) },
    })
    const { ctx } = await makeTestContext({ gh })
    const warm = vi.fn(async () => undefined)
    await createOpenCanvasScanner(ctx, warm).scan()
    expect(warm).not.toHaveBeenCalled()
  })

  it('skips a canvas posted by someone without a role on the repository', async () => {
    const gh = createFakeGh({
      routes: {
        [PULLS_PATH]: ghJson([openPull(42)]),
        [commentsPath(42)]: ghJson([rawComment({ login: 'stranger', association: 'NONE' })]),
      },
    })
    const body = await createOpenCanvasScanner((await makeTestContext({ gh })).ctx).scan()
    expect(body.canvases).toEqual([])
    expect(body.warnings).toEqual([
      `skipped ${NAME}, posted by @stranger, who is neither the pull request's author nor has a role on acme/widgets`,
    ])
  })

  it('does not offer a canvas whose name carries another review', async () => {
    const other = buildCanvasZipName({
      repo: TEST_REPO,
      headSha: HEAD_SHA,
      generatedAt: '2026-09-10T12:00:00Z',
      prNumber: 99,
    })
    const gh = createFakeGh({
      routes: {
        [PULLS_PATH]: ghJson([openPull(42)]),
        [commentsPath(42)]: ghJson([rawComment({ login: 'octo', association: 'MEMBER', name: other })]),
      },
    })
    const body = await createOpenCanvasScanner((await makeTestContext({ gh })).ctx).scan()
    expect(body.canvases).toEqual([])
    expect(body.warnings).toEqual([])
  })

  it('keeps reading the other reviews when one cannot be read', async () => {
    const gh = createFakeGh({
      routes: {
        [PULLS_PATH]: ghJson([openPull(42), openPull(43), openPull(44)]),
        [commentsPath(42)]: ghJson([rawComment({ login: 'octo', association: 'MEMBER' })]),
        [commentsPath(43)]: ghError(new Error('rate limited')),
        [commentsPath(44)]: ghError('stack down' as unknown as Error),
      },
    })
    const body = await createOpenCanvasScanner((await makeTestContext({ gh })).ctx).scan()
    expect(body.canvases.map(canvas => canvas.number)).toEqual([42])
    expect(body.warnings).toEqual([
      'could not read pull request #43: rate limited',
      'could not read pull request #44: stack down',
    ])
  })

  it('does not read the host again within the cache window', async () => {
    const gh = createFakeGh({
      routes: {
        [PULLS_PATH]: ghJson([openPull(42)]),
        [commentsPath(42)]: ghJson([]),
      },
    })
    const { ctx } = await makeTestContext({ gh })
    const scanner = createOpenCanvasScanner(ctx)
    const reads = (): number => gh.calls.filter(call => call.kind === 'api').length
    await scanner.scan()
    expect(reads()).toBe(2)
    await scanner.scan()
    expect(reads()).toBe(2)
    await scanner.scan({ refresh: true })
    expect(reads()).toBe(4)
  })

  it('does not cache a failed scan', async () => {
    const gh = createFakeGh({ routes: { [PULLS_PATH]: ghError(new Error('stack down')) } })
    const { ctx } = await makeTestContext({ gh })
    const scanner = createOpenCanvasScanner(ctx)
    await expect(scanner.scan()).rejects.toThrow('stack down')
    gh.api = async () => []
    expect((await scanner.scan()).scanned).toBe(0)
  })

  it('orders canvases posted at the same time by review number', async () => {
    const nameFor = (number: number): string =>
      buildCanvasZipName({
        repo: TEST_REPO,
        headSha: HEAD_SHA,
        generatedAt: '2026-09-10T12:00:00Z',
        prNumber: number,
      })
    const gh = createFakeGh({
      routes: {
        [PULLS_PATH]: ghJson([openPull(42), openPull(43), openPull(44)]),
        [commentsPath(42)]: ghJson([rawComment({ login: 'octo', association: 'MEMBER', name: nameFor(42) })]),
        [commentsPath(43)]: ghJson([rawComment({ login: 'octo', association: 'MEMBER', name: nameFor(43) })]),
      },
    })
    const body = await createOpenCanvasScanner((await makeTestContext({ gh })).ctx).scan()
    expect(body.canvases.map(canvas => canvas.number)).toEqual([43, 42])
  })

  it('keeps a newer scan when an older one fails', async () => {
    const gh = createFakeGh()
    const denials: Array<(err: Error) => void> = []
    const arrived = Promise.withResolvers<void>()
    gh.api = async () => {
      const { promise, reject } = Promise.withResolvers<unknown>()
      denials.push(reject)
      if (denials.length === 2) {
        arrived.resolve()
      }
      return promise
    }
    const { ctx } = await makeTestContext({ gh })
    const scanner = createOpenCanvasScanner(ctx)
    const first = scanner.scan()
    const second = scanner.scan({ refresh: true })
    await arrived.promise
    for (const deny of denials) {
      deny(new Error('down'))
    }
    await expect(first).rejects.toThrow('down')
    await expect(second).rejects.toThrow('down')
    gh.api = async () => []
    expect((await scanner.scan()).scanned).toBe(0)
  })

  it('says when there are more open reviews than it read', async () => {
    const pulls = Array.from({ length: 50 }, (_, i) => openPull(i + 1))
    const routes: Record<string, FakeGhRoute> = { [PULLS_PATH]: ghJson(pulls) }
    for (const pull of pulls) {
      routes[commentsPath(pull.number)] = ghJson([])
    }
    const body = await createOpenCanvasScanner(
      (await makeTestContext({ gh: createFakeGh({ routes }) })).ctx
    ).scan()
    expect(body).toMatchObject({ scanned: 50, truncated: true, canvases: [] })
  })

  it('reports how many reviews the running scan has read', async () => {
    const gates: Array<PromiseWithResolvers<unknown>> = []
    const arrived = Promise.withResolvers<void>()
    const gh = createFakeGh()
    gh.api = p => {
      gh.calls.push({ kind: 'api', path: p, params: {} })
      if (p === PULLS_PATH) {
        return Promise.resolve([openPull(42), openPull(43)])
      }
      const gate = Promise.withResolvers<unknown>()
      gates.push(gate)
      if (gates.length === 2) {
        arrived.resolve()
      }
      return gate.promise
    }
    const { ctx } = await makeTestContext({ gh })
    const scanner = createOpenCanvasScanner(ctx)
    expect(scanner.progress()).toEqual({ running: false, checked: 0, total: null, storedAt: null })
    const scan = scanner.scan()
    await arrived.promise
    expect(scanner.progress()).toEqual({ running: true, checked: 0, total: 2, storedAt: null })
    gates[0]?.resolve([])
    await vi.waitFor(() => {
      expect(scanner.progress().checked).toBe(1)
    })
    gates[1]?.resolve([])
    const body = await scan
    expect(scanner.progress()).toEqual({
      running: false,
      checked: 0,
      total: null,
      storedAt: body.checkedAt,
    })
  })

  it('answers a restarted process from the scan the last one stored', async () => {
    const dataDir = await makeTempDir()
    const gh = canvasHost()
    try {
      const first = await makeTestContext({ gh, dataDir })
      expect((await createOpenCanvasScanner(first.ctx).scan()).canvases).toHaveLength(1)
      const reads = gh.calls.length
      const second = await makeTestContext({ gh, dataDir })
      const body = await createOpenCanvasScanner(second.ctx).scan()
      expect(body.canvases.map(canvas => canvas.number)).toEqual([42])
      expect(gh.calls.length).toBe(reads)
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('paints the stored answer while it reads the host again', async () => {
    const dataDir = await makeTempDir()
    const gh = canvasHost()
    try {
      await createOpenCanvasScanner((await makeTestContext({ gh, dataDir })).ctx).scan()
      const gate = Promise.withResolvers<unknown>()
      const arrived = Promise.withResolvers<void>()
      gh.api = p => {
        gh.calls.push({ kind: 'api', path: p, params: {} })
        if (p === PULLS_PATH) {
          return Promise.resolve([openPull(43)])
        }
        arrived.resolve()
        return gate.promise
      }
      const later = await makeTestContext({
        gh,
        dataDir,
        now: () => new Date('2026-09-10T12:05:00.000Z'),
      })
      const scanner = createOpenCanvasScanner(later.ctx)
      // Five minutes old: past the cache, inside the day a stored answer may paint.
      const painted = await scanner.scan()
      expect(painted.canvases.map(canvas => canvas.number)).toEqual([42])
      await arrived.promise
      expect(scanner.progress()).toMatchObject({ running: true, total: 1 })
      gate.resolve([])
      await vi.waitFor(() => {
        expect(scanner.progress().running).toBe(false)
      })
      expect((await scanner.scan()).canvases).toEqual([])
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })
})
