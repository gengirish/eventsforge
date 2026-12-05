#!/usr/bin/env bash
# Homepage QA: Lighthouse mobile (default throttling) against :3200. Prints perf/a11y, LCP, CLS, weight.
# Usage: scripts/homepage/lighthouse.sh <outJson>
OUT="${1:-/tmp/lh.json}"
CHROME_PATH="${CHROME_PATH:-/opt/pw-browsers/chromium-1243/chrome-linux64/chrome}" \
  npx -y lighthouse@12 http://localhost:3200/ --quiet --output=json --output-path="$OUT" \
  --chrome-flags="--headless=new --no-sandbox" --only-categories=performance,accessibility >/dev/null 2>&1
node -e '
const r=require(process.argv[1]);const a=r.audits;
console.log(JSON.stringify({perf:r.categories.performance.score,a11y:r.categories.accessibility.score,
LCP:a["largest-contentful-paint"].displayValue,CLS:a["cumulative-layout-shift"].displayValue,
FCP:a["first-contentful-paint"].displayValue,weightKiB:Math.round(a["total-byte-weight"].numericValue/1024),
a11yFails:Object.values(a).filter(x=>x.score===0&&r.categories.accessibility.auditRefs.some(f=>f.id===x.id)).map(x=>x.id)}))' "$OUT"
