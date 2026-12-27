/** Full-page navigation to another site (a provider's sign-in page, an app that connects). An object so tests can stub it. */
export const browser = {
  go(url: string): void {
    window.location.assign(url);
  },
  /** The page it leaves is not kept in the history: its request is answered. */
  replace(url: string): void {
    window.location.replace(url);
  },
};
