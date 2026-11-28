/**
 * The ownership matrix, as a test.
 *
 * The table in the module's header is the contract, so it is tested as a table:
 * every (owner shape, permission) pair gets an expected answer, and a change to
 * any one cell shows up as exactly one failing row. Reading the matrix off the
 * test is meant to be possible without opening the implementation.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'
import {
  actorOf,
  closeableBy,
  refusalFor,
  visibleTo,
  type TabPermission,
} from '../src/host/tab-policy.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

/** The conversation under test. */
const ME = 'session-a'

/** The other conversation. */
const THEM = 'session-b'

/** One row of the matrix. */
interface Row {
  /** What the tab's owner field is, in words, for the test name. */
  readonly label: string
  /** The tab record. */
  readonly tab: { owner?: string, shared?: boolean }
  /** Expected answer per permission. */
  readonly allowed: Record<TabPermission, boolean>
}

const ROWS: Row[] = [
  {
    label: 'my own tab',
    tab: { owner: ME },
    allowed: { read: true, act: true, navigate: true, close: true, rename: true, share: true },
  },
  {
    label: 'a tab the user opened',
    tab: {},
    allowed: { read: true, act: true, navigate: false, close: false, rename: true, share: false },
  },
  {
    label: "another conversation's private tab",
    tab: { owner: THEM, shared: false },
    allowed: { read: false, act: false, navigate: false, close: false, rename: false, share: false },
  },
  {
    label: "another conversation's shared tab",
    tab: { owner: THEM, shared: true },
    allowed: { read: true, act: true, navigate: false, close: false, rename: false, share: false },
  },
]

const PERMISSIONS: TabPermission[] = ['read', 'act', 'navigate', 'close', 'rename', 'share']

describe('who may do what', () => {
  for (const row of ROWS) {
    for (const permission of PERMISSIONS) {
      const expected = row.allowed[permission]
      it(`${expected ? 'allows' : 'refuses'} ${permission} on ${row.label}`, () => {
        const refusal = refusalFor(ME, row.tab, permission)
        expect(refusal === undefined).toBe(expected)
        if (!expected) expect(refusal?.code).toBe('tab-not-yours')
      })
    }
  }

  it('never puts the page in a refusal', () => {
    // The refusal is answered to a conversation that must not learn what is on
    // the tab, so it cannot quote the title back even as an example.
    const refusal = refusalFor(ME, { owner: THEM, shared: false }, 'read')
    expect(refusal?.message).not.toContain('Example Domain')
    expect(refusal?.message).toContain('share')
  })

  it('tells the caller why a user tab cannot be closed', () => {
    const refusal = refusalFor(ME, {}, 'close')
    expect(refusal?.code).toBe('tab-not-yours')
    expect(refusal?.message).toContain('user')
  })
})

describe('who sees what in a listing', () => {
  it('hides another conversation\'s private tab but not a shared one', () => {
    expect(visibleTo(ME, { owner: ME })).toBe(true)
    expect(visibleTo(ME, {})).toBe(true)
    expect(visibleTo(ME, { owner: THEM, shared: false })).toBe(false)
    expect(visibleTo(ME, { owner: THEM, shared: true })).toBe(true)
  })

  it('lets only the owner close a tab without asking', () => {
    expect(closeableBy(ME, { owner: ME })).toBe(true)
    expect(closeableBy(ME, {})).toBe(false)
    expect(closeableBy(ME, { owner: THEM, shared: true })).toBe(false)
  })
})

describe('an unattributed caller', () => {
  it('keeps the user\'s tabs and shared tabs', () => {
    expect(refusalFor(undefined, {}, 'read')).toBeUndefined()
    expect(refusalFor(undefined, {}, 'act')).toBeUndefined()
    expect(refusalFor(undefined, { owner: THEM, shared: true }, 'read')).toBeUndefined()
  })

  it('matches no owner, so an owned tab is a stranger\'s', () => {
    // Reading an owner of "undefined" as a wildcard would hand every tab in the
    // window to a caller the Host cannot even name.
    expect(refusalFor(undefined, { owner: ME }, 'read')?.code).toBe('tab-not-yours')
    expect(refusalFor(undefined, { owner: ME }, 'close')?.code).toBe('tab-not-yours')
    expect(visibleTo(undefined, { owner: ME })).toBe(false)
  })
})

describe('reading the actor off a tool execution', () => {
  const exec = (agent: unknown): ToolRunContext => ({ agent }) as unknown as ToolRunContext

  it('prefers sessionId, then id, then agentId', () => {
    expect(actorOf(exec({ sessionId: 's1', id: 'i1' }))).toBe('s1')
    expect(actorOf(exec({ id: 'i1' }))).toBe('i1')
    expect(actorOf(exec({ agentId: 'a1' }))).toBe('a1')
  })

  it('skips empty strings rather than returning one', () => {
    expect(actorOf(exec({ sessionId: '', id: 'i1' }))).toBe('i1')
  })

  it('answers undefined when there is no agent, or reading one throws', () => {
    expect(actorOf(exec(undefined))).toBeUndefined()
    const throwing = { get sessionId(): string { throw new Error('nope') } }
    expect(actorOf(exec(throwing))).toBeUndefined()
  })
})
