import { JSDOM } from 'jsdom'
import { readFileSync } from 'node:fs'
const src = readFileSync('src/browser/driver.ts', 'utf8')
const BT = String.fromCharCode(96)
const start = src.indexOf('const PAGE_VIEWPORT_EXPRESSION = ')
const rest = src.slice(start + 'const PAGE_VIEWPORT_EXPRESSION = '.length)
const end = rest.indexOf(BT + '\n')
const quoted = rest.slice(0, end + 1)
const body = quoted.slice(1, -1)
console.log('--- expression as it currently ships (first 8 lines) ---')
console.log(body.split('\n').slice(0, 8).join('\n'))
const dom = new JSDOM('<!doctype html><html><body><div id="a"></div></body></html>')
const win = dom.window
const fn = new Function('document', 'window', 'getComputedStyle', 'return (' + body + ')')(win.document, win, win.getComputedStyle.bind(win))
try {
  console.log('result: ' + JSON.stringify(fn()))
} catch (e) {
  console.log('THREW: ' + e.constructor.name + ': ' + e.message)
}