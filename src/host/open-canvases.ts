// A scan of the open reviews for canvases someone published on them, so the home page can list
// those reviews before a reviewer knows any number. The scan reads the same text full discovery
// reads, but no diffs and no review comments, and it caches its answer briefly: every page view
// would otherwise cost one request per open review.
import { namesAnotherPr, rankCandidates } from '../canvas/name.js'
import type { OpenCanvasInfo, OpenCanvasesResponse } from '../contract/api.js'
import type { AppContext } from '../server/context.js'
import { collectCandidates, keepTrustedCandidates } from './attachments.js'

/** How many of the most recently updated open reviews one scan reads. */
export const SCAN_REVIEWS = 50
/** How many reviews one scan reads at a time. */
const SCAN_CONCURRENCY = 4
/** How long a scan's answer stands before the next page view reads the host again. */
export const SCAN_CACHE_MS = 60_000
/** How many warnings one answer carries; beyond that they would bury the canvases. */
const MAX_WARNINGS = 20

export interface OpenCanvasScanner {
  scan(opts?: { refresh?: boolean }): Promise<OpenCanvasesResponse>
}

/**
 * The scan for one context, with its answer kept for `SCAN_CACHE_MS`. `refresh` reads the host
 * again. A failed scan is not kept, so the next request tries again.
 */
export function createOpenCanvasScanner(ctx: AppContext): OpenCanvasScanner {
  let cached: { at: number; result: Promise<OpenCanvasesResponse> } | null = null
  return {
    scan(opts = {}) {
      const at = ctx.now().getTime()
      if (opts.refresh !== true && cached !== null && at - cached.at < SCAN_CACHE_MS) {
        return cached.result
      }
      const result = readOpenCanvases(ctx)
      cached = { at, result }
      void result.catch(() => {
        if (cached?.result === result) {
          cached = null
        }
      })
      return result
    },
  }
}

/** One pass over the open reviews. A review that cannot be read is a warning, not a failed scan. */
async function readOpenCanvases(ctx: AppContext): Promise<OpenCanvasesResponse> {
  const { host, repo } = ctx.config
  const reviews = await host.listOpenPrs(ctx.gh, repo, SCAN_REVIEWS)
  // One commenter's role is asked for once, however many reviews they posted on.
  const roles = new Map<string, boolean | Error>()
  const warnings: string[] = []
  const canvases: OpenCanvasInfo[] = []
  await eachLimit(reviews, SCAN_CONCURRENCY, async review => {
    try {
      const issueComments = await host.listIssueComments(ctx.gh, repo, review.number, review.headSha)
      const found = collectCandidates(
        {
          body: review.body,
          bodyUpdatedAt: review.updatedAt,
          bodyAuthor: review.author,
          comments: {
            fetchedAt: ctx.now().toISOString(),
            headSha: review.headSha,
            issueComments,
            reviewComments: [],
          },
        },
        repo,
        host.attachments
      )
      if (found.length === 0) {
        return
      }
      const kept = await keepTrustedCandidates(ctx, review.author, found, roles)
      warnings.push(...kept.warnings)
      // A canvas naming another review was attached to the wrong place; opening this one imports
      // nothing, so the list does not offer it.
      const best = rankCandidates(kept.trusted, {
        headSha: review.headSha,
        prNumber: review.number,
      }).find(candidate => !namesAnotherPr(candidate, review.number))
      if (best === undefined) {
        return
      }
      canvases.push({
        number: review.number,
        title: review.title,
        headSha: review.headSha,
        webUrl: review.webUrl,
        author: review.author,
        canvasName: best.name,
        postedBy: best.author.login,
        postedAt: best.postedAt,
      })
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      warnings.push(`could not read ${host.noun} #${String(review.number)}: ${reason}`)
    }
  })
  canvases.sort((a, b) => b.postedAt.localeCompare(a.postedAt) || b.number - a.number)
  return {
    scanned: reviews.length,
    truncated: reviews.length >= SCAN_REVIEWS,
    checkedAt: ctx.now().toISOString(),
    canvases,
    warnings: [...new Set(warnings)].slice(0, MAX_WARNINGS),
  }
}

/** Runs `work` over `items`, at most `limit` at a time. */
async function eachLimit<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>
): Promise<void> {
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next
      next += 1
      await work(items[index] as T)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}
