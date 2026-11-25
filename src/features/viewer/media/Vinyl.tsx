import { useId } from "react";

/*
 * The record and tonearm, drawn in one 200×200 coordinate space laid over the
 * disc. Everything inside .vinyl__disc turns (grooves are rotation-invariant,
 * so the off-centre label print, run-out etching, pressing band and rim mark
 * are what make the turn visible); .vinyl__light and the arm stay still, so the
 * print visibly passes under a fixed reflection.
 */
export function Vinyl({ label }: { label: string }) {
  const id = "vinyl" + useId().replace(/[^a-zA-Z0-9_-]/g, "");
  return (
    <div className="vinyl" role="img" aria-label={label}>
      <div className="vinyl__disc">
        <svg className="vinyl__print" viewBox="0 0 200 200" aria-hidden="true">
          <defs>
            <path id={id + "-arc"} d="M 76 100 A 24 24 0 0 1 124 100" />
            <path id={id + "-runout"} d="M 60.5 100 A 39.5 39.5 0 0 0 139.5 100" />
          </defs>
          <path
            className="vinyl__band"
            d="M 56.77 84.27 L 11.67 67.85 A 94 94 0 0 1 47.44 22.07 L 74.28 61.86 A 46 46 0 0 0 56.77 84.27 Z"
          />
          <path
            className="vinyl__band vinyl__band--faint"
            d="M 135.24 129.57 L 172.01 160.42 A 94 94 0 0 1 157.87 174.07 L 128.32 136.25 A 46 46 0 0 0 135.24 129.57 Z"
          />
          <rect className="vinyl__rim-mark" x="98.8" y="2.4" width="2.4" height="9" rx="1.2" />
          <text className="vinyl__etch">
            <textPath href={"#" + id + "-runout"} startOffset="50%" textAnchor="middle">
              LUME · A1 · 33⅓
            </textPath>
          </text>
          <circle className="vinyl__label" cx="100" cy="100" r="33" />
          <path className="vinyl__label-half" d="M 67 100 A 33 33 0 0 1 133 100 Z" />
          <circle className="vinyl__label-ring" cx="100" cy="100" r="30.5" />
          <text className="vinyl__label-text">
            <textPath href={"#" + id + "-arc"} startOffset="50%" textAnchor="middle">
              LUME
            </textPath>
          </text>
          <text className="vinyl__label-rpm" x="100" y="121.5" textAnchor="middle">
            33⅓
          </text>
          <circle className="vinyl__label-mark" cx="119.5" cy="107" r="2.3" />
          <circle className="vinyl__spindle" cx="100" cy="100" r="2.6" />
        </svg>
      </div>
      <span className="vinyl__light" aria-hidden="true" />
      <svg className="vinyl__arm" viewBox="0 0 200 200" aria-hidden="true">
        <defs>
          <linearGradient id={id + "-metal"} x1="0" y1="0" x2="1" y2="0">
            <stop offset="0" stopColor="#8d9098" />
            <stop offset="0.45" stopColor="#e4e5e9" />
            <stop offset="1" stopColor="#9a9da5" />
          </linearGradient>
          <filter id={id + "-shadow"} x="-20%" y="-20%" width="140%" height="140%">
            <feGaussianBlur stdDeviation="1.6" />
          </filter>
        </defs>
        <circle className="vinyl__arm-plinth" cx="186" cy="24" r="12.5" />
        <g className="vinyl__arm-swing">
          <g transform="translate(186 24)">
            <path
              className="vinyl__arm-shadow"
              d="M 0 -8 L 0 126 L -9.5 146 L -12.9 153"
              filter={"url(#" + id + "-shadow)"}
              transform="translate(3 4)"
            />
            <rect className="vinyl__arm-weight" x="-5.5" y="-21" width="11" height="12" rx="2.6" />
            <path className="vinyl__arm-tube" d="M 0 -8 L 0 126 L -9.5 146" stroke={"url(#" + id + "-metal)"} />
            <g transform="translate(-9.5 146) rotate(25.4)">
              <rect className="vinyl__arm-head" x="-4.2" y="-2" width="8.4" height="11" rx="1.6" />
              <rect className="vinyl__arm-cart" x="-2.6" y="3.4" width="5.2" height="5" rx="0.8" />
              <path className="vinyl__arm-lift" d="M 4.2 0.5 L 8.4 2.5" />
            </g>
          </g>
        </g>
        <circle className="vinyl__arm-bearing" cx="186" cy="24" r="6.8" fill={"url(#" + id + "-metal)"} />
        <circle className="vinyl__arm-cap" cx="186" cy="24" r="2.2" />
      </svg>
    </div>
  );
}
