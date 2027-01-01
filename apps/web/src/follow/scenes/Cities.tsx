import { useState } from "react";
import { joinCities } from "../../components/regions";
import { VERDICT } from "../../components/VerdictBadge";
import ex from "../../landing/exhibit.module.css";
import { cx } from "../../landing/motion";
import { decide } from "../rule";
import { Frame } from "./Frame";
import k from "./keepalive.module.css";
import { useSequence, type SceneProps } from "./scene";

type Case = "fine" | "path" | "site";

/** Step 3: what one city alone would conclude, and what all of them do. */
export function Cities({ subject, city, moving, onDone }: SceneProps) {
  const [tab, setTab] = useState<Case>("path");
  const codes = subject.round.expectedRegions;
  const last = codes.at(-1)!;
  const seq = useSequence(3, { moving, ms: 1500, onDone });
  const ok = (c: string) => (tab === "fine" ? true : tab === "site" ? false : c !== last);
  const { verdict, failures } = decide(codes.length, subject.round.quorum, codes.map((c) => ({ ok: ok(c), eligible: true })));
  const back = seq.at >= 2;
  return (
    <Frame
      tabs={[["fine", "All is well"], ["path", "One path is broken"], ["site", "The site is down"]]}
      tab={tab}
      onTab={(t) => { setTab(t); if (moving) seq.replay(); }}
      claim="An example, to show why several cities are asked"
    >
      <div className={k.fan} data-at={seq.at} data-moving={moving || undefined}>
        {codes.map((c) => {
          const good = ok(c);
          const cut = tab === "path" && !good;
          return (
            <div key={c} className={k.fanRow}>
              <span>{city(c)}</span>
              <div className={cx(k.path, cut && k.cutPath)} aria-hidden="true">
                <i className={k.go} />
                {good && <i className={k.back} />}
              </div>
              <i className={cx(ex.cell, k.big, !back ? ex.none : good ? ex.ok : ex.fail)} aria-hidden="true" />
              <span className={k.said}>{back ? (good ? "passed" : "failed") : ""}</span>
            </div>
          );
        })}
        <div className={k.site} data-down={tab === "site" || undefined}>
          <b>Your site</b>
          <small>{tab === "site" ? "stopped" : "running"}</small>
        </div>
      </div>
      <dl className={k.compare} data-shown={seq.at >= 3}>
        <div>
          <dt>{city(last)} alone</dt>
          <dd>{ok(last) ? "Up" : "Down"}</dd>
          <p>{tab === "path" ? "A false alarm: the site is running." : tab === "site" ? "Right, but with no way to be sure." : "Right."}</p>
        </div>
        <div>
          <dt>{codes.length === 2 ? "Both cities" : `All ${codes.length} cities`}</dt>
          <dd>{VERDICT[verdict]}</dd>
          <p>
            {failures === 0 ? "No city failed." : `${failures} of ${codes.length} failed, and ${subject.round.quorum} are needed for Down.`}
            {tab === "path" && codes.length > 1 && ` ${joinCities(codes.slice(0, -1).map(city))} can still reach it.`}
          </p>
        </div>
      </dl>
    </Frame>
  );
}
