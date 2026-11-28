/**
 * The content-width measurement, as a test.
 *
 * This expression is the only thing that tells the panel how wide a page needs to
 * be, and it had a defect worth a whole investigation: cn.bing.com's search form
 * is 975px wide once focused, but documentElement.scrollWidth reported 768 — so
 * the page looked like it fit a 496px panel, the panel never widened it, and the
 * right half of the search box (magnifier, microphone, the tail of every
 * suggestion) was simply not there.
 *
 * The cause is position: fixed. A fixed ancestor does not contribute overflow to
 * the document's scroll area, so scrollWidth cannot see it no matter how far
 * outside the viewport its descendants reach. The expression therefore also walks
 * painted boxes and takes the furthest right edge, which is measured against the
 * real page rather than assumed to follow from scrollWidth.
 *
 * jsdom performs no layout, so every geometry here is installed deliberately:
 * getBoundingClientRect and scrollWidth are stubbed per element. That is not a
 * weaker test than a real browser for this purpose — the logic under test is
 * "which of these numbers wins", and the numbers are the input.
 *
 * @module
 */

// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import { PAGE_VIEWPORT_EXPRESSION, VIEWPORT_INK_NODE_BUDGET } from '../src/browser/driver.ts'

/** The expression as a callable page function, the way CDP would run it. */
const measure = new Function('return (' + PAGE_VIEWPORT_EXPRESSION + ')')() as () => { clientWidth: number, contentWidth: number }

/**
 * Give an element a box, since jsdom reports every rectangle as zero.
 * @param element - the element to fabricate a box on.
 * @param rect - the left and right edges it should report.
 * @param width - the element's own width; defaults to the span of the box.
 */
function place(element: Element, rect: { left: number, right: number }, width = rect.right - rect.left): void {
  Object.defineProperty(element, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ left: rect.left, right: rect.right, top: 0, bottom: 0, width, height: 10, x: rect.left, y: 0, toJSON: () => ({}) }),
  })
}

/**
 * Set the document's own reported widths.
 * @param clientWidth - documentElement.clientWidth.
 * @param scrollWidth - documentElement.scrollWidth.
 */
function documentWidths(clientWidth: number, scrollWidth: number): void {
  Object.defineProperty(document.documentElement, 'clientWidth', { configurable: true, value: clientWidth })
  Object.defineProperty(document.documentElement, 'scrollWidth', { configurable: true, value: scrollWidth })
}

describe('the content width a page reports', () => {
  it('keeps a page that already declares its overflow at the declared width', () => {
    // The ordinary case must not change: a page whose own scroll area is wider
    // than any element's box is described by that scroll area, and the walk must
    // not talk it back down.
    documentWidths(496, 960)
    document.body.innerHTML = '<div id="narrow"></div>'
    const narrow = document.getElementById('narrow') as HTMLElement
    place(narrow, { left: 0, right: 400 })
    expect(measure()).toEqual({ clientWidth: 496, contentWidth: 960 })
  })

  it('sees past a position:fixed ancestor that scrollWidth cannot account for', () => {
    // The cn.bing.com defect, exactly: the document claims 768 while a form under
    // a position: fixed ancestor reaches 998. Reporting 768 is what left the
    // search box's right half off screen.
    documentWidths(497, 768)
    document.body.innerHTML = '<div id="fixed" style="position: fixed"></div>'
    const host = document.getElementById('fixed') as HTMLElement
    const form = document.createElement('form')
    form.id = 'form'
    host.appendChild(form)
    place(form, { left: 23, right: 998 }, 975)
    const measured = measure()
    expect(measured.contentWidth).toBe(998)
    // Named separately so a failure says which number moved: the walk is what
    // supplies this one, and scrollWidth is what used to hide it.
    expect(measured.clientWidth).toBe(497)
  })

  it('never reports less than the page already has', () => {
    // A page with no sprawling content still occupies its own layout width, and a
    // content width below it would ask the panel to lay the page out narrower
    // than the space it already fills.
    documentWidths(700, 0)
    document.body.innerHTML = ''
    expect(measure()).toEqual({ clientWidth: 700, contentWidth: 700 })
  })

  it('ignores boxes with no painted surface', () => {
    // A hidden element keeps a box in the layout tree that reaches far to the
    // right. It paints nothing, so it must not be able to widen the page.
    documentWidths(496, 496)
    document.body.innerHTML = '<div id="ghost"></div>'
    const ghost = document.getElementById('ghost') as HTMLElement
    place(ghost, { left: 0, right: 5000 }, 0)
    expect(measure().contentWidth).toBe(496)
  })

  it('does not throw when there is no body', () => {
    // The expression runs on whatever page happens to be open, including a
    // document mid-teardown. A throw here would be reported as "no measurement"
    // and silently return the panel to never widening anything.
    documentWidths(496, 800)
    const body = document.body
    body.remove()
    try {
      expect(() => measure()).not.toThrow()
      expect(measure()).toEqual({ clientWidth: 496, contentWidth: 800 })
    } finally {
      // Put it back: the removal is the test, not a change to the document that
      // later cases should inherit.
      document.documentElement.appendChild(body)
    }
  })

  it('bounds its walk so a huge page cannot make the measurement expensive', () => {
    // Every frame measurement runs this, so the walk is capped: a page with tens
    // of thousands of nodes must cost the budget and no more, regardless of what
    // it contains. The widest element is placed past the cap to prove the cap
    // really stops the walk rather than merely counting what it saw.
    documentWidths(496, 496)
    const total = VIEWPORT_INK_NODE_BUDGET + 500
    const parts: string[] = []
    for (let i = 0; i < total; i += 1) parts.push('<i></i>')
    document.body.innerHTML = parts.join('')
    const all = Array.from(document.body.querySelectorAll('*'))
    for (const element of all) place(element, { left: 0, right: 100 })
    const last = all[total - 1] as Element
    place(last, { left: 0, right: 4000 })
    expect(measure().contentWidth).toBe(496)
    // And the element just inside the budget does count, so the cap is a boundary
    // rather than an accidentally skipped range.
    place(all[VIEWPORT_INK_NODE_BUDGET - 1] as Element, { left: 0, right: 900 })
    expect(measure().contentWidth).toBe(900)
  })
})

describe('ink an ancestor has already clipped away', () => {
  it('does not widen the page for a slide a hidden overflow cuts off', () => {
    // The reason this walk cannot just take the furthest right box: a carousel is
    // 5000px of slides inside a 400px window, and 4600 of those pixels are not on
    // screen. Counting them would widen the panel to its ceiling on most sites.
    documentWidths(496, 496)
    document.body.innerHTML = '<div id="carousel"></div>'
    const carousel = document.getElementById('carousel') as HTMLElement
    carousel.style.overflowX = 'hidden'
    place(carousel, { left: 0, right: 400 })
    const slide = document.createElement('div')
    slide.id = 'slide'
    carousel.appendChild(slide)
    place(slide, { left: 0, right: 5000 }, 5000)
    expect(measure().contentWidth).toBe(496)
  })

  it('treats a scrollable container as clipping, not as ink', () => {
    // auto and scroll keep their overflow inside their own scrollbar, so a wide
    // child of one is reachable by scrolling there rather than by widening the
    // panel. Omitting these two is the mistake that let a 5000px child through.
    for (const overflowX of ['auto', 'scroll']) {
      documentWidths(496, 496)
      document.body.innerHTML = '<div id="scroller"></div>'
      const scroller = document.getElementById('scroller') as HTMLElement
      scroller.style.overflowX = overflowX
      place(scroller, { left: 0, right: 400 })
      const wide = document.createElement('div')
      wide.id = 'wide'
      scroller.appendChild(wide)
      place(wide, { left: 0, right: 5000 }, 5000)
      expect(measure().contentWidth, overflowX).toBe(496)
    }
  })

  it('still measures a fixed box underneath the ancestor that clips it', () => {
    // The two rules meet here, and this is the combination the walk exists for: a
    // position: fixed box takes its containing block from the viewport, so the
    // overflow: hidden ancestor does not clip it and its ink is really on screen.
    documentWidths(497, 768)
    document.body.innerHTML = '<div id="host" style="overflow-x: hidden"></div>'
    const host = document.getElementById('host') as HTMLElement
    place(host, { left: 0, right: 497 })
    const pinned = document.createElement('div')
    pinned.id = 'pinned'
    pinned.style.position = 'fixed'
    host.appendChild(pinned)
    place(pinned, { left: 0, right: 998 }, 998)
    expect(measure().contentWidth).toBe(998)
  })
})
