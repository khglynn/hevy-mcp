/**
 * The frame every page is drawn in: head, link-preview tags, and the one stylesheet.
 *
 * Look: copper plumbing on hot pink, after the MCP page on lift.kevinhg.com. The word HEVY is made of pipe, and one line
 * runs out of it, past what there is to fill in or do, and into the Connect key. On the start page the three steps are
 * plumbed into the same line. When Connect is pressed the pressure goes down it. A page that says something went wrong is a
 * dial on the end of a pipe: full when there were too many tries, empty when the line is dead.
 *
 * The pipework is drawn, not photographed: assets/copper.mjs makes it, src/art.ts holds it. It is decoration, so it is hidden
 * from screen readers, except the word, which is the word. Everything you can press or fill in is plain HTML and CSS.
 * The wall behind it all is two pinks in a few very large soft shapes, and nothing ruled: no line ever runs under a word.
 * Near-black is 5.6:1 on the lit pink and 4.7:1 on the deep one, so don't go deeper. Nothing is said by colour alone.
 */
import { html, raw } from "hono/html";
import { ART_VERSION } from "./art";
import { FAVICON_SIZE } from "./favicon";
import { OG_HEIGHT, OG_WIDTH } from "./og-image";

/** Link-preview tags for pages people paste into chats. The image URL must be absolute, so the origin is required. */
export interface ShareMeta {
  origin: string;
  description: string;
}

const shareTags = (title: string, share: ShareMeta) => html`<meta property="og:type" content="website" />
      <meta property="og:site_name" content="${new URL(share.origin).host}" />
      <meta property="og:title" content="${title}" />
      <meta property="og:description" content="${share.description}" />
      <meta property="og:image" content="${share.origin}/og.png" />
      <meta property="og:image:width" content="${OG_WIDTH}" />
      <meta property="og:image:height" content="${OG_HEIGHT}" />
      <meta property="og:image:alt" content="${title}" />
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="description" content="${share.description}" />`;

/** Where a picture is. The version changes when any of them is redrawn. */
const art = (name: string) => `/art/${name}.webp?v=${ART_VERSION}`;

/** "Connect HEVY to …", with the middle word in pipe. */
export const connectTitle = (to: string) => html`<h1 class="sign"><span>Connect</span>
        <picture><source media="(min-width: 1100px)" srcset="${art("hevy-wide")}" width="624" height="250" /><img src="${art("hevy")}" width="384" height="280" alt="Hevy" fetchpriority="high" /></picture>
        <span>to ${to}.</span></h1>`;

/** The last words of a link and the arrow off to another site, which never wraps away from it. Drawn, because the typeface has no such arrow and the system's is a hairline. */
export const out = (words: string) => html`<span class="keep">${words}<svg class="out" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 1H15v11.5h-3.4V6.8L3.6 14.8 1.2 12.4 9.2 4.4H3.5Z" /></svg></span>`;

/** The arrows inside a sentence, drawn over the character: it is still what's read out and copied. */
export const to = html`&nbsp;<span class="to">→</span>`;
export const back = html`<span class="to back">←</span>`;
/** The same for a sentence that arrives as plain text. */
export const withArrows = (text: string) => text.split(" →").map((part, i) => html`${i ? to : ""}${part}`);

/** A step's number, in pipe. If the picture doesn't come, the number does. */
export const plate = (n: 1 | 2 | 3) => html`<span class="plate"><img src="${art(`n${n}`)}" width="${n === 1 ? 96 : 112}" height="156" alt="${n}" /></span>`;

/** The line down the page. The <b> is the pressure in it, seen only when it moves. */
export const line = html`<i class="line" aria-hidden="true"><b></b></i>`;

/** A dial on the end of a pipe, for the pages that say something stopped. */
export const dial = (reads: "full" | "empty") => html`<div class="dial ${reads}" aria-hidden="true"><svg viewBox="-58 -58 116 116" width="116" height="116"><path d="M-6 12 -1.2 -41H1.2L6 12Z" /><circle r="9" /><circle r="3" fill="#ffc79c" /></svg></div>`;

const DISPLAY = `"Barlow Condensed", "Arial Narrow", "Helvetica Neue", Arial, sans-serif`;
const MONO = `ui-monospace, "SF Mono", Menlo, monospace`;
const ARROW = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M8.6 1.6 15 8l-6.4 6.4-2.3-2.3 2.4-2.4H1V6.3h7.7L6.3 3.9Z'/%3E%3C/svg%3E")`;
const css = `
:root { --pink: #ff2f8e; --ink: #1c0408; --pale: #ffc79c; --light: #fff1e4; --rust: #802c12; --shade: rgba(28, 4, 8, .42); color-scheme: light; }
* { box-sizing: border-box; }
html { background: var(--pink) url(/art/wall.webp) 50% -120px / max(100%, 940px) auto; -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body { margin: 0; color: var(--ink); font: 700 17px/1.32 "Barlow", "Helvetica Neue", Arial, sans-serif; -webkit-font-smoothing: antialiased; }
p { margin: 0 0 12px; max-width: 58ch; }
/* All text on the pink is bold, as Lift's is, so what leads or stands out in it changes its letters instead */
b { font: italic 900 1.13em/1 ${DISPLAY}; }
.lede b { font: inherit; }
a { color: inherit; text-decoration-thickness: 2px; text-underline-offset: 3px; }
a:hover { text-decoration-thickness: 3px; }
h1, h2, .lede, .k, label, legend, .btn, .copy, .toggle, .eyebrow, th { font-family: ${DISPLAY}; font-style: italic; font-weight: 900; letter-spacing: -.005em; line-height: .95; }
h1, h2, label, legend, .btn, .copy, .toggle, .k { text-transform: uppercase; }
h1 { margin: 0; font-size: clamp(50px, 15vw, 68px); line-height: .88; letter-spacing: -.015em; text-wrap: balance; }
h2 { margin: 0 0 8px; font-size: 29px; text-wrap: balance; }
.lede { font-size: 25px; line-height: 1.06; max-width: 24em; margin: 0; text-wrap: pretty; }
.fine { font-size: 15.5px; line-height: 1.32; }
:focus-visible { outline: 4px solid var(--ink); outline-offset: 4px; border-radius: 4px; }
/* in a sentence, a ring that keeps off the lines above and below */
p a:focus-visible { outline-width: 3px; outline-offset: 0; }

/* The page: a gutter for the line, then the words. --p is one px of the drawn word, which is as wide as a phone */
main { --p: calc(min(100vw - 32px, 410px) / 358); --g: 70px; position: relative; display: grid; grid-template-columns: var(--g) minmax(0, 1fr); align-content: start; max-width: 540px; min-height: 100vh; min-height: 100dvh; margin: 0 auto; padding-right: 16px; }
main > * { grid-column: 2; min-width: 0; }
main > h1 { grid-row: 1; padding-top: 34px; }
.say { grid-row: 2; padding-top: 16px; }
.run { grid-row: 3; }
main > .strip { grid-row: 4; }
main > .strip, .words { padding-bottom: 60px; }

.sign { grid-column: 1 / -1 !important; position: relative; z-index: 1; padding: calc(17 * var(--p)) 0 0 var(--g) !important; font-size: calc(60 * var(--p)); pointer-events: none; }
.sign span { display: block; }
.sign img { position: absolute; left: calc(28px - 26 * var(--p)); top: 0; width: calc(384 * var(--p)); height: auto; line-height: calc(236 * var(--p)); text-indent: 34px; /* the last two only matter if it never comes */ }
.sign span:last-child { margin-top: calc(182 * var(--p)); }

.line { grid-column: 1; grid-row: 1 / 5; position: relative; width: 100px; pointer-events: none; overflow: hidden; }
.sign ~ .line { margin-top: calc(252 * var(--p)); }
.line::before, .line::after, .line b { content: ""; position: absolute; inset: 0; }
.line::before { background: url(/art/line.webp) -4px 0 / 72px 120px repeat-y; }
.line::after { background: url(/art/strap.webp) -4px 50% / 72px 232px no-repeat space; }
.line b { background: url(/art/slug.webp) -4px 0 / 72px 120px no-repeat; transform: translateY(-120px); }
/* Where it ends in a key, it turns the corner and goes in */
.line:has(~ .joined)::before, .line:has(~ .joined) b { bottom: 80px; }
.line:has(~ .joined)::after { padding-bottom: 76px; background: url(/art/bend.webp) -4px 100% / 104px 80px no-repeat border-box, url(/art/strap.webp) -4px 50% / 72px 232px no-repeat space content-box; }
.line:has(~ .joined) { grid-row-end: 4; }
@media (prefers-reduced-motion: no-preference) {
  .line b { animation: rush .9s .7s cubic-bezier(.4, .1, .7, 1) 2; }
  .line:has(~ form #submit:disabled:not(.off)) b { animation: rush .8s linear infinite; }
}
@keyframes rush { to { transform: translateY(100%); } }

/* The key: a rim of polished copper round a hot plate */
.btn { position: relative; display: inline-flex; align-items: center; justify-content: center; gap: .3em; min-height: 54px; margin: 8px 0 10px 2px; padding: 5px 24px; border: 6px solid transparent; border-radius: 40px; color: var(--ink); font-size: 24px; line-height: 1; text-decoration: none; cursor: pointer;
  background: linear-gradient(#ffc39a, #f78e50 9%, #ee6c2c 32%, #ec6829 74%, #c44f1c) padding-box, linear-gradient(#fff6ec, #ffc79c 26%, #c9602f 47%, #ffd9ba 56%, #ffc79c 76%, #8c3514) border-box;
  box-shadow: inset 0 0 0 1.5px var(--ink), 0 0 0 2px var(--ink), 5px 9px 9px 2px var(--shade); }
.btn.wide { display: flex; width: calc(100% - 4px); min-height: 64px; margin: 24px 2px 2px; font-size: 32px; }
.btn:focus-visible { outline-offset: 5px; border-radius: 40px; }
.btn:not([disabled]):hover { filter: brightness(1.07) saturate(1.05); }
.btn:active, .btn[disabled]:not(.off) { background: linear-gradient(#b8481a, #e2611f 16%, #ea6a2c) padding-box, linear-gradient(#fff6ec, #ffc79c 26%, #c9602f 47%, #ffd9ba 56%, #ffc79c 76%, #8c3514) border-box; box-shadow: inset 0 0 0 1.5px var(--ink), 0 0 0 2px var(--ink), 2px 4px 5px 1px var(--shade); }
.btn[disabled] { cursor: default; }
.btn.wide[disabled]:not(.off) { font-size: clamp(20px, 6.8vw, 28px); white-space: nowrap; }
.text-btn { display: inline-block; margin: 0 0 8px; padding: 9px 0; font: italic 900 clamp(17px, 4.9vw, 22px)/1.25 ${DISPLAY}; text-transform: uppercase; text-decoration-thickness: 3px; text-underline-offset: 5px; }
.text-btn:focus-visible { outline-offset: 0; }
.text-btn:hover { text-decoration-thickness: 5px; }

/* Plates: pale copper against the wall */
.pre, .url, .opt, .banner.ok { background: linear-gradient(168deg, #ffd9ba, var(--pale) 34%); border: 2px solid var(--ink); border-radius: 9px; box-shadow: inset 1.5px 1.5px 0 #fff6ec, inset -2px -3px 0 #c4683c, 5px 8px 9px var(--shade); }
.pre, .url, .opt:has(input:checked) { background-image: url(/art/bolt.webp), url(/art/bolt.webp), linear-gradient(168deg, #ffd9ba, var(--pale) 34%); background-size: 16px 16px, 16px 16px, auto; background-position: right 5px top 5px, right 5px bottom 6px, 0 0; background-repeat: no-repeat; }
.pre { margin: 20px 0 0; padding: 13px 28px 14px 16px; }
.pre .k { display: block; font-size: 21px; margin-bottom: 4px; }
.pre p { margin: 0; font-weight: 500; line-height: 1.36; }
.pre p + p { margin-top: 6px; }

/* Said by the page itself. What went wrong is the one dark plate */
.banner { margin: 18px 0 0; padding: 12px 15px; border: 2px solid var(--ink); border-radius: 9px; font-size: 16px; line-height: 1.32; }
.banner.err { background: var(--ink); color: #ffe3cb; box-shadow: 5px 8px 9px var(--shade); }
#mobile { display: none; }

/* The form */
form.run { display: flex; flex-direction: column; padding: 0; }
form.run > .btn { flex: none; }
label, legend { display: block; padding: 0; margin: 26px 0 9px; font-size: 27px; }
legend { margin-top: 0; }
fieldset { min-width: 0; border: 0; padding: 0; margin: 20px 0 0; }
.field { position: relative; }
.field input { padding-right: 60px; }
input[type=text], input[type=password] { display: block; width: 100%; height: 56px; padding: 0 74px 0 14px; border: 3px solid var(--ink); border-radius: 9px; background: var(--light); color: var(--ink); font: 500 17px/1 ${MONO}; box-shadow: inset 3px 4px 0 rgba(28, 4, 8, .16); -webkit-appearance: none; appearance: none; }
/* The box that has to change is the one with the heavy edge */
input[aria-invalid] { border-width: 7px; padding-left: 10px; }
input:placeholder-shown { text-overflow: ellipsis; }
.field input:placeholder-shown { padding-right: 46px; }
/* the whole shape of a key, where there's room for it */
input::placeholder { color: #7a4238; opacity: 1; font-size: clamp(10px, 2.8vw, 17px); letter-spacing: -.1em; }
input:is([type=text], [type=password]):focus-visible { outline-offset: 2px; border-radius: 9px; }
.toggle { position: absolute; right: 6px; top: 6px; height: 44px; padding: 0 9px; border: 0; background: none; color: var(--ink); font-size: 19px; cursor: pointer; text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 4px; }
.toggle:focus-visible { outline-offset: -4px; }
.opt { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 11px; margin: 0 0 12px; padding: 13px 28px 14px 13px; cursor: pointer; font: 700 19px/1.2 "Barlow", "Helvetica Neue", Arial, sans-serif; letter-spacing: 0; text-transform: none; }
.opt small { display: block; margin-top: 4px; font-size: 15px; font-weight: 500; line-height: 1.36; }
/* The one that's chosen is bolted down; the other is a plate with its holes empty */
.opt:not(:has(input:checked)) { background: radial-gradient(circle at calc(100% - 13px) 13px, var(--ink) 3.4px, transparent 4.2px), radial-gradient(circle at calc(100% - 13px) calc(100% - 14px), var(--ink) 3.4px, transparent 4.2px), #f3a57c; box-shadow: inset 1.5px 1.5px 0 #ffd0ae, inset -2px -2px 0 #b9623b; }
.opt input { -webkit-appearance: none; appearance: none; width: 24px; height: 24px; margin: 0; border: 3px solid var(--ink); border-radius: 50%; background: var(--light); cursor: pointer; }
.opt input:checked { background: radial-gradient(circle, var(--ink) 5px, var(--light) 6px); }
.opt input:focus-visible { outline: 0; }
.opt:has(input:focus-visible) { outline: 4px solid var(--ink); outline-offset: 4px; }

/* The three steps, plumbed into the line: the number, and one column of words beside it. Only what you press or copy is full width */
.rail { --n: 131px; --in: 64px; list-style: none; margin: 34px 0 0; padding: 0; }
.step { position: relative; min-height: calc(var(--n) + 30px); padding: 0 0 34px var(--in); }
.step:last-child { min-height: 0; padding-bottom: 0; }
.plate { position: absolute; left: calc(36px - var(--g)); top: -10px; pointer-events: none; font: italic 900 56px/1 ${DISPLAY}; }
.plate img { display: block; height: var(--n); width: auto; max-width: none; }
.step::before { content: ""; position: absolute; left: calc(-4px - var(--g)); bottom: 0; width: 72px; height: 48px; background: url(/art/strap.webp) center / 72px 232px no-repeat; }
.step:last-child::before { bottom: -46px; }
.line:has(~ .rail)::after { background: url(/art/strap.webp) -4px 0 / 72px 232px no-repeat; }
.step p { text-wrap: pretty; }
.step h2 { padding-top: 5px; margin: 0 0 7px; font-size: 30px; }
.step .btn, .step .url { margin-left: calc(2px - var(--in)); }
.step .btn { display: flex; margin-block: 16px; margin-right: 2px; }
.btn .out { margin-left: .45em; }
.step .url { margin-left: calc(0px - var(--in)); }

/* The address, stamped. It breaks at the <wbr> on a narrow phone; data-url holds it whole, for Copy and for the checks */
.url { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; margin: 12px 0 16px; padding: 2px 22px 2px 0; }
.url code { padding: 12px 0 12px 11px; font: 600 13.5px/1.35 ${MONO}; letter-spacing: -.055em; overflow-wrap: anywhere; }
@media (max-width: 350px) { .url { padding-right: 6px; background: linear-gradient(168deg, #ffd9ba, var(--pale) 34%); } .url code { font-size: 11px; } }
.copy { min-height: 44px; padding: 0 6px; border: 0; background: none; color: var(--ink); font-size: 22px; cursor: pointer; text-decoration: underline; text-decoration-thickness: 3px; text-underline-offset: 4px; }
.copy:hover, .toggle:hover { text-decoration-thickness: 4px; }

.strip { margin-top: 30px; font-size: 15.5px; }
.run > .strip { margin-top: 24px; }
.strip p { max-width: none; }
/* The mark is already high in the letters: raised again it floats into the line above */
sup { font-size: 1em; line-height: 0; vertical-align: baseline; }
sup a { text-decoration: none; padding: 14px; margin: -14px; }
/* a ring round something this small would cross the word it belongs to */
sup a:focus-visible { outline: 0; background: var(--ink) content-box; color: var(--pale); }
/* a link on a line of its own is a button to a thumb: 44px to tap, in the same place */
.alone { display: inline-block; padding: 11px 0; margin: -11px 0; }

.words { padding-top: 22px; }
.words h2 { margin-top: 30px; }
.words p { font-size: 16.5px; text-wrap: pretty; }
.out { width: .62em; height: .62em; margin-left: .22em; fill: currentColor; }
.keep { white-space: nowrap; }
.to { position: relative; }
@supports (mask-size: contain) or (-webkit-mask-size: contain) {
  .to { color: transparent; }
  .to::before { content: ""; position: absolute; inset: 0; background: var(--now, var(--ink)); -webkit-mask: ${ARROW} 50% 54% / .88em .88em no-repeat; mask: ${ARROW} 50% 54% / .88em .88em no-repeat; }
  .back::before { transform: scaleX(-1); }
  .err { --now: #ffe3cb; }
}

/* Something stopped: a dial on the end of a pipe */
main:has(> .dial) { display: block; max-width: 560px; padding: 0 20px 56px; }
main:has(> .dial) > *, main[data-page=admin] > * { padding-left: 0; padding-right: 0; }
.dial { position: relative; width: 150px; height: 226px; margin: 0 0 18px -8px; }
.dial::before, .dial::after { content: ""; position: absolute; inset: 0 0 170px; background: url(/art/line.webp) 34px 100% / 72px 120px repeat-y; }
.dial::after { top: auto; bottom: 0; height: 170px; background: url(/art/dial.webp) 0 0 / 150px 170px no-repeat; }
.dial svg { position: absolute; z-index: 1; left: 8px; bottom: 20px; fill: var(--ink); overflow: visible; }
.dial path { transform: rotate(-133deg); }
.dial.full path { transform: rotate(118deg); }
main:has(> .dial) h1 { padding-top: 0; margin-bottom: 16px; }
main:has(> .dial) p { font-size: 19px; line-height: 1.32; }
@media (prefers-reduced-motion: no-preference) { .dial.full path { animation: fill 1.1s .25s cubic-bezier(.3, 1.5, .5, 1) backwards; } }
@keyframes fill { from { transform: rotate(-133deg); } }

/* The owner's own pages */
.eyebrow { font-size: 20px; padding-top: 34px; }
.eyebrow + h1 { padding-top: 6px; }
main[data-page=admin] { display: block; max-width: 1080px; padding: 0 20px 56px; }
main[data-page=admin] .fine { margin-top: 14px; max-width: 80ch; }
table { width: 100%; border-collapse: collapse; font-size: 15px; }
th { font-size: 20px; }
th, td { text-align: left; padding: 10px 10px 10px 0; border-bottom: 2px solid var(--ink); vertical-align: top; }
td .copy { font-size: 18px; }
.small { font: 500 13px/1.3 ${MONO}; white-space: nowrap; }

/* A computer: the word on the left, what to do on the right, and the line between them */
@media (min-width: 1100px) {
  main { --p: 1px; --g: 74px; --drop: 0px; grid-template-columns: 580px var(--g) minmax(0, 1fr); grid-template-rows: auto auto 1fr; max-width: 1200px; padding: 0 24px 0 0; }
  main > * { grid-column: 1; padding-left: 46px; padding-right: 48px; }
  h1, .sign { font-size: 88px; }
  main > h1 { padding-top: 58px; }
  .sign { grid-column: 1 !important; padding: 58px 0 0 46px !important; line-height: 78px; }
  .sign picture { display: block; height: 250px; margin: 14px 0 -2px; }
  .sign img { position: relative; left: -18px; width: 624px; max-width: none; }
  .sign span:last-child { margin-top: 0; }
  .say { padding-top: 22px; }
  .lede { font-size: 31px; }
  .line { grid-column: 2; grid-row: 1 / -1; padding: 0; }
  .sign ~ .line { margin-top: 400px; }
  main > .run { grid-column: 3; grid-row: 1 / -1; padding: 58px 0 0; }
  /* the first step has to be below the bend, or it is plumbed into nothing */
  main > .rail { padding: 186px 0 40px; }
  .step:last-child { min-height: 206px; }
  .step:last-child::before { bottom: 0; }
  .line:has(~ .rail)::after { background: none; }
  main > .run.words { padding-bottom: 60px; }
  main > .strip { grid-row: 3; }
  /* The form is as tall as what's beside it, with the slack shared between its parts; the small print goes under the key, and
     the preview's note beside that, where it can't stretch the form */
  .say { position: relative; }
  .preview { position: absolute; top: 100%; left: 46px; right: 48px; margin-top: 32px; }
  main:has(> form.run) { grid-template-rows: auto 1fr auto; min-height: 0; }
  main > form.run { grid-row: 1 / 3; }
  form.run > .banner, form.run > label:first-of-type { margin-top: 0; }
  form.run > .banner ~ label:first-of-type { margin-top: 24px; }
  form.run > .fine { margin-bottom: 30px; }
  form.run > fieldset { margin-top: auto; padding-bottom: 24px; }
  form.run > .btn { margin-top: auto; }
  .line:has(~ .joined) { grid-row: 1 / 3; }
  form.run ~ .strip { grid-column: 3; padding: 0 0 48px; margin-top: 32px; }
  .rail { margin: 0; }
  input::placeholder { letter-spacing: 0; }
  .rail { --n: 156px; --in: 98px; }
  .step { min-height: 206px; padding-bottom: 46px; }
  .step h2 { padding-top: 4px; margin-bottom: 8px; font-size: 38px; }
  .step .btn { display: inline-flex; margin-left: 2px; }
  .step .url { margin-left: 0; }
  .url code { font-size: 17px; }
  .words h2 { font-size: 34px; }
  .words p { font-size: 17px; }
  main:has(> .words) > h1 { position: sticky; top: 0; align-self: start; }
}
@media (min-width: 1100px) and (min-height: 820px) { main:has(> .sign ~ form) { padding-top: round(down, calc((100vh - 780px) / 2), 1px); } }
/* The short pages hang a third of the way down a big window, on a longer pipe */
@media (min-width: 1100px) {
  main:has(> .dial) { max-width: 900px; padding-left: 0; }
  .dial { height: calc(196px + max(30px, 20vh)); }
  main[data-page=admin-login] { --drop: max(0px, 24vh - 58px); }
  main[data-page=admin-login] .eyebrow, main[data-page=admin-login] > form.run { padding-top: calc(58px + var(--drop)); }
}
`;

const sheet = css.replace(/\/art\/([\w-]+)\.webp/g, (_, name) => art(name));

export const layout = (body: unknown, title: string, page: string, share?: ShareMeta) => html`<!doctype html>
  <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <meta name="theme-color" content="#ff2f8e" />
      <title>${title}</title>
      <link rel="icon" href="/favicon.png" type="image/png" sizes="${FAVICON_SIZE}x${FAVICON_SIZE}" />
      <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
      ${share ? shareTags(title, share) : ""}
      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
      <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:ital,wght@1,900&family=Barlow:wght@500;700&display=swap" />
      <style>${raw(sheet)}</style>
    </head>
    <body>
      <main data-page="${page}">${body}</main>
    </body>
  </html>`;
