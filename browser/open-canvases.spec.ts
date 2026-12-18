// The home page lists the canvases reviewers published on the open pull requests, so a canvas is
// reachable without knowing its number. A row is a plain link: opening the review imports the
// canvas from the same note.
import { expect, test } from './fixtures.js'

test('lists the canvas a teammate published on an open pull request', async ({ listedCanvas, page }) => {
  await page.goto(listedCanvas.url)
  const panel = page.locator('[data-open-canvases]')
  await expect(panel).toContainText('#42 feat: add b')
  await expect(panel).toContainText(listedCanvas.name)
  await expect(panel).toContainText('@reviewer')
  await expect(panel).not.toContainText('posted by')
  await expect(panel.locator('a')).toHaveAttribute('href', /review\/42$/)
})

test('says there is no canvas to import when no open pull request carries one', async ({
  reviewUrl,
  page,
}) => {
  await page.goto(reviewUrl.replace(/review\/42$/, ''))
  await expect(page.locator('[data-open-canvases]')).toContainText(
    'No open review to check for a published canvas.'
  )
})
