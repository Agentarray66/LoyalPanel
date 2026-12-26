/* Loyal hero orbital motion — persistent three-dot great-circle animation.
 *
 * Geometry (orthographic, screen x right, y down, z toward viewer):
 *   p_i(φ) = R · Rot_z(χ) · [u(α_i)·cosφ + k·sinφ]
 *   α_i = -90° + i·120°   three great circles sharing the screen-normal pole axis
 *   φ_i = orbitPhase(t) + i·120°  constant 4800ms great-circle period, never reset
 *   z=R sinφ, projected radius=R cosφ; near/far pole passes every 800ms.
 *
 * State continuity:
 *  - The three dots are ALWAYS present and keep their constant great-circle phase
 *    across stopped / starting / running / stopping / sleeping / error.
 *  - Only the rigid axial contribution χ uses inertial smoothing. Starting ramps
 *    it counter-clockwise to -2π/3s while the outer decoration spins clockwise at
 *    the same magnitude. After readiness it spins down to zero in ~1s; the
 *    great-circle phase continues untouched. Outer/mid decoration velocities are
 *    also integrated and eased, so no state switch snaps positions or speeds.
 *
 * app.applyStatus owns state-* classes and rewrites className on every poll;
 * this controller reconciles its own orbit-* classes on every mutation.
 */
(() => {
  'use strict';
  const orbit = document.getElementById('powerOrbit');
  if (!orbit) return;
  const core = orbit.querySelector('.orbit-core');
  const outerRing = orbit.querySelector('.orbit-outer');
  const midRing = orbit.querySelector('.orbit-mid');
  if (!core || orbit.querySelector('.hero-orbits')) return;
  const NS = 'http://www.w3.org/2000/svg';
  const VIEW = 190; const CX = VIEW / 2; const CY = VIEW / 2; const RADIUS = 70;
  const TAU = Math.PI * 2;
  const ORBIT_PERIOD_MS = 4800;
  const OMEGA_ORBIT = TAU / (ORBIT_PERIOD_MS / 1000);
  const STARTUP_SPIN_MS = 3000;
  const OMEGA_SPIN_TARGET = -TAU / (STARTUP_SPIN_MS / 1000); // counter-clockwise
  const SPIN_TAU = 0.22; // s, axial spin inertial ramp-up / spin-down
  const DECOR_TAU = 0.26; // s, decorative outer/mid angular velocity easing
  const BASE_ANGLE = -Math.PI / 2;
  const PHASE_STEP = TAU / 3;
  const angles = [0, 1, 2].map((i) => BASE_ANGLE + i * PHASE_STEP);
  const phases = [0, 1, 2].map((i) => i * PHASE_STEP);
  // Original SVG dot centres inside the 48-unit hexagon icon rendered at 50px
  // in the 98px core: (24,17), (17.5,28), (30.5,28). Convert to the 190px orbit
  // coordinate space, relative to centre (95,95). These are the resting homes.
  const ICON_SCALE = 50 / 48; const ICON_TOP_LEFT = CX - 25;
  const HOME = [[24, 17], [17.5, 28], [30.5, 28]].map(([x, y]) => ({ x: ICON_TOP_LEFT + x * ICON_SCALE - CX, y: ICON_TOP_LEFT + y * ICON_SCALE - CY }));
  const PRESENCE_TAU = 0.34; // s, launch/return morph inertia
  const HOME_SCALE = 0.86;
  // Positive angular velocity is clockwise on screen (y down).
  const DECOR = Object.freeze({
    stopped: { outer: 0, mid: 0 },
    starting: { outer: null, mid: 4.188790204786391 }, // outer follows −axial spin
    running: { outer: TAU / 18, mid: 0 },
    stopping: { outer: 0.20, mid: 2.35 },
    sleeping: { outer: TAU / 42, mid: 0 },
    error: { outer: 0, mid: 0 },
  });

  function svgEl(tag, attrs = {}) { const el = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v)); return el; }
  const back = document.createElement('div'); back.className = 'hero-orbits hero-orbits-back'; back.setAttribute('aria-hidden', 'true');
  const front = document.createElement('div'); front.className = 'hero-orbits hero-orbits-front'; front.setAttribute('aria-hidden', 'true');
  const backSpace = document.createElement('div'); backSpace.className = 'hero-orbit-space';
  const frontSpace = document.createElement('div'); frontSpace.className = 'hero-orbit-space';
  const trackSvg = svgEl('svg', { class: 'hero-tracks', viewBox: `0 0 ${VIEW} ${VIEW}`, 'aria-hidden': 'true', focusable: 'false' });
  backSpace.append(trackSvg); back.append(backSpace); front.append(frontSpace);
  // Faint past positions create a short comet tail along the same great circle.
  // They are strictly visual ghosts; the three actual dots remain dots[0..2].
  const TRAIL_LAGS = [0.105, 0.21];
  const TRAIL_SCALE = [0.72, 0.56]; const TRAIL_ALPHA = [0.34, 0.16];
  const tracks = []; const dots = []; const ghosts = [];
  for (let i = 0; i < 3; i++) {
    const cls = `d${i + 1}`;
    const base = svgEl('line', { class: `orbit-track ${cls}`, x1: 0, y1: 0, x2: 0, y2: 0 });
    const flow = svgEl('line', { class: `orbit-track-flow ${cls}`, x1: 0, y1: 0, x2: 0, y2: 0 });
    trackSvg.append(base, flow); tracks.push({ base, flow, i });
    const pair = {};
    for (const [layerName, layer] of [['back', backSpace], ['front', frontSpace]]) {
      const g = document.createElement('span'); g.className = `moving-dot ${cls} layer-${layerName}`; layer.append(g); pair[layerName] = g;
    }
    dots.push({ backEl: pair.back, frontEl: pair.front, i, x: CX, y: CY, z: 0, phi: phases[i], radius: 0, front: true });
    for (let level = 0; level < TRAIL_LAGS.length; level++) {
      const pairGhost = {};
      for (const [layerName, layer] of [['back', backSpace], ['front', frontSpace]]) {
        const g = document.createElement('span'); g.className = `moving-ghost ${cls} trail-${level + 1} layer-${layerName}`; layer.append(g); pairGhost[layerName] = g;
      }
      ghosts.push({ backEl: pairGhost.back, frontEl: pairGhost.front, i, lag: TRAIL_LAGS[level], scale: TRAIL_SCALE[level], alpha: TRAIL_ALPHA[level] });
    }
  }
  orbit.insertBefore(back, core);
  orbit.append(front);

  const now0 = performance.now();
  let mode = 'stopped'; let previousMode = 'stopped';
  let epoch = now0; let lastNow = now0; let raf = 0; let frames = 0;
  let orbitAngle = 0; // great-circle phase: integration of constant OMEGA_ORBIT
  let spinAngle = 0; let spinVel = 0; // axial orbit-rig rotation (radians, rad/s)
  let outerAngle = 0; let outerVel = 0;
  let midAngle = 0; let midVel = 0;
  let presence = 0; // 0 = three dots resting inside hexagon; 1 = orbiting great circles
  let presenceTarget = 0;
  let lastTrackSpin = NaN;
  let lastTrackOpacity = NaN;
  const visualCache = new WeakMap();
  function setVisual(el, x, y, scale, opacity) {
    const cache = visualCache.get(el) || { t: '', o: '' };
    const transform = `translate3d(${(x - 9).toFixed(2)}px,${(y - 9).toFixed(2)}px,0) scale(${scale.toFixed(4)})`;
    if (cache.t !== transform) { el.style.transform = transform; cache.t = transform; }
    const o = opacity.toFixed(3); if (cache.o !== o) { el.style.opacity = o; cache.o = o; }
    visualCache.set(el, cache);
  }
  function hideVisual(el) { const cache = visualCache.get(el) || { t: '', o: '' }; if (cache.o !== '0') { el.style.opacity = '0'; cache.o = '0'; visualCache.set(el, cache); } }

  function modeFromClass() {
    const cl = orbit.classList;
    if (cl.contains('state-starting')) return 'starting';
    if (cl.contains('state-stopping')) return 'stopping';
    if (cl.contains('state-running') && cl.contains('state-sleeping')) return 'sleeping';
    if (cl.contains('state-running')) return 'running';
    if (cl.contains('state-error')) return 'error';
    return 'stopped';
  }
  function updateTracks() {
    for (const t of tracks) {
      const a = angles[t.i] + spinAngle; const dx = RADIUS * Math.cos(a); const dy = RADIUS * Math.sin(a);
      for (const el of [t.base, t.flow]) { el.setAttribute('x1', (CX - dx).toFixed(3)); el.setAttribute('y1', (CY - dy).toFixed(3)); el.setAttribute('x2', (CX + dx).toFixed(3)); el.setAttribute('y2', (CY + dy).toFixed(3)); }
    }
  }
  function update(now) {
    const dt = Math.min(0.08, Math.max(0, (now - lastNow) / 1000)); lastNow = now; frames++;
    // Constant angular velocity, global page epoch: state switches never rewind or jump a dot.
    orbitAngle = (TAU * ((now - epoch) / 1000) / (ORBIT_PERIOD_MS / 1000)) % TAU;
    // Inertial axial spin: ramp in only while loading, then spin down to rest.
    const spinTarget = mode === 'starting' ? OMEGA_SPIN_TARGET : 0;
    const aSpin = 1 - Math.exp(-dt / SPIN_TAU);
    spinVel += (spinTarget - spinVel) * aSpin;
    if (spinTarget === 0 && Math.abs(spinVel) < 0.001) spinVel = 0;
    spinAngle += spinVel * dt;
    // Decorative rings are integrated here too, so they accelerate/decelerate instead of snapping.
    const decor = DECOR[mode] || DECOR.stopped;
    const outerTarget = decor.outer === null ? Math.max(0, -spinVel) : decor.outer;
    const aOuter = 1 - Math.exp(-dt / DECOR_TAU); outerVel += (outerTarget - outerVel) * aOuter; if (outerTarget === 0 && Math.abs(outerVel) < 0.002) outerVel = 0; outerAngle += outerVel * dt;
    const aMid = 1 - Math.exp(-dt / (mode === 'starting' ? 0.18 : 0.24)); midVel += (decor.mid - midVel) * aMid; if (decor.mid === 0 && Math.abs(midVel) < 0.006) midVel = 0; midAngle += midVel * dt;
    // Presence is the smooth launch/return morph. 0 rests at the three original
    // positions inside the hexagon; 1 is the pure great-circle orbit. Only
    // starting/running energize it; stopping/sleep/stop/error let dots fly home.
    presenceTarget = mode === 'starting' || mode === 'running' ? 1 : 0;
    presence += (presenceTarget - presence) * (1 - Math.exp(-dt / PRESENCE_TAU));
    if (Math.abs(presenceTarget - presence) < 0.0012) presence = presenceTarget;
    if (presence !== lastTrackOpacity) { trackSvg.style.opacity = presence.toFixed(3); lastTrackOpacity = presence; }
    if (outerRing) { const t = `rotate(${outerAngle.toFixed(6)}rad)`; if (t !== outerRing.style.transform) outerRing.style.transform = t; }
    if (midRing) { const t = `rotate(${midAngle.toFixed(6)}rad)`; if (t !== midRing.style.transform) midRing.style.transform = t; }
    // Line geometry only changes while the axial rig rotates. In steady running,
    // stopped or sleeping states this SVG is not touched at all.
    if (spinAngle !== lastTrackSpin) { updateTracks(); lastTrackSpin = spinAngle; }
    for (const d of dots) {
      const phi = orbitAngle + phases[d.i]; const c = Math.cos(phi); const s = Math.sin(phi); const a = angles[d.i] + spinAngle;
      const radius = RADIUS * c; const x = CX + radius * Math.cos(a); const y = CY + radius * Math.sin(a); const z = RADIUS * s;
      const t = (s + 1) / 2; const scale = 0.76 + 0.62 * t; const opacity = 0.5 + 0.5 * t; const isFront = s >= 0;
      const home = HOME[d.i]; const hx = CX + home.x; const hy = CY + home.y;
      const displayX = hx + (x - hx) * presence; const displayY = hy + (y - hy) * presence;
      const displayScale = HOME_SCALE + (scale - HOME_SCALE) * presence;
      d.x = displayX; d.y = displayY; d.orbitX = x; d.orbitY = y; d.homeX = hx; d.homeY = hy; d.z = z; d.phi = phi; d.radius = radius; d.front = isFront;
      const homeFade = 1 - presence;
      if (isFront) {
        setVisual(d.frontEl, displayX, displayY, displayScale, homeFade + presence * opacity); hideVisual(d.backEl);
      } else {
        // A receding orbit dot cross-fades from the front home layer into the
        // back layer; both use the same blended position, so nothing pops.
        if (homeFade > 0.0005) setVisual(d.frontEl, displayX, displayY, displayScale, homeFade); else hideVisual(d.frontEl);
        if (presence > 0.0005) setVisual(d.backEl, displayX, displayY, displayScale, presence * opacity); else hideVisual(d.backEl);
      }
      // Trailing ghosts are earlier phases on the very same great circle, with
      // the earlier presence weight too, so they follow the launch/return path.
      if (presence > 0.001) {
        for (const g of ghosts) {
          if (g.i !== d.i) continue;
          const pg = phi - g.lag; const cg = Math.cos(pg); const sg = Math.sin(pg); const rg = RADIUS * cg;
          const xg = CX + rg * Math.cos(a); const yg = CY + rg * Math.sin(a); const tg = (sg + 1) / 2;
          const lagSeconds = g.lag / OMEGA_ORBIT;
          const pastPresence = presenceTarget + (presence - presenceTarget) * Math.exp(lagSeconds / PRESENCE_TAU);
          const gx = hx + (xg - hx) * pastPresence; const gy = hy + (yg - hy) * pastPresence;
          const orbitGhostScale = (0.76 + 0.62 * tg) * g.scale; const homeGhostScale = HOME_SCALE * g.scale;
          const scaleg = homeGhostScale + (orbitGhostScale - homeGhostScale) * pastPresence;
          const alphag = presence * (0.5 + 0.5 * tg) * g.alpha;
          if (sg >= 0) { setVisual(g.frontEl, gx, gy, scaleg, alphag); hideVisual(g.backEl); }
          else { setVisual(g.backEl, gx, gy, scaleg, alphag); hideVisual(g.frontEl); }
        }
      }
    }
  }
  function loop(now) { update(now); raf = requestAnimationFrame(loop); }
  function applyClass() {
    const next = modeFromClass();
    if (next !== mode) { previousMode = mode; mode = next; orbit.dataset.orbitMode = mode; }
    // app.applyStatus rewrites className each poll. Always reconcile derived
    // classes, even when the semantic mode did not change.
    const cl = orbit.classList;
    const wanted = { 'orbit-live': true, 'orbit-starting': mode === 'starting', 'orbit-running': mode === 'running' };
    for (const [name, on] of Object.entries(wanted)) if (cl.contains(name) !== on) cl.toggle(name, on);
    if (!raf) { lastNow = performance.now(); raf = requestAnimationFrame(loop); }
  }
  new MutationObserver(applyClass).observe(orbit, { attributes: true, attributeFilter: ['class'] });
  applyClass();

  // Read-only inspection surface for persistence/continuity regression tests.
  window.LoyalHeroOrbit = Object.freeze({
    get mode() { return mode; }, get previousMode() { return previousMode; },
    get spinAngle() { return spinAngle; }, get spinVel() { return spinVel; },
    get outerAngle() { return outerAngle; }, get outerVel() { return outerVel; },
    get midAngle() { return midAngle; }, get midVel() { return midVel; },
    get orbitAngle() { return orbitAngle; }, get orbitElapsedMs() { return Math.max(0, performance.now() - epoch); }, get presence() { return presence; }, get presenceTarget() { return presenceTarget; },
    get frames() { return frames; },
    get config() { return Object.freeze({ view: VIEW, center: [CX, CY], radius: RADIUS, orbitPeriodMs: ORBIT_PERIOD_MS, startupSpinMs: STARTUP_SPIN_MS, baseAngleDeg: -90, planeSpacingDeg: 120, phaseOffsetsDeg: [0, 120, 240], outerRingSteadyDirection: 'clockwise', sphereSpinSteadyDirection: 'counter-clockwise', sphereSpinSteadyRadPerSec: OMEGA_SPIN_TARGET, spinTauMs: SPIN_TAU * 1000, decorTauMs: DECOR_TAU * 1000, presenceTauMs: PRESENCE_TAU * 1000, homeScale: HOME_SCALE, homes: HOME.map((p) => [p.x, p.y]), presenceTargets: { starting: 1, running: 1, stopping: 0, stopped: 0, sleeping: 0, error: 0 }, trailLagsRad: [0.105, 0.21], interaction: 'rest inside hexagon at presence=0; orbiting great circles at presence=1' }); },
    get dots() { return dots.map((d) => ({ i: d.i, x: d.x, y: d.y, orbitX: d.orbitX ?? d.x, orbitY: d.orbitY ?? d.y, homeX: d.homeX ?? d.x, homeY: d.homeY ?? d.y, z: d.z, phi: d.phi, radius: d.radius, front: d.front, transform: (d.backEl.style.transform || d.frontEl.style.transform || '') })); },
  });
})();
