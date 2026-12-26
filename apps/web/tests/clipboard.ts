/**
 * Gives the page a clipboard, or takes it away as on a page without HTTPS; tests/setup.ts removes it after each test.
 * It goes on jsdom's own navigator: the getters of a copy of it throw, and requests on their way then fail.
 */
export function setClipboard(clipboard: { writeText(text: string): Promise<void> } | undefined): void {
  Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
}
