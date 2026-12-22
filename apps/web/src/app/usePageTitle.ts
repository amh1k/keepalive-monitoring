import { useEffect } from "react";

/** The tab's title: "Shop is down | Keepalive". Without a title it is just "Keepalive". */
export function usePageTitle(title?: string | null) {
  useEffect(() => {
    document.title = title ? `${title} | Keepalive` : "Keepalive";
  }, [title]);
}
