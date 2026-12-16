import { useRef } from "react";
import ex from "./exhibit.module.css";
import { cx, makeClock, useExhibitMotion, type ExhibitMotion } from "./motion";
import s from "./KeywordScan.module.css";

const BAR = 28;

/** A keyword check reading the page: it passes on the product page, and fails on the "back soon" page that still answers 200. */
export function KeywordScan() {
  const ref = useRef<HTMLDivElement>(null);
  useExhibitMotion(ref, createKeywordMotion);
  return (
    <div className={ex.ex} ref={ref}>
      <div className={ex.head}>
        <span className={ex.title}>Keyword check</span>
        <span className={ex.meta}>Looks for “Add to cart”</span>
      </div>
      <div className={ex.body}>
        <div className={s.page} aria-hidden="true" data-page>
          <div className={s.bar}>
            <i />
            <i />
            <i />
            <span>shop.example.com/product/42</span>
          </div>
          <div className={s.view} data-view="product">
            <div className={s.sk} style={{ width: "46%" }} />
            <div className={s.prod}>
              <div className={s.img} />
              <div>
                <div className={s.sk} style={{ width: "80%" }} />
                <div className={s.sk} style={{ width: "62%" }} />
                <div className={s.sk} style={{ width: "38%" }} />
                <span className={s.btn} data-btn>
                  Add to cart
                </span>
              </div>
            </div>
          </div>
          <div className={cx(s.view, s.hide)} data-view="maint">
            <p className={s.maint}>We'll be back soon</p>
            <div className={s.sk} style={{ width: "72%" }} />
            <div className={s.sk} style={{ width: "54%" }} />
          </div>
          <div className={s.scan} data-scan />
        </div>
        <p className={s.res} data-res>
          <i className={ex.cell} />
          <span />
        </p>
      </div>
    </div>
  );
}

function createKeywordMotion(root: HTMLElement): ExhibitMotion {
  const q = (sel: string) => root.querySelector<HTMLElement>(sel)!;
  const page = q("[data-page]");
  const a = q('[data-view="product"]');
  const b = q('[data-view="maint"]');
  const scan = q("[data-scan]");
  const btn = q("[data-btn]");
  const res = q("[data-res]");
  const [mark, text] = Array.from(res.children) as HTMLElement[];
  const clock = makeClock();

  function result(ok: boolean) {
    res.className = cx(s.res, s.show, !ok && s.bad);
    mark.className = cx(ex.cell, ok ? ex.ok : ex.fail);
    text.textContent = ok
      ? "200 OK, and “Add to cart” is on the page. The check passes."
      : "200 OK, but “Add to cart” is missing. The check fails.";
  }

  function show(product: boolean) {
    a.classList.toggle(s.hide, !product);
    b.classList.toggle(s.hide, product);
    btn.classList.remove(s.found);
    res.className = s.res;
  }

  // The scan line sweeps down the page; `onPass` fires as it crosses the button.
  function sweep(onPass: (() => void) | null, done: () => void) {
    const H = page.clientHeight;
    const target = BAR + btn.offsetTop + btn.offsetHeight / 2;
    let passed = false;
    scan.classList.add(s.on);
    clock.tween(
      1700,
      (k) => {
        const y = BAR + k * (H - BAR - 2);
        scan.style.top = `${y}px`;
        if (!passed && y >= target && onPass) {
          passed = true;
          onPass();
        }
      },
      () => {
        scan.classList.remove(s.on);
        done();
      },
    );
  }

  function runProduct() {
    show(true);
    clock.after(500, () =>
      sweep(
        () => btn.classList.add(s.found),
        () => {
          result(true);
          clock.after(2600, runMaint);
        },
      ),
    );
  }

  function runMaint() {
    show(false);
    clock.after(700, () =>
      sweep(null, () => {
        result(false);
        clock.after(3000, runProduct);
      }),
    );
  }

  return {
    start() {
      clock.clear();
      runProduct();
    },
    stop() {
      clock.clear();
      scan.classList.remove(s.on);
    },
    still() {
      clock.clear();
      scan.classList.remove(s.on);
      show(false);
      result(false);
    },
  };
}
