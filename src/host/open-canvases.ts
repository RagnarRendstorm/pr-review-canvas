// A scan of the open reviews for canvases someone published on them, so the home page can list
// those reviews before a reviewer knows any number. The scan reads the same text full discovery
// reads, but no diffs and no review comments. Its answer is kept in memory for a minute and on
// disk for a day: the page paints the stored answer at once, and the scan refreshes it behind it.
// The scan reports how many reviews it has read, so a first scan shows its progress. After the
// answer, the first few rows have their review read behind them, so a click on one is fast.
import path from 'node:path'
import { z } from 'zod'
import { namesAnotherPr, rankCandidates } from '../canvas/name.js'
import type { OpenCanvasInfo, OpenCanvasesProgress, OpenCanvasesResponse } from '../contract/api.js'
import type { AppContext } from '../server/context.js'
import { readJsonOrDefault, writeJsonAtomic } from '../store/atomic-json.js'
import { repoDir } from '../store/data-dir.js'
import { collectCandidates, keepTrustedCandidates } from './attachments.js'

/** How many of the most recently updated open reviews one scan reads. */
export const SCAN_REVIEWS = 50
/** How many reviews one scan reads at a time. */
const SCAN_CONCURRENCY = 8
/** How long a scan's answer stands before the next page view reads the host again. */
export const SCAN_CACHE_MS = 60_000
/** How old the stored answer may be and still paint at once while a scan refreshes it. */
export const SCAN_STALE_MS = 24 * 60 * 60_000
/** How many of a scan's rows have their review read ahead of a click. */
export const WARM_REVIEWS = 8

/**
 * Reads the review one listed row opens, so a click on it finds the pull request, its comments,
 * its canvas and its diff already read. The server supplies this; the scan reads none of it.
 */
export type WarmReview = (number: number) => Promise<void>
/** How many warnings one answer carries; beyond that they would bury the canvases. */
const MAX_WARNINGS = 20

const OpenCanvasInfoSchema = z.object({
  number: z.number(),
  title: z.string(),
  headSha: z.string(),
  webUrl: z.string(),
  author: z.string(),
  assignees: z.array(z.string()),
  canvasName: z.string(),
  state: z.enum(['current', 'stale']),
  postedAt: z.string(),
}) satisfies z.ZodType<OpenCanvasInfo>

/** The file one process leaves for the next, so a restart does not read the host from cold. */
const StoredScanSchema = z.object({
  /** When the scan read the host, in epoch milliseconds. */
  at: z.number(),
  response: z.object({
    scanned: z.number(),
    truncated: z.boolean(),
    checkedAt: z.string(),
    canvases: z.array(OpenCanvasInfoSchema),
    warnings: z.array(z.string()),
  }),
}) satisfies z.ZodType<{ at: number; response: OpenCanvasesResponse }>

export interface OpenCanvasScanner {
  /**
   * The answer to paint now. A stored answer younger than `SCAN_STALE_MS` is returned at once and
   * a scan reads the host behind it; with none, the answer is the scan itself. `refresh` reads the
   * host again before answering. A failed scan rejects and keeps nothing, so the next call reads
   * the host again.
   */
  scan(opts?: { refresh?: boolean }): Promise<OpenCanvasesResponse>
  /** How the running scan, if any, is going, and when the answer `scan` returns was read. */
  progress(): OpenCanvasesProgress
}

/**
 * The scan for one context, with its answer kept as `StoredScanSchema` describes. The answer of
 * every process that read the host before it is on disk, so a page opened after a restart paints
 * at once. A write that fails leaves the memory answer in place and logs the reason.
 */
export function createOpenCanvasScanner(ctx: AppContext, warm?: WarmReview): OpenCanvasScanner {
  const file = path.join(repoDir(ctx.config.dataDir, ctx.config.repo), 'open-canvases.json')
  let stored: { at: number; response: OpenCanvasesResponse } | null = null
  let loaded: Promise<void> | null = null
  let run: { state: ScanState; result: Promise<OpenCanvasesResponse> } | null = null
  /** Counts scans, so an older one that finishes late cannot replace a newer answer. */
  let started = 0
  /** The rows already read, as `number:headSha`, so no later scan reads the same review twice. */
  const warmed = new Set<string>()

  const load = (): Promise<void> => {
    loaded ??= (async () => {
      stored = await readJsonOrDefault(file, StoredScanSchema, () => null)
    })()
    return loaded
  }

  const start = (): Promise<OpenCanvasesResponse> => {
    const mine = ++started
    const state: ScanState = { checked: 0, total: null }
    const settled = Promise.withResolvers<OpenCanvasesResponse>()
    run = { state, result: settled.promise }
    // The caller handles the rejection; this task keeps the scan's books, and stores the answer
    // before the caller sees it, so the answer a restart reads is the one this call returned.
    void (async () => {
      try {
        const response = await readOpenCanvases(ctx, state)
        if (run?.state === state) {
          run = null
        }
        if (mine === started) {
          stored = { at: ctx.now().getTime(), response }
          await writeJsonAtomic(file, stored).catch((err: unknown) => {
            ctx.log(
              `could not store the open-canvas scan: ${err instanceof Error ? err.message : String(err)}`
            )
          })
        }
        settled.resolve(response)
        if (warm !== undefined) {
          void warmListed(ctx, warm, response.canvases, warmed)
        }
      } catch (err) {
        if (run?.state === state) {
          run = null
        }
        settled.reject(err)
      }
    })()
    return settled.promise
  }

  return {
    async scan(opts = {}) {
      await load()
      if (opts.refresh === true) {
        return start()
      }
      if (stored !== null) {
        const age = ctx.now().getTime() - stored.at
        if (age < SCAN_CACHE_MS) {
          return stored.response
        }
        if (age < SCAN_STALE_MS) {
          const answer = stored.response
          // The page paints `answer`; the scan behind it is what the page then waits for.
          if (run === null) {
            void start().catch(() => undefined)
          }
          return answer
        }
      }
      return run?.result ?? start()
    },
    progress() {
      return {
        running: run !== null,
        checked: run?.state.checked ?? 0,
        total: run?.state.total ?? null,
        storedAt: stored?.response.checkedAt ?? null,
      }
    },
  }
}

/** How far a scan has come, which `progress` reads while `readOpenCanvases` advances it. */
interface ScanState {
  checked: number
  total: number | null
}

/** One pass over the open reviews. A review that cannot be read is a warning, not a failed scan. */
async function readOpenCanvases(ctx: AppContext, state: ScanState): Promise<OpenCanvasesResponse> {
  const { host, repo } = ctx.config
  const reviews = await host.listOpenPrs(ctx.gh, repo, SCAN_REVIEWS)
  state.total = reviews.length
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
        assignees: review.assignees,
        canvasName: best.name,
        state: best.parsed.shaPrefix === review.headSha.slice(0, 8) ? 'current' : 'stale',
        postedAt: best.postedAt,
      })
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      warnings.push(`could not read ${host.noun} #${String(review.number)}: ${reason}`)
    } finally {
      state.checked += 1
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

/**
 * Reads the reviews behind the first `WARM_REVIEWS` rows of a scan, one at a time, so a click on a
 * row is answered from work this process already did. Each row is read once per head. A read that
 * fails is logged and dropped: the row still opens, and its own load reports the reason.
 */
async function warmListed(
  ctx: AppContext,
  warm: WarmReview,
  rows: readonly OpenCanvasInfo[],
  warmed: Set<string>
): Promise<void> {
  for (const row of rows.slice(0, WARM_REVIEWS)) {
    const key = `${String(row.number)}:${row.headSha}`
    if (warmed.has(key)) {
      continue
    }
    warmed.add(key)
    try {
      await warm(row.number)
    } catch (err) {
      ctx.log(
        `could not read ${ctx.config.host.noun} #${String(row.number)} ahead of opening it: ${err instanceof Error ? err.message : String(err)}`
      )
    }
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
