// Draws the copper plumbing on the pages and writes it to src/art.ts. No dependencies but `cwebp` (brew install webp).
//
//   node assets/copper.mjs            draw every piece, pack src/art.ts
//   node assets/copper.mjs hevy n2    only these, as PNGs in assets/copper/ to look at (nothing is packed)
//
// It is a small ink drawing, worked out dot by dot: every part is something turned on a lathe (a radius along a line or round a
// bend) or something flat facing us (a bolt, a plate, a dial). One light, high on the left. The light on each dot is cut into
// ink: black, engraved lines that swell with the light, copper, pale copper, white. After the MCP page on lift.kevinhg.com.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const DARK = [28, 4, 8], RUST = [128, 44, 18], RED = [205, 70, 30], PALE = [255, 199, 156], WHITE = [255, 250, 244], PINK = [255, 47, 142];
const LIGHT = [-0.42, -0.907];
const KEY = 1.6; // the black line round everything, in px
const PITCH = 3; // engraving, px from line to line
const SMOOTH = 4; // dots looked at per dot drawn, each way

const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const mix = (a, b, t) => a + (b - a) * t;
const step = (a, b, v) => { const t = clamp((v - a) / (b - a)); return t * t * (3 - 2 * t); };
const hash = (x, y) => { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); };
const noise = (x, y) => {
  const i = Math.floor(x), j = Math.floor(y), u = step(0, 1, x - i), v = step(0, 1, y - j);
  return mix(mix(hash(i, j), hash(i + 1, j), u), mix(hash(i, j + 1), hash(i + 1, j + 1), u), v);
};

// ---- light into ink ---------------------------------------------------------------------------------------------------
/** Light across a polished tube, from its lit edge (-1) to its shaded one (1). */
const GLEAM = [[-1, .08], [-.93, .66], [-.86, .62], [-.8, .3], [-.72, .36], [-.6, 1], [-.4, 1], [-.29, .62], [-.1, .5], [.3, .2], [.52, .06], [.66, .06], [.76, .46], [.84, .3], [.92, 0], [1, 0]];
function gleam(x) {
  let i = 1;
  while (i < GLEAM.length - 1 && x > GLEAM[i][0]) i++;
  const [a, b] = [GLEAM[i - 1], GLEAM[i]];
  return mix(a[1], b[1], step(a[0], b[0], x));
}
/** Pipe: engraved. `phase` counts engraved lines. */
function engrave(v, phase) {
  if (v < .13) return DARK;
  if (v < .58) { const line = Math.abs(phase - Math.floor(phase) - .5) * 2; return line > 1 - (v - .1) / .46 ? RED : DARK; }
  return v < .72 ? RED : v < .92 ? PALE : WHITE;
}
/** Castings are too small to engrave: flat tones with cut edges. */
const cast = (v) => (v < .16 ? DARK : v < .34 ? RUST : v < .62 ? RED : v < .88 ? PALE : WHITE);

// ---- parts ------------------------------------------------------------------------------------------------------------
// A part is { box: [x0, y0, x1, y1], at(x, y) → a colour, or null where it isn't }.
/**
 * Something turned. `where(x, y)` answers [distance along, distance off the line, the direction there]; `radius` is
 * [[along, radius], …] in px; `skin` is "pipe" or "cast"; `soot` lists the places along it that are blackened by a joint.
 */
function turned(where, radius, skin, box, { soot = [], phase = 0, seed = 0 } = {}) {
  const first = radius[0][0], last = radius.at(-1)[0];
  return {
    box,
    at(x, y) {
      const hit = where(x, y);
      if (!hit) return null;
      const [t, d, dx, dy] = hit;
      if (t < first - (radius[0][1] > 2 ? KEY : 0) || t > last + (radius.at(-1)[1] > 2 ? KEY : 0)) return null;
      const s = clamp(t, first, last);
      let i = 1;
      while (i < radius.length - 1 && s > radius[i][0]) i++;
      const [a, b] = [radius[i - 1], radius[i]], run = b[0] - a[0], r = run ? mix(a[1], b[1], (s - a[0]) / run) : b[1];
      if (Math.abs(d) > r + KEY) return null;
      if (Math.abs(d) > r - .2 || t < first || t > last) return DARK;
      // The shoulders of a casting, seen from the side, are a line.
      if (skin === "cast") for (let k = 1; k < radius.length; k++) { const [p, q] = [radius[k - 1], radius[k]]; if (Math.abs(q[0] - p[0]) < 1 && Math.abs(q[1] - p[1]) > .8 && Math.abs(s - (p[0] + q[0]) / 2) < .62) return DARK; }
      const across = d / r, nx = -dy, ny = dx, w = nx * LIGHT[0] + ny * LIGHT[1];
      const side = -across * Math.sign(w || 1) * mix(.8, 1, Math.abs(w)), face = step(.03, .15, Math.abs(w));
      let v = mix((skin === "cast" ? .3 : .16) + .8 * Math.exp(-((across - .1) ** 2) / .045), gleam(clamp(side, -1, 1)), face);
      const slope = run > .01 ? clamp((b[1] - a[1]) / run, -1.2, 1.2) : 0;
      v -= slope * (dx * LIGHT[0] + dy * LIGHT[1]) * .5 * (1 - across * across * .6);
      if (skin === "cast") return cast(clamp(v));
      // Hard use: black either side of a joint, then a pale band where the torch was, and an edge that isn't ruled.
      let dirt = 0;
      for (const at of soot) dirt = Math.max(dirt, 1 - Math.abs(t - at) / (r * 2.1));
      if (dirt > 0) {
        dirt += .34 * (noise(t * .42 + seed, across * 3 + seed) - .5);
        if (dirt > .62) v = v * .4 - .04; else if (dirt > .42 && v > .14) v = Math.max(v, .76);
      }
      v += .05 * (noise(t * .3 + seed, across * 5) - .5);
      return engrave(clamp(v), (t + phase + r * .5 * Math.sqrt(Math.max(0, 1 - across * across))) / PITCH);
    },
  };
}
const around = (points, by) => [Math.min(...points.map((p) => p[0])) - by, Math.min(...points.map((p) => p[1])) - by, Math.max(...points.map((p) => p[0])) + by, Math.max(...points.map((p) => p[1])) + by];
/** Turned along the straight from a to b. With `centre`, distances count from there instead of from a. */
function straight(a, b, radius, skin, more) {
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]), dx = (b[0] - a[0]) / l, dy = (b[1] - a[1]) / l;
  const most = Math.max(...radius.map((p) => p[1])), ends = [radius[0][0], radius.at(-1)[0]].map((t) => [a[0] + dx * t, a[1] + dy * t]);
  return turned((x, y) => [(x - a[0]) * dx + (y - a[1]) * dy, (x - a[0]) * -dy + (y - a[1]) * dx, dx, dy], radius, skin, around(ends, most + KEY + 1), more);
}
/** Turned round a bend: centre c, from angle `from` through `sweep`. */
function bent(c, big, from, sweep, r, skin, more) {
  const turn = Math.sign(sweep), long = Math.abs(sweep) * big;
  return turned((x, y) => {
    const px = x - c[0], py = y - c[1], d = Math.hypot(px, py);
    let a = (Math.atan2(py, px) - from) * turn;
    while (a < -Math.PI) a += 2 * Math.PI;
    while (a > Math.PI) a -= 2 * Math.PI;
    if (a < -.05 || a > Math.abs(sweep) + .05) return null;
    const ux = px / (d || 1), uy = py / (d || 1);
    return [a * big, (d - big) * -turn, -uy * turn, ux * turn];
  }, [[0, r], [long, r]], skin, around([c], big + r + KEY + 1), more);
}
const flat = (x, y, reach, at) => ({ box: [x - reach, y - reach, x + reach, y + reach], at: (px, py) => at(px - x, py - y) });
/** A hex head, facing us. */
const hex = (x, y, size, turn = .3) => flat(x, y, size + KEY + 1, (px, py) => {
  const sixth = Math.PI / 3, a = Math.atan2(py, px) - turn, h = Math.floor((a + sixth / 2) / sixth) * sixth, d = Math.hypot(px, py) * Math.cos(a - h) / (size * .88);
  if (d > 1 + KEY / size) return null;
  if (d > 1 || Math.abs(d - .68) < .55 / size) return DARK;
  const f = Math.cos(h + turn) * LIGHT[0] + Math.sin(h + turn) * LIGHT[1];
  return cast(clamp(d > .68 ? .42 + .56 * f : px * LIGHT[0] + py * LIGHT[1] > size * .1 ? .94 : .6));
});
/** A cast knuckle with a bolt through it, where two pipes meet at an angle. */
const knuckle = (x, y, r) => [flat(x, y, r + KEY + 1, (px, py) => {
  const d = Math.hypot(px, py) / r, f = (px * LIGHT[0] + py * LIGHT[1]) / (d * r || 1);
  if (d > 1 + KEY / r) return null;
  if (d > 1 || Math.abs(d - .66) < .6 / r) return DARK;
  let v = .36 + .5 * f * step(.2, 1, d);
  if (Math.abs(d - .8) < .07 && f > .42) v = .97;
  if (Math.abs(d - .8) < .08 && f < -.3) v = .04;
  return engrave(clamp(v), d * r / PITCH * 1.15);
}), hex(x, y, r * .5)];
/** A plate with its corners knocked off, against the wall. */
const plate = (x, y, w, h) => ({ box: [x - w / 2 - 3, y - h / 2 - 3, x + w / 2 + 3, y + h / 2 + 3], at(px, py) {
  const cut = Math.min(w, h) * .2, qx = Math.abs(px - x) - w / 2 + cut, qy = Math.abs(py - y) - h / 2 + cut, d = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - cut;
  if (d > KEY) return null;
  if (d > 0) return DARK;
  return d > -1.8 ? (py < y - h / 2 + 2 || px < x - w / 2 + 2 ? WHITE : RUST) : PALE;
} });
/** A dial with no needle: the page puts that on, so it can move. Its last stretch is the pink one. */
const dial = (x, y, r) => flat(x, y, r + KEY + 1, (px, py) => {
  const d = Math.hypot(px, py) / r, a = Math.atan2(px, -py), m = a / 2.36, f = (px * LIGHT[0] + py * LIGHT[1]) / (d * r || 1);
  if (d > 1 + KEY / r) return null;
  if (d > 1 || Math.abs(d - .78) < 1 / r) return DARK;
  if (d > .78) { const rim = (d - .89) / .11; let v = rim < 0 ? .4 - f * .5 : .42 + f * .5; if (Math.abs(rim) < .3 && Math.abs(f) > .35) v = .95; return engrave(clamp(v), a * r / PITCH * .8); }
  const tick = (n, half) => Math.abs((((m * n + .5) % 1) + 1) % 1 - .5) / n * 2.36 * d < half && Math.abs(m) < 1.03;
  if ((d > .5 && d < .73 && tick(5, .028)) || (d > .63 && d < .73 && tick(15, .011))) return DARK;
  if (Math.abs(Math.hypot(px - .34 * r, py - .42 * r) / r - .98) < .035 && py < -.12 * r && px < .1 * r) return WHITE;
  return d > .5 && d < .73 && m > .42 && m < 1.03 ? PINK : PALE;
});

// Fittings, as [along, radius] in pipe radii from their middle.
const SLEEVE = [[-1.62, 1.02], [-1.6, 1.36], [-1.24, 1.38], [-1.22, 1.17], [1.22, 1.17], [1.24, 1.38], [1.6, 1.36], [1.62, 1.02]];
const HUB = [[1.0, 1.18], [1.32, 1.17], [1.34, 1.4], [1.68, 1.38], [1.7, 1.02]];
const CAP = [[-.74, 1.02], [-.72, 1.42], [-.34, 1.42], [-.32, 1.2], [.28, 1.2], [.56, 1.08], [.76, .86], [.9, .56], [.96, .24], [.98, .02]];
const BAND = [[-.64, 1.04], [-.62, 1.24], [-.36, 1.24], [-.34, 1.12], [.34, 1.12], [.36, 1.24], [.62, 1.24], [.64, 1.04]];
const REDUCER = [[-1.5, 1.02], [-1.48, 1.38], [-1.1, 1.38], [-1.08, 1.2], [-.5, 1.18], [.3, .98], [.32, .9]];
const RING = [[-.27, 1.4], [.27, 1.4]];
const PLATES = [[[-.36, 1.52], [-.09, 1.52]], [[.09, 1.52], [.36, 1.52]]];
/** A fitting at p, on a pipe of radius r running the way of `dir`. */
const on = (p, dir, r, profile, from = 0) => straight(p, [p[0] + dir[0], p[1] + dir[1]], profile.map(([t, k]) => [t * r + from, k * r]), "cast");
/** Six flats seen side on: a nut. */
function nut(p, dir, half, wide) {
  const [dx, dy] = dir, w = Math.sign(-dy * LIGHT[0] + dx * LIGHT[1]) || 1;
  return { box: around([p], Math.max(half, wide) + KEY + 1), at(x, y) {
    const t = (x - p[0]) * dx + (y - p[1]) * dy, d = ((x - p[0]) * -dy + (y - p[1]) * dx) * w / wide;
    if (Math.abs(t) > half + KEY || Math.abs(d) > 1 + KEY / wide) return null;
    if (Math.abs(t) > half || Math.abs(d) > 1 || Math.abs(Math.abs(d) - .36) < .6 / wide) return DARK;
    return d > .36 ? WHITE : d > -.36 ? RED : RUST;
  } };
}
const union = (p, dir, r) => [nut([p[0] - dir[0] * r * .56, p[1] - dir[1] * r * .56], dir, r * .42, r * 1.75), nut([p[0] + dir[0] * r * .56, p[1] + dir[1] * r * .56], dir, r * .42, r * 1.75)];
function flange(p, dir, r) {
  const out = [];
  for (const face of [-1, 1]) for (const side of [-1.12, 0, 1.12]) out.push(nut([p[0] + dir[0] * r * .62 * face - dir[1] * side * r, p[1] + dir[1] * r * .62 * face + dir[0] * side * r], dir, r * .2, r * .3));
  for (const half of PLATES) out.push(on(p, dir, r, half));
  return out;
}
/** One plain ring, where a bolted flange would be too much: the numbers turn four times in the height of a thumb. */
const collar = (p, dir, r) => [on(p, dir, r, RING)];
const toward = (a, b) => { const l = Math.hypot(b[0] - a[0], b[1] - a[1]); return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; };
/**
 * A pipe of radius r through these points, round corners where it turns, with a fitting at each end: "cap", "knuckle",
 * "in" (nothing), or ["tee", point on the other pipe, its direction]. `joint` is what holds a bend on: flange, or collar.
 */
function pipe(points, r, start = "in", end = "in", { phase = 0, tight = 1.5, joint = flange } = {}) {
  const tubes = [], fittings = [], tops = [], joints = [];
  let from = points[0], go = phase;
  const lay = (a, b) => {
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l < .5) return;
    const near = joints.filter((j) => Math.abs((j[0] - a[0]) * (b[1] - a[1]) - (j[1] - a[1]) * (b[0] - a[0])) / l < 2).map((j) => Math.hypot(j[0] - a[0], j[1] - a[1]));
    tubes.push([a, b, l, go, near]);
    go += l;
  };
  for (const [e, k] of [[start, 0], [end, points.length - 1]]) if (e !== "in") joints.push(points[k]);
  for (let i = 1; i < points.length - 1; i++) {
    const p = points[i], u = toward(p, points[i - 1]), v = toward(p, points[i + 1]), big = r * tight;
    const a = [p[0] + u[0] * big, p[1] + u[1] * big], b = [p[0] + v[0] * big, p[1] + v[1] * big], c = [a[0] + v[0] * big, a[1] + v[1] * big];
    joints.push(a, b);
    const a0 = Math.atan2(a[1] - c[1], a[0] - c[0]), sweep = Math.atan2(u[1] * v[0] - u[0] * v[1], 1e-9) > 0 ? Math.PI / 2 : -Math.PI / 2;
    lay(from, a);
    fittings.push(bent(c, big, a0, sweep, r * 1.2, "cast"), ...joint(a, u, r), ...joint(b, v, r));
    from = b;
  }
  lay(from, points.at(-1));
  const straights = tubes.map(([a, b, l, phase, soot]) => straight(a, b, [[0, r], [l, r]], "pipe", { phase, soot, seed: Math.round(a[0] * 3 + a[1] * 7 + b[0]) }));
  for (const [e, p, next] of [[start, points[0], points[1]], [end, points.at(-1), points.at(-2)]]) {
    const out = toward(next, p);
    if (e === "cap") fittings.push(on(p, out, r, CAP));
    else if (e === "knuckle") tops.push(...knuckle(p[0], p[1], r * 1.66));
    else if (e[0] === "tee") { const [, dir] = e; fittings.push(on(p, [-out[0], -out[1]], r, HUB), on(p, dir, r, SLEEVE)); tops.push(hex(p[0], p[1], r * .62)); }
  }
  return { straights, fittings, tops };
}
const pile = (...runs) => [...runs.flatMap((r) => r.straights), ...runs.flatMap((r) => r.fittings), ...runs.flatMap((r) => r.tops)];
const nipple = (a, b, r, at = .5) => { const d = toward(a, b), p = [mix(a[0], b[0], at), mix(a[1], b[1], at)], made = pipe([a, b], r); return { ...made, fittings: union(p, d, r) }; };

// ---- the pieces -------------------------------------------------------------------------------------------------------
// Every one is drawn in CSS px; `scale` is how many dots to a px in the file.
const T = 10.4, H = 5.1; // the letters: how tall, and where the middle bar goes, in pipe radii
/** HEVY. `x0` is where its first leg runs; `y0` its top. */
function hevy(r, x0, y0, leg) {
  const at = (x, y) => [x0 + x * r, y0 + y * r], down = [0, 1];
  return pile(
    nipple(at(5, 7.4), at(8, 7.4), r * .46, .53), nipple(at(11.6, .1), at(14.5, .4), r * .6), nipple(at(19.6, .4), at(21.9, .4), r * .6),
    leg, pipe([at(5, 0), at(5, T)], r, "cap", "cap"), pipe([at(0, H), at(2.5, H)], r, ["tee", down]), pipe([at(5, H), at(2.4, H)], r, ["tee", down]),
    pipe([at(11.9, 0), at(8, 0), at(8, T), at(11.9, T)], r, "cap", "cap"), pipe([at(8, H), at(11.3, H)], r, ["tee", down], "cap"),
    pipe([at(19.6, 0), at(17, T)], r, "cap"), pipe([at(14.4, 0), at(17, T)], r, "cap", "knuckle"),
    pipe([at(24.4, H + .3), at(24.4, T)], r, "in", "cap"), pipe([at(27, 0), at(24.4, H + .3)], r, "cap"), pipe([at(21.8, 0), at(24.4, H + .3)], r, "cap", "knuckle"),
  );
}
const LINE = 10; // the radius of the line down the page
const figure = (r, x, y) => (a, b) => [x + a * r, y + b * r];
const PIECES = {
  // The word on a phone: its first leg comes in from above, and goes on down the page as the line.
  "hevy": () => { const r = 12.2, x = 26, y = 96, leg = pipe([[x, -20], [x, y + 13.2 * r]], r); return { w: 384, h: 280, scale: 2.5, fed: true, parts: [...hevy(r, x, y, leg), on([x, y + 11.6 * r], [0, 1], r, REDUCER), nut([x, y + 12.5 * r], [0, 1], r * .42, r * 1.18)] }; },
  // On a computer the line leaves by the last arm instead.
  "hevy-wide": () => {
    const r = LINE / .6, x = 40, y = 26, out = x + 32.4 * r;
    return { w: 624, h: 250, scale: 2, parts: [...pile(pipe([[x + 27.2 * r, y + .5 * r], [out, y + .5 * r], [out, 400]], LINE)), ...union([x + 29.2 * r, y + .5 * r], [1, 0], LINE), ...hevy(r, x, y, pipe([[x, y], [x, y + T * r]], r, "cap", "cap"))] };
  },
  // The line down the page: the plain pipe repeats, the strap is hung on it, the bend takes it into the key.
  "line": () => ({ w: 72, h: 120, scale: 3, parts: [straight([32, -240], [32, 360], [[0, LINE], [600, LINE]], "pipe")], tall: true }),
  "strap": () => ({ w: 72, h: 232, scale: 3, parts: [plate(13, 116, 17, 13), plate(51, 116, 17, 13), hex(12.5, 116, 4.4, .2), hex(51.5, 116, 4.4, .9), straight([32, 100], [32, 140], [[9, LINE], [23, LINE]], "pipe"), on([32, 116], [0, 1], LINE, BAND)] }),
  "bend": () => ({ w: 104, h: 80, scale: 3, fed: true, parts: pile(pipe([[32, -20], [32, 44], [140, 44]], LINE)) }),
  // The three steps, each plumbed into the line. Their height is the same, and the page sizes them by it.
  "n1": () => { const r = 11, p = figure(r, 44, 22); return { w: 96, h: 156, scale: 2.6, parts: pile(nipple([-6, p(0, 5)[1]], p(2.4, 5), r * .58, .5), pipe([p(-.1, 0), p(2.4, 0), p(2.4, 9.6)], r, "cap", "cap", { joint: collar })) }; },
  "n2": () => { const r = 11, p = figure(r, 34, 22); return { w: 112, h: 156, scale: 2.6, parts: pile(nipple([-6, p(0, 7)[1]], p(0, 7), r * .58, .32), pipe([p(.2, 0), p(4.8, 0), p(4.8, 4.8), p(0, 4.8), p(0, 9.6), p(4.7, 9.6)], r, "cap", "cap", { joint: collar })) }; },
  "n3": () => { const r = 11, p = figure(r, 34, 22); return { w: 112, h: 156, scale: 2.6, parts: pile(nipple([-6, p(0, 4.8)[1]], p(1.4, 4.8), r * .58, .42), pipe([p(.2, 0), p(4.8, 0), p(4.8, 9.6), p(.2, 9.6)], r, "cap", "cap", { joint: collar }), pipe([p(4.8, 4.8), p(1, 4.8)], r, ["tee", [0, 1]], "cap")) }; },
  // Small ones.
  "bolt": () => ({ w: 16, h: 16, scale: 3, flat: true, parts: [hex(8, 8, 5.6, .35)] }),
  "dial": () => ({ w: 150, h: 170, scale: 2.4, fed: true, parts: [straight([66, -10], [66, 40], [[0, LINE], [50, LINE]], "pipe", { soot: [30] }), nut([66, 26], [0, 1], 5, LINE * 1.35), dial(66, 92, 58)] }),
  // What goes down the line when it's under pressure: the pipe, swollen over it.
  "slug": () => { const r = [], long = 120; for (let t = 0; t <= long; t += 2) { const d = (t - 74) / 14; r.push([t, LINE * (1 + .82 * Math.exp(-d * d / (d > 0 ? .9 : 5)))]); } return { w: 72, h: long, scale: 3, flat: true, parts: [straight([32, 0], [32, 1], r, "pipe")] }; },
};

/**
 * The wall: the page's pink, and the deeper pink of Lift's wall in a few very large soft shapes. Nothing is ruled on it, so there
 * is never a line under a word. It joins top to bottom. Small on purpose: blown up eight times, its edges are soft for nothing.
 */
function wall(w, h) {
  const px = Buffer.alloc((w * 4 + 1) * h), deep = [237, 33, 122], round = 2 * Math.PI;
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const x = i / w, a = round * j / h, bend = x + .16 * Math.sin(a + 5.2 * x) + .07 * Math.sin(2 * a - 3 * x + 1);
    const f = Math.sin(round * 1.05 * bend - .6) + .5 * Math.sin(a + 2.4 * x + .4), t = step(-.1, .26, f), at = j * (w * 4 + 1) + 1 + i * 4;
    for (let c = 0; c < 3; c++) px[at + c] = Math.round(mix(PINK[c], deep[c], t));
    px[at + 3] = 255;
  }
  return png(w, h, px);
}

// ---- printing ---------------------------------------------------------------------------------------------------------
function print({ w, h, scale, parts, flat: noShadow, tall, fed }) {
  const W = Math.round(w * scale), HH = Math.round(h * scale), rgb = new Float32Array(W * HH * 3), ink = new Float32Array(W * HH), n = SMOOTH;
  const top = [...parts].reverse();
  for (let j = 0; j < HH; j++) for (let i = 0; i < W; i++) {
    const near = top.filter(({ box: b }) => (i + 1) / scale > b[0] && i / scale < b[2] && (j + 1) / scale > b[1] && j / scale < b[3]);
    if (!near.length) continue;
    const k = j * W + i;
    for (let b = 0; b < n; b++) for (let a = 0; a < n; a++) {
      const x = (i + (a + .5) / n) / scale, y = (j + (b + .5) / n) / scale;
      for (const part of near) { const c = part.at(x, y); if (c) { rgb[k * 3] += c[0]; rgb[k * 3 + 1] += c[1]; rgb[k * 3 + 2] += c[2]; ink[k]++; break; } }
    }
  }
  for (let k = 0; k < ink.length; k++) { if (ink[k]) for (let c = 0; c < 3; c++) rgb[k * 3 + c] /= ink[k]; ink[k] /= n * n; }
  // The shadow it throws on the wall, down and to the right. A piece `fed` by the line above has that pipe's shadow from its first row.
  let shade = new Float32Array(W * HH);
  if (!noShadow) {
    const sx = Math.round(4.5 * scale), sy = tall ? 0 : Math.round(7 * scale), wide = Math.round(2.4 * scale);
    for (let j = 0; j < HH; j++) for (let i = 0; i < W; i++) shade[j * W + i] = ink[clamp(j - sy, 0, HH - 1) * W + clamp(i - sx, 0, W - 1)] * (i >= sx && (tall || fed || j >= sy) ? 1 : 0);
    for (let pass = 0; pass < 3; pass++) for (const [dx, dy] of [[1, 0], [0, 1]]) {
      const out = new Float32Array(W * HH);
      for (let j = 0; j < HH; j++) for (let i = 0; i < W; i++) { let s = 0; for (let q = -wide; q <= wide; q += 1) { const x = clamp(i + dx * q, 0, W - 1), y = clamp(j + dy * q, 0, HH - 1); s += shade[y * W + x]; } out[j * W + i] = s / (2 * wide + 1); }
      shade = out;
    }
  }
  const px = Buffer.alloc((W * 4 + 1) * HH);
  for (let j = 0; j < HH; j++) for (let i = 0; i < W; i++) {
    const k = j * W + i, at = j * (W * 4 + 1) + 1 + i * 4, under = shade[k] * .62 * (1 - ink[k]), a = ink[k] + under;
    for (let c = 0; c < 3; c++) px[at + c] = a ? Math.round((rgb[k * 3 + c] * ink[k] + DARK[c] * under) / a) : DARK[c];
    px[at + 3] = Math.round(a * 255);
  }
  return png(W, HH, px);
}
function png(w, h, raw) {
  const table = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = table[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (name, data) => { const body = Buffer.concat([Buffer.from(name), data]), out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

const here = new URL("./copper/", import.meta.url).pathname, asked = process.argv.slice(2);
mkdirSync(here, { recursive: true });
const packed = {};
for (const name of asked.length ? asked : [...Object.keys(PIECES), "wall"]) {
  const piece = name === "wall" ? { w: 200, h: 300 } : PIECES[name]();
  writeFileSync(`${here}${name}.png`, name === "wall" ? wall(piece.w, piece.h) : print(piece));
  if (asked.length) continue;
  const how = name === "wall" ? ["-lossless", "-m", "6"] : ["-q", "55", "-alpha_q", "60", "-m", "6", "-sharp_yuv"];
  execFileSync("cwebp", ["-quiet", ...how, `${here}${name}.png`, "-o", `${here}${name}.webp`]);
  packed[name] = readFileSync(`${here}${name}.webp`).toString("base64");
  console.log(name.padEnd(10), `${piece.w}x${piece.h}`, `${(packed[name].length * .75 / 1024).toFixed(1)} KB`);
}
if (!asked.length) {
  writeFileSync(new URL("../src/art.ts", import.meta.url), `/**
 * The copper plumbing on the pages, as WebP, drawn and packed by assets/copper.mjs (don't edit it here). Served from /art/.
 */
const ART: Record<string, string> = {
${Object.entries(packed).map(([k, v]) => `  "${k}":\n    "${v}",`).join("\n")}
};

export const ART_NAMES = Object.keys(ART);

/** Changes when any picture does, and goes in their addresses, so a redrawn one never sits beside yesterday's. */
export const ART_VERSION = "${createHash("sha256").update(JSON.stringify(packed)).digest("hex").slice(0, 8)}";

export function artBytes(name: string): ArrayBuffer {
  return Uint8Array.from(atob(ART[name]), (ch) => ch.charCodeAt(0)).buffer;
}
`);
}
