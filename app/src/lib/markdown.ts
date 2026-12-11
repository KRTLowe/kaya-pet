import { Renderer, marked, type Tokens } from 'marked'
import DOMPurify from 'dompurify'

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const renderer = new Renderer()
renderer.html = function html({ text }: Tokens.HTML | Tokens.Tag): string {
  return escapeHtml(text)
}

const purifyConfig = {
  ALLOW_DATA_ATTR: false,
  ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i,
}

export function renderMarkdown(markdown: string): string {
  try {
    const html = marked.parse(markdown, { async: false, gfm: true, breaks: false, renderer })
    return DOMPurify.sanitize(String(html), purifyConfig)
  } catch {
    return `<p>${escapeHtml(markdown)}</p>`
  }
}

/** 点击 markdown 链接时交给系统浏览器打开，避免 WebView 内部导航。 */
export function installLinkHandler(open: (url: string) => void): void {
  document.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null
    const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null
    if (!anchor || event.defaultPrevented) return
    const href = anchor.getAttribute('href')
    if (!href) return
    event.preventDefault()
    open(href)
  })
}
