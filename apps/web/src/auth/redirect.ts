/** Full-page navigation to another site (the provider's sign-in page). An object so tests can stub it. */
export const browser = {
  go(url: string): void {
    window.location.assign(url);
  },
};
