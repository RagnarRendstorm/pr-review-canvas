// @vitest-environment node
import { buildCanvasZipName } from '../canvas/name.js'
import type { IssueComment } from '../contract/comments.js'
import {
  createFakeGh,
  type FakeGhRoute,
  ghError,
  ghJson,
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
    head: { sha: HEAD_SHA },
    updated_at: '2026-09-10T11:00:00Z',
    html_url: `https://github.com/acme/widgets/pull/${String(number)}`,
  }
}

const PULLS_PATH = 'repos/acme/widgets/pulls'
const commentsPath = (number: number) => `repos/acme/widgets/issues/${String(number)}/comments`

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
          canvasName: NAME,
          postedBy: 'octo',
          postedAt: '2026-09-10T10:00:00Z',
        },
      ],
      warnings: [],
    })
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
    gh.api = async () => {
      const { promise, reject } = Promise.withResolvers<unknown>()
      denials.push(reject)
      return promise
    }
    const { ctx } = await makeTestContext({ gh })
    const scanner = createOpenCanvasScanner(ctx)
    const first = scanner.scan()
    const second = scanner.scan({ refresh: true })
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
})
