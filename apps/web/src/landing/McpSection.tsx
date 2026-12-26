import { lazy, Suspense, useEffect, useRef, useState, type ComponentType } from "react";
import { features } from "../features";
import page from "../pages/Landing.module.css";
import s from "./McpSection.module.css";

/** The exhibit is a chunk of its own. If it can't be loaded, the text above it stays and the page goes on. */
const McpExchange = lazy<ComponentType>(() =>
  import("./McpExchange").then(
    (m) => ({ default: m.McpExchange }),
    () => ({ default: () => null }),
  ),
);

/** True from the moment the element is within a screen or so of the visible part. */
function useNear() {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(() => typeof IntersectionObserver !== "function");
  useEffect(() => {
    if (near || !ref.current) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setNear(true), { rootMargin: "1000px 0px" });
    io.observe(ref.current);
    return () => io.disconnect();
  }, [near]);
  return { ref, near };
}

/** What an assistant can do with an account through MCP. Render it only while features.mcp is on. */
export function McpSection() {
  const { ref, near } = useNear();
  return (
    <section className={page.sec} id="mcp">
      <div className={page.wrap}>
        <div className={page.secHead}>
          <h2 className={page.display}>Ask your coding{"\u00a0"}assistant what is down</h2>
          <p className={page.lede}>
            {features.mcpWrite
              ? "Keepalive has an MCP server with five tools for reading monitors, incidents and deploys, and five for making changes. An assistant that supports MCP sign-in opens a page in your browser, where you choose what it can do and press Allow. Read only is selected at first."
              : "Keepalive has an MCP server with five read-only tools for monitors, incidents and deploys. An assistant that supports MCP sign-in opens a page in your browser, and you press Allow. You can remove its access in Settings at any time."}
          </p>
        </div>
        <div className={`${page.secBody} ${s.place} ${features.mcpWrite ? s.withWrite : ""}`} ref={ref}>
          {near && (
            <Suspense fallback={null}>
              <McpExchange />
            </Suspense>
          )}
        </div>
      </div>
    </section>
  );
}
