// The Mac installer window: Falcon's dark editor rail + Classic formatting ribbon framing a graphite-to-silver
// mist canvas with dot-matrix FALCON., a cyan Bézier drag arc into the dashed Applications drop zone, the
// 5-frame peregrine flight strip, and the Σ status bar.
// Run: node logo/build-dmg.mjs  →  build/background.png and build/background@2x.png (electron-builder pairs
// them into one retina TIFF via tiffutil). The icon spots must match "dmg.contents" in package.json.
import { chromium } from 'playwright';

// Brand vector paths: HEAD from logo/build-brand.mjs; BODY and WING from src/ui/falcon.ts.
const HEAD = 'M12 57V36A24 24 0 0 1 36 12H42C50.5 12 56 18 56 26C56 30.5 54 33.5 50.5 35.5C51 31.5 49 29 45.5 29H41C37 29 34.5 32 34.5 36V57ZM39 17.5A3.5 3.5 0 1 0 39 24.5A3.5 3.5 0 1 0 39 17.5Z';
const BODY = 'M14 35C-8 31,-36 37,-56 46L-94 46L-100 57L-95 68L-56 64C-30 76,4 79,24 73C37 68,39 61,34.5 54Z';
const WING = 'M8 2C18 -22,12 -56,-12 -88C-26 -106,-48 -122,-80 -134C-62 -112,-48 -90,-40 -64C-34 -42,-28 -18,-14 6Z';

// DMG content-area geometry (excludes Finder's native titlebar). Must match build.dmg in package.json.
const W = 660, H = 424;
const RAIL_W = 44, RIBBON_H = 58, STATUS_H = 26;
const CANVAS_W = W - RAIL_W, CANVAS_H = H - RIBBON_H - STATUS_H; // 616 × 340
const APP = 218, APPS = 486, ROW = 224; // icon centers in DMG content coords, as in dmg.contents

// Canvas-local icon centers
const APP_CX = APP - RAIL_W;   // 174
const APPS_CX = APPS - RAIL_W; // 442
const ROW_CY = ROW - RIBBON_H; // 166

// 5×7 dot-matrix glyphs (matching Home's dot-matrix display in src/ui/home-fx.ts)
const GLYPHS = {
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
};

function dotMatrixHeader(word) {
  const pitch = 3.1, gap = 6.6, charW = 5 * pitch;
  const totalW = word.length * charW + (word.length - 1) * gap + 10;
  const startX = (CANVAS_W - totalW) / 2;
  const startY = 26;
  const circles = [];
  [...word].forEach((ch, idx) => {
    const ox = startX + idx * (charW + gap);
    const rows = GLYPHS[ch];
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 5; x++) {
        const cx = (ox + x * pitch).toFixed(2);
        const cy = (startY + y * pitch).toFixed(2);
        const fill = rows[y][x] === '1' ? '#b6bbc4' : '#262931';
        circles.push(`<circle cx="${cx}" cy="${cy}" r="1.0" fill="${fill}"/>`);
      }
    }
  });
  const dotX = (startX + totalW - 3).toFixed(2);
  const dotY = (startY + 6 * pitch).toFixed(2);
  circles.push(`<circle cx="${dotX}" cy="${dotY}" r="1.55" fill="#00e5ff" filter="url(#cyan-glow)"/>`);
  return circles.join('');
}

// Dashed Applications landing frame centered on APPS_CX (wraps the stock macOS Applications icon + label)
const DROP_W = 132, DROP_H = 142;
const DROP_X = APPS_CX - DROP_W / 2; // 376
const DROP_Y = ROW_CY - 62;          // 104

// Arched cubic Bézier drag path from Falcon.app to the dashed Applications drop zone
const ARC_X0 = APP_CX + 68;   // 242
const ARC_X1 = DROP_X - 10;   // 366
const ARC_Y = ROW_CY + 2;     // 168
const ARC_CX0 = ARC_X0 + 34;  // 276
const ARC_CX1 = ARC_X1 - 34;  // 332
const ARC_CY = ARC_Y - 56;    // 112
const HANDLE_DX = 27, HANDLE_DY = -44;

const ARC_DOTS = [
  [246.5, 161.2, 1.45, 'rgba(255,255,255,0.58)'],
  [252.0, 153.8, 1.55, 'rgba(230,242,248,0.68)'],
  [259.2, 145.8, 1.65, 'rgba(182,232,246,0.78)'],
  [268.4, 137.9, 1.78, 'rgba(116,226,246,0.88)'],
  [279.6, 131.6, 1.88, '#32dcf6'],
  [292.4, 127.6, 1.96, '#00d8f5'],
  [305.8, 126.5, 2.04, '#00e0fa'],
  [319.0, 128.4, 2.08, '#00e5ff'],
  [331.2, 133.2, 2.10, '#00e5ff'],
  [341.8, 140.1, 2.10, '#00e5ff'],
  [350.6, 148.2, 2.08, '#00e5ff'],
  [357.8, 156.5, 2.04, '#00e5ff'],
];

// 5-frame peregrine wingbeat strip sitting above the status bar
const FLIGHT_FRAMES = [
  { x: 120, y: 298, body: -6, far: -62, near: -52 },
  { x: 214, y: 295, body: -4, far: -36, near: -24 },
  { x: 308, y: 291, body: -1, far: -14, near: -2 },
  { x: 402, y: 294, body: 2,  far: -46, near: -36 },
  { x: 496, y: 297, body: -9, far: -26, near: -16 },
];

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    margin: 0;
    padding: 0;
    width: ${W}px;
    height: ${H}px;
    overflow: hidden;
    background: #0f0f10;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", sans-serif;
    -webkit-font-smoothing: antialiased;
    user-select: none;
  }

  .window {
    position: relative;
    width: ${W}px;
    height: ${H}px;
    overflow: hidden;
    background: #0f0f10;
  }

  .rail {
    position: absolute;
    left: 0;
    top: 0;
    width: ${RAIL_W}px;
    height: ${H}px;
    background: #0f0f10;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 18px 0 12px;
    gap: 8px;
    z-index: 12;
  }
  .r-pill {
    position: relative;
    width: 28px;
    height: 28px;
    border-radius: 7px;
    display: grid;
    place-items: center;
    color: #5d5d65;
  }
  .r-pill.on {
    background: #222226;
    color: #ededed;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
  }
  .r-pill.on::before {
    content: "";
    position: absolute;
    left: -6px;
    top: 6px;
    bottom: 6px;
    width: 2.5px;
    border-radius: 0 2px 2px 0;
    background: #00e5ff;
  }

  .ribbon {
    position: absolute;
    left: ${RAIL_W}px;
    top: 0;
    width: ${CANVAS_W}px;
    height: ${RIBBON_H}px;
    background: #0f0f10;
    display: flex;
    align-items: center;
    padding: 0 18px;
    z-index: 12;
  }
  .fmt-grid {
    display: grid;
    grid-template-columns: repeat(6, auto);
    grid-template-rows: 22px 22px;
    column-gap: 14px;
    row-gap: 2px;
    align-items: center;
    margin: 0 auto;
    font-size: 10.5px;
    color: #d6d6dc;
  }
  .f-pocket { border: 1px solid #3c3c42; border-radius: 5px; padding: 2px 7px; font-weight: 600; text-align: center; }
  .f-hat { font-weight: 700; text-decoration: underline; text-underline-offset: 2px; text-align: center; }
  .f-an { color: #8aa4d6; font-weight: 500; text-align: center; }
  .f-cite { font-weight: 600; text-align: center; }
  .f-emph { border: 1px solid #44444c; border-radius: 99px; padding: 1px 8px; text-align: center; color: #ededed; }
  .f-hl {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: #232328;
    padding: 2px 7px;
    border-radius: 5px;
    box-shadow: 0 0 0 1px rgba(0, 229, 255, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.08);
    color: #fff;
    font-weight: 500;
  }
  .f-tag { font-weight: 700; text-align: center; }
  .f-blk { font-weight: 700; text-decoration: underline; text-underline-offset: 2px; text-align: center; }
  .f-ut { color: #8fae7a; font-style: italic; text-align: center; }
  .f-ul { text-decoration: underline; text-underline-offset: 2px; text-align: center; }
  .f-clr { color: #8c8c94; text-align: center; }
  .f-shr { color: #8c8c94; text-align: center; }
  .clock-chip {
    position: absolute;
    right: 16px;
    top: 19px;
    display: flex;
    align-items: center;
    gap: 5px;
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 11px;
    color: #7c7c85;
  }

  .canvas {
    position: absolute;
    left: ${RAIL_W}px;
    top: ${RIBBON_H}px;
    width: ${CANVAS_W}px;
    height: ${CANVAS_H}px;
    border-top-left-radius: 12px;
    background: linear-gradient(180deg,
      #141519 0%,
      #22242a 14%,
      #484d57 26%,
      #8b919b 40%,
      #c6cbd2 56%,
      #e2e5ea 76%,
      #eff1f4 100%);
    box-shadow: inset 1px 1px 0 rgba(255, 255, 255, 0.08);
    overflow: hidden;
  }

  .statusbar {
    position: absolute;
    left: ${RAIL_W}px;
    bottom: 0;
    width: ${CANVAS_W}px;
    height: ${STATUS_H}px;
    background: #0f0f10;
    border-top: 0.5px solid #1f1f23;
    display: flex;
    align-items: center;
    padding: 0 14px;
    font-size: 10.5px;
    color: #85858b;
    gap: 10px;
    z-index: 12;
  }
  .statusbar b { color: #d5d5db; font-weight: 500; }
  .statusbar .right {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 8px;
    font-family: ui-monospace, "SF Mono", Menlo, monospace;
    font-size: 10px;
    color: #6e6e75;
  }

  .art { position: absolute; inset: 0; width: ${CANVAS_W}px; height: ${CANVAS_H}px; pointer-events: none; }
</style>
</head>
<body>
<div class="window">
  <div class="rail">
    <svg viewBox="12 12 44 45" height="18" style="margin-bottom:14px" xmlns="http://www.w3.org/2000/svg">
      <path fill="#ededed" fill-rule="evenodd" d="${HEAD}"/>
    </svg>
    <div class="r-pill on"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2.5h5.5L12.5 5.5V13.5H4V2.5Z"/><path d="M9.5 2.5V5.5H12.5"/></svg></div>
    <div class="r-pill"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M3.5 4.5h9M3.5 8h6.5M3.5 11.5h8"/></svg></div>
    <div style="flex:1"></div>
    <div class="r-pill" style="opacity:.5"><svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"><circle cx="8" cy="8" r="2.2"/><path d="M8 2.4v1.4M8 12.2v1.4M2.4 8h1.4M12.2 8h1.4" stroke-linecap="round"/></svg></div>
  </div>

  <div class="ribbon">
    <div class="fmt-grid">
      <span class="f-pocket">Pocket</span><span class="f-hat">Hat</span><span class="f-an">Analytic</span><span class="f-cite">Cite</span><span class="f-emph">Emphasis</span>
      <span class="f-hl"><span style="width:7px;height:7px;border-radius:2px;background:#00e5ff"></span>Highlight</span>
      <span class="f-tag">Tag</span><span class="f-blk">Block</span><span class="f-ut">Undertag</span><span class="f-ul">Underline</span><span class="f-clr">Clear</span><span class="f-shr">Shrink</span>
    </div>
    <div class="clock-chip">
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35"><circle cx="8" cy="8.5" r="5.5"/><path d="M8 5.5v3l2 1.2M6.2 1.8h3.6" stroke-linecap="round"/></svg>
      8:00
    </div>
  </div>

  <div class="canvas">
    <svg class="art" viewBox="0 0 ${CANVAS_W} ${CANVAS_H}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <filter id="cyan-glow" x="-100%" y="-100%" width="300%" height="300%">
          <feGaussianBlur stdDeviation="2.0" result="b"/>
          <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
        </filter>
        <linearGradient id="strip-fade" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0%" stop-color="#000"/><stop offset="18%" stop-color="#fff"/><stop offset="82%" stop-color="#fff"/><stop offset="100%" stop-color="#000"/>
        </linearGradient>
        <mask id="flight-mask"><rect x="44" y="254" width="528" height="72" fill="url(#strip-fade)"/></mask>
        <g id="bird-head"><path fill-rule="evenodd" d="${HEAD}"/></g>
        <path id="bird-body" d="${BODY}"/>
        <path id="bird-wing" d="${WING}"/>
      </defs>

      <g>${dotMatrixHeader('FALCON')}</g>

      <rect x="${DROP_X}" y="${DROP_Y}" width="${DROP_W}" height="${DROP_H}" rx="26"
            fill="rgba(255, 255, 255, 0.28)"
            stroke="rgba(255, 255, 255, 0.72)" stroke-width="1.6"
            stroke-dasharray="8.5 6" stroke-linecap="round"/>

      <g>
        <line x1="${ARC_X0}" y1="${ARC_Y}" x2="${ARC_X0 + HANDLE_DX}" y2="${ARC_Y + HANDLE_DY}" stroke="rgba(255,255,255,0.30)" stroke-width="1"/>
        <circle cx="${ARC_X0 + HANDLE_DX}" cy="${ARC_Y + HANDLE_DY}" r="2.6" fill="#6a707c" stroke="rgba(255,255,255,0.55)" stroke-width="1.1"/>
        <line x1="${ARC_X1}" y1="${ARC_Y}" x2="${ARC_X1 - HANDLE_DX}" y2="${ARC_Y + HANDLE_DY}" stroke="rgba(255,255,255,0.30)" stroke-width="1"/>
        <circle cx="${ARC_X1 - HANDLE_DX}" cy="${ARC_Y + HANDLE_DY}" r="2.6" fill="#6a707c" stroke="rgba(255,255,255,0.55)" stroke-width="1.1"/>
        <path d="M ${ARC_X0} ${ARC_Y} C ${ARC_CX0} ${ARC_CY} ${ARC_CX1} ${ARC_CY} ${ARC_X1} ${ARC_Y}" fill="none" stroke="rgba(255,255,255,0.22)" stroke-width="1"/>
        ${ARC_DOTS.map(([cx, cy, r, fill]) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}"/>`).join('')}
        <rect x="${ARC_X0 - 4.2}" y="${ARC_Y - 4.2}" width="8.4" height="8.4" rx="1.2" transform="rotate(45 ${ARC_X0} ${ARC_Y})" fill="#16181c" stroke="#ffffff" stroke-width="1.35"/>
        <rect x="${ARC_X1 - 4.2}" y="${ARC_Y - 4.2}" width="8.4" height="8.4" rx="1.2" transform="rotate(45 ${ARC_X1} ${ARC_Y})" fill="#00e5ff" stroke="#111317" stroke-width="1.3"/>
      </g>

      <g mask="url(#flight-mask)" opacity="0.48">
        <line x1="68" y1="316.5" x2="548" y2="316.5" stroke="#9ea4ae" stroke-width="0.75" opacity="0.5"/>
        ${FLIGHT_FRAMES.map((f) => `<g transform="translate(${f.x} ${f.y}) scale(0.24) rotate(${f.body})"><g transform="translate(-8 40) rotate(${f.far})"><use href="#bird-wing" fill="#777d87"/></g><use href="#bird-body" fill="#32363e"/><use href="#bird-head" fill="#1f2228"/><g transform="translate(-12 44) rotate(${f.near})"><use href="#bird-wing" fill="#1f2228"/></g></g>`).join('')}
      </g>
    </svg>
  </div>

  <div class="statusbar">
    <span>Σ</span>
    <span><b>Drag Falcon into Applications</b></span>
    <span class="right"><span>−</span><span>100%</span><span>+</span></span>
  </div>
</div>
</body>
</html>`;

const browser = await chromium.launch();
try {
  for (const [scale, out] of [[1, 'build/background.png'], [2, 'build/background@2x.png']]) {
    const page = await browser.newPage({ viewport: { width: W, height: H }, deviceScaleFactor: scale });
    await page.setContent(html, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts?.ready);
    await page.screenshot({ path: out });
    await page.close();
  }
} finally {
  await browser.close();
}
console.log('wrote build/background.png, build/background@2x.png');
