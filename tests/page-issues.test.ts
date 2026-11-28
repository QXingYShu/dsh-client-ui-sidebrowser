// The tests for what the page did wrong behind a tool answer.
//
// The behaviour under test is an annotation, so the two cases that matter most
// are the ones where it must NOT appear: a page that behaved, and a refusal that
// already explained itself. Everything else is about the log being a faithful,
// bounded record of what Chrome reported.

import { describe, expect, it } from 'vitest'

import { ISSUE_LIMITS, PageIssueLog, type PageIssues } from '../src/browser/page-issues.ts'
import type { CdpClient, CdpEvent } from '../src/browser/cdp-client.ts'

/** One recorded command, so a test can assert what the log asked Chrome for. */
interface Sent { method: string, params: Record<string, unknown>, sessionId?: string }

/**
 * A client that records commands and lets a test fire events.
 *
 * Only `send` and `on` are needed: the log listens, and asks for a response
 * body, and does nothing else with the connection.
 * @param options - canned bodies by request id, or a flag that makes every read fail.
 */
function fakeClient(options: { bodies?: Record<string, string>, failBodies?: boolean } = {}) {
  const sent: Sent[] = []
  const handlers = new Map<string, ((event: CdpEvent) => void)[]>()
  const client = {
    async send(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
      sent.push({ method, params, ...(sessionId === undefined ? {} : { sessionId }) })
      if (method !== 'Network.getResponseBody') return {}
      if (options.failBodies === true) throw new Error('no body for you')
      const requestId = String(params['requestId'])
      const body = options.bodies?.[requestId]
      return body === undefined ? {} : { body }
    },
    on(method: string, handler: (event: CdpEvent) => void) {
      const list = handlers.get(method) ?? []
      list.push(handler)
      handlers.set(method, list)
      return () => {
        handlers.set(method, (handlers.get(method) ?? []).filter(entry => entry !== handler))
      }
    },
  }
  /** Fire one event at every handler registered for it. */
  const emit = (method: string, params: Record<string, unknown>, sessionId = 'S1'): void => {
    for (const handler of handlers.get(method) ?? []) handler({ method, params, sessionId })
  }
  return { client: client as unknown as CdpClient, sent, emit }
}

/** Let the log's fire-and-forget body reads settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
  await new Promise(resolve => setTimeout(resolve, 0))
}

/** Fire a request that is about to receive a response. */
function request(emit: ReturnType<typeof fakeClient>['emit'], requestId: string, url: string, method = 'POST'): void {
  emit('Network.requestWillBeSent', { requestId, request: { method, url } })
}

/** Fire a response for a request already seen. */
function response(emit: ReturnType<typeof fakeClient>['emit'], requestId: string, status: number, url: string): void {
  emit('Network.responseReceived', { requestId, response: { status, url } })
}

describe('what gets recorded', () => {
  it('records a failed response with its method, url and status', async () => {
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    request(emit, 'R1', 'https://example.com/upload', 'POST')
    response(emit, 'R1', 500, 'https://example.com/upload')
    await settle()
    const issues = log.drain('S1')
    expect(issues?.requests).toHaveLength(1)
    expect(issues?.requests?.[0]).toMatchObject({
      method: 'POST',
      url: 'https://example.com/upload',
      status: 500,
    })
  })

  it('ignores a response that succeeded, because a 200 is not news', async () => {
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    request(emit, 'R1', 'https://example.com/ok')
    response(emit, 'R1', 200, 'https://example.com/ok')
    request(emit, 'R2', 'https://example.com/moved')
    response(emit, 'R2', 304, 'https://example.com/moved')
    await settle()
    expect(log.drain('S1')).toBeUndefined()
  })

  it('records a request that never got a response, which has no status at all', async () => {
    // The CORS case: the browser refuses to hand the response to the page, so
    // there is no status code to report and the 4xx rule cannot see it.
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    request(emit, 'R1', 'https://other.example/x', 'GET')
    emit('Network.loadingFailed', { requestId: 'R1', errorText: 'net::ERR_FAILED', blockedReason: 'cors' })
    await settle()
    const issue = log.drain('S1')?.requests?.[0]
    expect(issue).toMatchObject({ url: 'https://other.example/x', errorText: 'net::ERR_FAILED', blockedReason: 'cors' })
    expect(issue?.status).toBeUndefined()
  })

  it('does not report a request the page cancelled itself', async () => {
    // A superseded search is the page working correctly; calling it a failure
    // teaches the agent to chase its own tail.
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    request(emit, 'R1', 'https://example.com/search')
    emit('Network.loadingFailed', { requestId: 'R1', errorText: 'net::ERR_ABORTED', canceled: true })
    await settle()
    expect(log.drain('S1')).toBeUndefined()
  })

  it('attaches the response body, which is where the business error code lives', async () => {
    const { client, emit } = fakeClient({ bodies: { R1: '{"code":244001,"message":"请求过于频繁"}' } })
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    request(emit, 'R1', 'https://example.com/file', 'POST')
    response(emit, 'R1', 412, 'https://example.com/file')
    await settle()
    expect(log.drain('S1')?.requests?.[0]?.body).toContain('244001')
  })

  it('truncates a long body and says so, rather than spending the context on it', async () => {
    const huge = 'x'.repeat(ISSUE_LIMITS.bodyChars + 500)
    const { client, emit } = fakeClient({ bodies: { R1: huge } })
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    request(emit, 'R1', 'https://example.com/huge')
    response(emit, 'R1', 500, 'https://example.com/huge')
    await settle()
    const issue = log.drain('S1')?.requests?.[0]
    expect(issue?.body).toHaveLength(ISSUE_LIMITS.bodyChars)
    expect(issue?.bodyTruncated).toBe(true)
  })

  it('keeps the status when the body cannot be read at all', async () => {
    const { client, emit } = fakeClient({ failBodies: true })
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    request(emit, 'R1', 'https://example.com/x')
    response(emit, 'R1', 503, 'https://example.com/x')
    await settle()
    const issue = log.drain('S1')?.requests?.[0]
    expect(issue?.status).toBe(503)
    expect(issue?.body).toBeUndefined()
  })

  it('records console errors and warnings, and drops logs and info', async () => {
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: '[test] boom' }] })
    emit('Runtime.consoleAPICalled', { type: 'warning', args: [{ value: 'deprecated' }] })
    emit('Runtime.consoleAPICalled', { type: 'log', args: [{ value: 'chatter' }] })
    emit('Runtime.consoleAPICalled', { type: 'info', args: [{ value: 'chatter' }] })
    await settle()
    const consoleLines = log.drain('S1')?.console
    expect(consoleLines).toHaveLength(2)
    expect(consoleLines?.map(entry => entry.level)).toEqual(['error', 'warning'])
    expect(consoleLines?.[0]?.text).toBe('[test] boom')
  })

  it('reads an Error argument from its description and keeps only the first line', async () => {
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    emit('Runtime.consoleAPICalled', {
      type: 'error',
      args: [{ description: 'Error: boom\n    at handler (app.js:1:1)\n    at tick (app.js:2:2)' }],
    })
    await settle()
    expect(log.drain('S1')?.console?.[0]?.text).toBe('Error: boom')
  })

  it('records an uncaught exception as an error', async () => {
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught TypeError: x is not a function', url: 'https://example.com/app.js' } })
    await settle()
    expect(log.drain('S1')?.console?.[0]).toMatchObject({
      level: 'error',
      text: 'Uncaught TypeError: x is not a function',
      url: 'https://example.com/app.js',
    })
  })

  it('records a dialog AND accepts it, because an unanswered dialog wedges the page', async () => {
    const { client, emit, sent } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    emit('Page.javascriptDialogOpening', { type: 'confirm', message: 'Delete this?' })
    await settle()
    const dialog = log.drain('S1')?.dialogs?.[0]
    expect(dialog).toMatchObject({ type: 'confirm', message: 'Delete this?', autoAccepted: true })
    const handled = sent.find(entry => entry.method === 'Page.handleJavaScriptDialog')
    expect(handled?.params).toEqual({ accept: true })
    expect(handled?.sessionId).toBe('S1')
  })

  it('leaves the dialog for the caller when auto-dismiss is switched off', async () => {
    const { client, emit, sent } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1', { autoDismissDialogs: false })
    emit('Page.javascriptDialogOpening', { type: 'alert', message: 'hi' })
    await settle()
    expect(log.drain('S1')?.dialogs?.[0]).toMatchObject({ message: 'hi', autoAccepted: false })
    expect(sent.some(entry => entry.method === 'Page.handleJavaScriptDialog')).toBe(false)
  })
})

describe('what the log costs', () => {
  it('asks Chrome to report network activity for the session it is given', async () => {
    const { client, sent } = fakeClient()
    new PageIssueLog().enable(client, 'S7')
    expect(sent.find(entry => entry.method === 'Network.enable')?.sessionId).toBe('S7')
  })

  it('keeps a bounded number of failures, dropping the oldest', async () => {
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    for (let i = 0; i < ISSUE_LIMITS.requests + 4; i += 1) {
      request(emit, 'R' + i, 'https://example.com/' + i)
      response(emit, 'R' + i, 500, 'https://example.com/' + i)
    }
    await settle()
    const requests = log.drain('S1')?.requests ?? []
    expect(requests).toHaveLength(ISSUE_LIMITS.requests)
    // The survivors are the recent ones: the first four were evicted.
    expect(requests[0]?.url).toBe('https://example.com/4')
  })

  it('keeps a bounded number of console lines', async () => {
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    for (let i = 0; i < ISSUE_LIMITS.console + 3; i += 1) {
      emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'e' + i }] })
    }
    await settle()
    const consoleLines = log.drain('S1')?.console ?? []
    expect(consoleLines).toHaveLength(ISSUE_LIMITS.console)
    expect(consoleLines.at(-1)?.text).toBe('e' + (ISSUE_LIMITS.console + 2))
  })

  it('fetches at most a few response bodies per drain', async () => {
    const { client, emit, sent } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    for (let i = 0; i < ISSUE_LIMITS.bodies + 3; i += 1) {
      request(emit, 'R' + i, 'https://example.com/' + i)
      response(emit, 'R' + i, 500, 'https://example.com/' + i)
    }
    await settle()
    expect(sent.filter(entry => entry.method === 'Network.getResponseBody')).toHaveLength(ISSUE_LIMITS.bodies)
  })
})

describe('draining', () => {
  it('returns everything once and nothing the second time', async () => {
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'once' }] })
    await settle()
    expect(log.drain('S1')?.console).toHaveLength(1)
    expect(log.drain('S1')).toBeUndefined()
  })

  it('omits empty groups instead of sending empty arrays', async () => {
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'only console' }] })
    await settle()
    const issues = log.drain('S1')
    expect(issues).toBeDefined()
    // A group with nothing in it must not appear at all: an empty array still
    // costs its key in every answer.
    expect(issues !== undefined && 'requests' in issues).toBe(false)
    expect(issues !== undefined && 'dialogs' in issues).toBe(false)
  })

  it('keeps sessions apart, so one page failure is not another page answer', async () => {
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    log.enable(client, 'S2')
    emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'page one' }] }, 'S1')
    await settle()
    expect(log.drain('S2')).toBeUndefined()
    expect(log.drain('S1')?.console?.[0]?.text).toBe('page one')
  })

  it('forgets a closed page completely', async () => {
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'gone' }] })
    log.forget('S1')
    expect(log.drain('S1')).toBeUndefined()
  })

  it('does not lose a request that is still in flight when it drains', async () => {
    // The answer to one call can arrive while a slow upload is still running.
    // Clearing the in-flight table on drain would make the response that follows
    // lose the method and url it belongs to.
    const { client, emit } = fakeClient()
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    request(emit, 'R1', 'https://example.com/slow', 'PUT')
    expect(log.drain('S1')).toBeUndefined()
    response(emit, 'R1', 500, 'https://example.com/slow')
    await settle()
    expect(log.drain('S1')?.requests?.[0]).toMatchObject({ method: 'PUT', status: 500 })
  })
})

describe('the shape handed to a model', () => {
  it('waits for a body still on the wire, because the body is where the code is', async () => {
    // Measured on a real 412: a synchronous drain delivered the status without
    // the body one run in three, which is the less useful half of the evidence.
    const sent: string[] = []
    let releaseBody: (() => void) | undefined
    const slowClient = {
      async send(method: string, params: Record<string, unknown> = {}) {
        sent.push(method)
        if (method !== 'Network.getResponseBody') return {}
        await new Promise<void>((resolve) => { releaseBody = resolve })
        return { body: '{"code":244001}' }
      },
      on() { return () => undefined },
    } as unknown as CdpClient
    const log = new PageIssueLog()
    log.enable(slowClient, 'S1')
    // Fire the events by hand: this client records no handlers, so the log's own
    // listener cannot be reached through it.
    const handlers = (log as unknown as { sessions: Map<string, { requests: unknown[] }> }).sessions
    expect(handlers.size).toBe(1)
    // Reach the private handlers the same way the CDP stream would.
    const inner = log as unknown as {
      onRequest: (event: unknown) => void
      onResponse: (client: CdpClient, event: unknown) => void
    }
    inner.onRequest({ sessionId: 'S1', params: { requestId: 'R1', request: { method: 'POST', url: 'https://example.com/upload' } } })
    inner.onResponse(slowClient, { sessionId: 'S1', params: { requestId: 'R1', response: { status: 412, url: 'https://example.com/upload' } } })
    expect(sent).toContain('Network.getResponseBody')
    const pendingDrain = log.drainSettled('S1')
    releaseBody?.()
    const issues = await pendingDrain
    expect(issues?.requests?.[0]).toMatchObject({ status: 412, body: '{"code":244001}' })
  })

  it('does not hang on a body that never arrives', async () => {
    // A page that never answers must not turn a click into a hang.
    const neverClient = {
      async send(method: string) {
        if (method !== 'Network.getResponseBody') return {}
        return await new Promise(() => undefined)
      },
      on() { return () => undefined },
    } as unknown as CdpClient
    const log = new PageIssueLog()
    log.enable(neverClient, 'S1')
    const inner = log as unknown as {
      onRequest: (event: unknown) => void
      onResponse: (client: CdpClient, event: unknown) => void
    }
    inner.onRequest({ sessionId: 'S1', params: { requestId: 'R1', request: { method: 'POST', url: 'https://example.com/x' } } })
    inner.onResponse(neverClient, { sessionId: 'S1', params: { requestId: 'R1', response: { status: 500, url: 'https://example.com/x' } } })
    const started = Date.now()
    const issues = await log.drainSettled('S1')
    expect(Date.now() - started).toBeLessThan(ISSUE_LIMITS.bodyWaitMs + 400)
    expect(issues?.requests?.[0]).toMatchObject({ status: 500 })
    expect(issues?.requests?.[0]?.body).toBeUndefined()
  })

  it('is JSON-serialisable with no undefined holes', async () => {
    const { client, emit } = fakeClient({ bodies: { R1: 'nope' } })
    const log = new PageIssueLog()
    log.enable(client, 'S1')
    request(emit, 'R1', 'https://example.com/x')
    response(emit, 'R1', 500, 'https://example.com/x')
    emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'bad' }] })
    emit('Page.javascriptDialogOpening', { type: 'alert', message: 'hey' })
    await settle()
    const issues: PageIssues | undefined = log.drain('S1')
    const round = JSON.parse(JSON.stringify(issues)) as PageIssues
    expect(round).toEqual(issues)
  })
})
