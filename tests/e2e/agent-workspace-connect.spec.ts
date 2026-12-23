import { test, expect } from './fixtures'

/**
 * E2E tests for the Agent Workspace Connect flow (Issue #912)
 *
 * Covers the public routes that don't require Google OAuth to exercise:
 * - /agent-connect renders and rejects an invalid/missing token
 * - /agent-connect/callback renders and reports an error on a missing state
 *
 * The full OAuth happy path (Google sign-in, code exchange, Secrets Manager
 * write) requires a live GCP OAuth client and a pilot agent Workspace
 * account — it is exercised manually in dev and out of scope here.
 */

test.describe('Agent Connect — public pages', () => {
  test('missing token shows an error, not a crash', async ({ page }) => {
    const resp = await page.goto('/agent-connect')
    // Page renders (2xx or a soft error UI). We do not require a specific
    // status code because Next.js may render the error inside a 200 body.
    expect(resp).not.toBeNull()
    await expect(page.locator('body')).toContainText(/invalid|expired|missing|error|link/i)
  })

  test('garbage token shows an error, not a crash', async ({ page }) => {
    const resp = await page.goto('/agent-connect?token=not-a-real-jwt')
    expect(resp).not.toBeNull()
    await expect(page.locator('body')).toContainText(/invalid|expired|error|link/i)
  })

  test('callback with no state shows an error, not a crash', async ({ page }) => {
    const resp = await page.goto('/agent-connect/callback')
    expect(resp).not.toBeNull()
    await expect(page.locator('body')).toContainText(/invalid|expired|missing|error/i)
  })
})

test.describe('Session cleanup (/cleanup)', () => {
  // The rest of the flow needs Google Chat and Google's consent screen, so it is
  // covered by tests/unit/agent-chat-cleanup.test.ts and by hand on dev.
  const contexts = {
    no: {},
    'a forged': { 'X-Agent-Invocation-Context': 'v1.forged.token' },
  }
  for (const [name, headers] of Object.entries(contexts)) {
    test(`nobody can delete sessions with ${name} signed context`, async ({ request }) => {
      const resp = await request.post('/api/agent/chat-cleanup', {
        headers,
        data: {
          action: 'delete',
          space: 'spaces/example',
          thread: 'spaces/example/threads/example',
          unchangedSince: '2026-12-23T12:00:00Z',
        },
      })
      expect(resp.status()).toBe(403)
    })
  }

  test('saying no on the Google screen shows an error, not a crash', async ({ page }) => {
    await page.goto('/agent-connect/callback?error=access_denied')
    await expect(page.locator('body')).toContainText('access_denied')
  })
})

test.describe('Agent Consent Link API — auth gate', () => {
  // Since the security remediation (53fd0968), this route authenticates via a
  // router-signed invocation-context header instead of a shared-secret bearer,
  // and answers 403 when the context is missing or unverifiable. Owner
  // selectors in the body are rejected too, but auth is checked first.
  test('POST /api/agent/consent-link without invocation context returns 403', async ({ request }) => {
    const resp = await request.post('/api/agent/consent-link', {
      data: { kind: 'user_account' },
    })
    expect(resp.status()).toBe(403)
  })

  test('POST /api/agent/consent-link with a stale bearer secret returns 403', async ({ request }) => {
    const resp = await request.post('/api/agent/consent-link', {
      headers: { Authorization: 'Bearer not-the-real-key' },
      data: { kind: 'user_account' },
    })
    expect(resp.status()).toBe(403)
  })
})
