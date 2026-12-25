// A drawing of a round lidar robot vacuum (the shape of the Dreame L40 Ultra) seen from slightly
// above: white puck, white top, lidar turret, front bumper and a status light. Drawn as SVG so
// it stays sharp at any tile size and can show what the robot is doing (the light's color, the
// lidar spinning while it works).

let uid = 0;

/** phase: cleaning | paused | returning | docked | idle | error | off */
export function robotArt(phase: string, cls = ''): HTMLElement {
  const n = ++uid;
  const id = (s: string) => `vac${n}-${s}`;
  const el = document.createElement('span');
  el.className = `vac-robot ${phase}${cls ? ` ${cls}` : ''}`;
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = `
<svg viewBox="0 0 200 150" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="${id('side')}" x1="0" x2="1" y1="0" y2="0">
      <stop offset="0" stop-color="#a9afba"/>
      <stop offset="0.35" stop-color="#eef0f4"/>
      <stop offset="0.7" stop-color="#d9dce3"/>
      <stop offset="1" stop-color="#8d939e"/>
    </linearGradient>
    <radialGradient id="${id('top')}" cx="0.4" cy="0.3" r="0.8">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="0.6" stop-color="#eceef2"/>
      <stop offset="1" stop-color="#c9cdd5"/>
    </radialGradient>
    <radialGradient id="${id('glass')}" cx="0.35" cy="0.25" r="0.9">
      <stop offset="0" stop-color="#ffffff"/>
      <stop offset="0.7" stop-color="#f1f2f5"/>
      <stop offset="1" stop-color="#dfe2e8"/>
    </radialGradient>
    <linearGradient id="${id('turret')}" x1="0" x2="1" y1="0" y2="0">
      <stop offset="0" stop-color="#9aa0ab"/>
      <stop offset="0.4" stop-color="#f6f7f9"/>
      <stop offset="1" stop-color="#8a909b"/>
    </linearGradient>
    <radialGradient id="${id('shadow')}" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#000" stop-opacity="0.45"/>
      <stop offset="1" stop-color="#000" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <ellipse cx="100" cy="122" rx="92" ry="22" fill="url(#${id('shadow')})"/>
  <ellipse class="vac-robot-glow" cx="100" cy="118" rx="84" ry="18"/>
  <!-- body side -->
  <path d="M14 78 v22 a86 32 0 0 0 172 0 v-22 z" fill="url(#${id('side')})"/>
  <path d="M14 100 a86 32 0 0 0 172 0" fill="none" stroke="#6f7580" stroke-width="1.5" opacity="0.6"/>
  <!-- front bumper seam -->
  <path d="M30 98 a74 26 0 0 0 140 0" fill="none" stroke="#7d838e" stroke-width="1.6" opacity="0.7"/>
  <!-- top face -->
  <ellipse cx="100" cy="78" rx="86" ry="32" fill="url(#${id('top')})"/>
  <ellipse cx="100" cy="78" rx="74" ry="26.5" fill="url(#${id('glass')})" stroke="#c3c7cf" stroke-width="1.2"/>
  <path d="M44 84 a62 19 0 0 0 112 0" fill="none" stroke="#b9bec7" stroke-width="1" opacity="0.8"/>
  <!-- status light -->
  <ellipse class="vac-robot-led" cx="100" cy="97" rx="9" ry="2.6"/>
  <!-- lidar turret -->
  <path d="M74 52 v14 a26 9 0 0 0 52 0 v-14 z" fill="url(#${id('turret')})"/>
  <ellipse cx="100" cy="52" rx="26" ry="9" fill="#fbfbfc" stroke="#c9cdd4" stroke-width="0.8"/>
  <ellipse cx="100" cy="52" rx="19" ry="6.2" fill="#e3e6eb"/>
  <rect x="77" y="58" width="46" height="5" rx="2.5" fill="#1d2129"/>
  <rect class="vac-robot-lidar" x="84" y="59.2" width="9" height="2.6" rx="1.3" fill="#5b6475"/>
  <!-- buttons -->
  <circle cx="100" cy="52" r="2.4" fill="#aab0ba"/>
</svg>`;
  return el;
}
