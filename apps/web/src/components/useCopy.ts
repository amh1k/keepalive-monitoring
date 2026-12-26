import { useState } from "react";

/** Copies a text and says so. `copy` answers false when the browser refused: then the text in `el` is selected. */
export function useCopy() {
  const [said, setSaid] = useState("");
  const copy = async (what: string, text: string, el: HTMLElement | null): Promise<boolean> => {
    try {
      await navigator.clipboard.writeText(text);
      setSaid(`Copied the ${what}.`);
      return true;
    } catch {
      // No clipboard on a page without HTTPS, or the browser refused.
      if (el) getSelection()?.selectAllChildren(el);
      setSaid(`Copying isn't available here. The ${what} is selected: copy it by hand.`);
      return false;
    }
  };
  return { said, copy };
}
