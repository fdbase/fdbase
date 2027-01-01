/**
 * Validates Markdown link hrefs rendered in `ExtensionReadme`.
 * Allows only explicit `http://`, `https://`, and same-origin root-relative paths (`/foo`),
 * strictly rejecting protocol-relative URLs (`//evil.com`), backslash variants (`/\evil.com`),
 * dangerous schemes (`javascript:`, `data:`, `vbscript:`), and control characters.
 */
export function isSafeHref(rawHref: string): boolean {
  const href = rawHref.trim();
  if (!href || /[\u0000-\u001f\u007f]/.test(href)) {
    return false;
  }
  if (href.startsWith("https://") || href.startsWith("http://")) {
    try {
      const parsed = new URL(href);
      return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      return false;
    }
  }
  if (href.startsWith("/")) {
    return !href.startsWith("//") && !href.startsWith("/\\");
  }
  return false;
}
