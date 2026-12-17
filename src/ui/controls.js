const notice = document.querySelector('#notice')

const paths = {
  settings:
    'M9 4l1-2h4l1 2 2 1 3 .3 2 3.5-1.5 2v2.4l1.5 2-2 3.5-3 .3-2 1-1 2h-4l-1-2-2-1-3-.3-2-3.5 1.5-2v-2.4L2 8.8l2-3.5L7 5z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
  brand: 'M1 4H14.5C17.7 4 19.8 5.3 20.4 8.2L23.5 10.6L19.4 11.6C17.3 17.1 12.7 20.2 5 20.2L9 16H12.4L14 14.2H8.2Q5.8 14.2 4 10.2H11L12.6 8.4H6Q3.2 8.4 1 4Z M18 8A1.25 1.25 0 1 0 15.5 8A1.25 1.25 0 1 0 18 8Z',
  agent:
    'M12 3v4M5 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM8 12v2m8-2v2M10 17h4',
  add: 'M12 4v16M4 12h16',
  refresh: 'M20 10a8 8 0 1 0-2 8M20 4v6h-6',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M9 9a3 3 0 1 1 4 3c-1 .5-1 1-1 2m0 3v.1',
  back: 'M20 12H4m7-7-7 7 7 7',
  close: 'M6 6l12 12M6 18 18 6',
  shell: 'M3 4h18v16H3zM7 9l3 3-3 3m6 0h4',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 6 6',
  host: 'M3 3h18v7H3zM3 14h18v7H3zM6 6.5h1m-1 11h1',
  docker: 'M3 7l9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5m-9 5v10M7.5 4.5l9 5',
  pod: 'M12 2l8 5v10l-8 5-8-5V7zM12 8v4l4 2m-4-2-4 2',
  more: 'M5 12h.5m6.25 0h.5m6.25 0h.5',
}
export function el(tag, cls = '', text = '') {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  if (text !== '') n.textContent = text
  return n
}
export function group(cls, ...children) {
  const n = el('div', cls)
  n.append(...children.filter(Boolean))
  return n
}
export function icon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svg.namespaceURI, 'path')
  path.setAttribute('d', paths[id])
  if (id === 'brand') {
    path.setAttribute('fill', 'currentColor')
    path.setAttribute('stroke', 'none')
  }
  if (id === 'more') path.setAttribute('stroke-width', '3')
  svg.append(path)
  return svg
}
export function button(text, fn, cls = '') {
  const b = el('button', cls, text)
  b.type = 'button'
  b.onclick = async () => {
    b.disabled = true
    try {
      await fn(b)
    } catch (e) {
      notify(e.message, true)
    } finally {
      b.disabled = false
    }
  }
  return b
}
export function tool(id, label, fn) {
  const b = button('', fn, 'icon ' + id)
  b.append(icon(id))
  b.title = label
  b.setAttribute('aria-label', label)
  return b
}
export function notify(message, error = false) {
  notice.hidden = !message
  notice.className = error ? 'error' : ''
  notice.replaceChildren(
    el('span', '', message),
    tool('close', '关闭提示', () => notify('')),
  )
}
