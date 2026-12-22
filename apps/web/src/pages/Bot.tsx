import { usePageTitle } from "../app/usePageTitle";
import ex from "../landing/exhibit.module.css";
import styles from "./Prose.module.css";

const REGIONS = [
  { code: "fra", where: "Frankfurt, AWS eu-central-1" },
  { code: "iad", where: "Northern Virginia, AWS us-east-1" },
  { code: "sin", where: "Singapore, AWS ap-southeast-1" },
];

/** What KeepaliveBot is, where it runs from, and how to opt out (spec 4.1, D30, D34). */
export function Bot() {
  usePageTitle("KeepaliveBot");
  return (
    <article className={styles.prose}>
      <h1>KeepaliveBot</h1>
      <p>
        KeepaliveBot is the HTTP client of Keepalive, an uptime monitor. It requests the URLs that Keepalive users have
        asked it to watch, and only those. It does not crawl, follow links or index anything.
      </p>

      <h2>How to recognise it</h2>
      <p>Every request carries these headers:</p>
      <div className={ex.ex}>
        <pre className={styles.code}>
          User-Agent: KeepaliveBot/2 (+{window.location.origin}/bot){"\n"}X-Keepalive-Region: fra
        </pre>
      </div>
      <p>The region is the code of the city that sent the request, from the list below.</p>
      <p>
        Response bodies are never stored. Only the status, the timings and, for keyword checks, whether the text was
        found are kept.
      </p>

      <h2>Where it runs from</h2>
      <ul>
        {REGIONS.map((r) => (
          <li key={r.code}>
            <code>{r.code}</code>: {r.where}
          </li>
        ))}
      </ul>

      <h2>How often</h2>
      <p>
        A monitor is checked every 30 seconds at most. Identical checks are sent once per region, and each region sends
        at most about one request per second to any one host.
      </p>

      <h2>How to ask for exclusion</h2>
      <p>
        If you run a site and do not want Keepalive to check it, open an issue on{" "}
        <a href="https://github.com/amh1k/keepalive-monitoring/issues">the Keepalive GitHub repository</a> with the host
        name. The host is added to the target denylist: new monitors for it are refused, and existing monitors for it are
        paused.
      </p>
    </article>
  );
}

export default Bot;
