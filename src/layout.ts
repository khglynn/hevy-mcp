/** The frame every page is drawn in: head, link-preview tags, and the one stylesheet. */
import { html, raw } from "hono/html";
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

/**
 * The look of signing in with Hevy: hot pink, near-black, and copper pipe down the
 * wall, after the MCP page on the operator's own workout site. Laid over the
 * sheet below, so the bones (sizes, focus, forms) are shared. Nothing is said by
 * colour alone: what's chosen has the browser's own mark and a heavier frame.
 */
const COPPER = "#1c0408 0 6%, #7c2a10 7%, #d2682f 24%, #ffc79c 36%, #ffe3cb 40%, #ffc79c 44%, #d2682f 60%, #7c2a10 88%, #1c0408 94%";
const PIPES = `
  :root { --iron: #ff2f8e; --plate: #ffc79c; --plate-2: #ffc79c; --edge: #1c0408; --chalk: #1c0408; --ash: #1c0408; --tape: #1c0408; --tape-ink: #fff; --fault: #1c0408; color-scheme: light; }
  body { background: #ff2f8e; font-weight: 500; }
  main { position: relative; padding: 34px 20px 64px 62px; max-width: 620px; min-height: 100vh; }
  main::before { content: ""; position: absolute; left: 16px; top: 0; bottom: 0; width: 26px; background: linear-gradient(90deg, ${COPPER}); }
  main::after { content: ""; position: absolute; left: 10px; top: 0; bottom: 0; width: 38px; background: linear-gradient(90deg, ${COPPER}); -webkit-mask: linear-gradient(transparent 74px, #000 74px 82px, transparent 82px 85px, #000 85px 93px, transparent 93px) 0 0 / 100% 236px; mask: linear-gradient(transparent 74px, #000 74px 82px, transparent 82px 85px, #000 85px 93px, transparent 93px) 0 0 / 100% 236px; }
  h1 { font-style: italic; font-weight: 900; font-size: clamp(46px, 14vw, 76px); line-height: .88; margin: 0 0 16px; }
  .lede { font-family: "Barlow Condensed", sans-serif; font-style: italic; font-weight: 900; font-size: clamp(24px, 6.8vw, 31px); line-height: 1.04; max-width: 22em; }
  a, a:hover { color: #1c0408; text-decoration-color: #1c0408; text-decoration-thickness: 2px; }
  legend, label { color: #1c0408; }
  legend { font-style: italic; font-weight: 900; font-size: 25px; letter-spacing: 0; line-height: 1; margin-bottom: 10px; }
  fieldset { margin-top: 26px; min-width: 0; }
  .opt { background: linear-gradient(170deg, #ffe3cb, #ffc79c 40%, #f0a878); color: #1c0408; border: 2px solid #1c0408; border-radius: 12px; padding: 14px; margin-bottom: 10px; font-weight: 700; font-size: 18px; }
  .opt:has(input:checked) { box-shadow: 0 0 0 3px #1c0408; border-color: #1c0408; }
  .opt small { color: #1c0408; font-size: 15px; font-weight: 500; line-height: 1.38; margin-top: 3px; }
  .opt input { accent-color: #1c0408; width: 20px; height: 20px; margin: 2px 0 0; }
  .opt input:focus-visible { outline: 3px solid #1c0408; outline-offset: 2px; }
  .btn.wide { min-height: 66px; border: 3px solid #1c0408; border-radius: 40px; background: linear-gradient(#ffd9bb, #ffb27c 12%, #e8622a 34%, #d9531f 70%, #ffb27c 96%); color: #1c0408; font-style: italic; font-weight: 900; font-size: 27px; letter-spacing: 0; box-shadow: 0 4px 0 #1c0408; }
  .btn.wide:hover { color: #1c0408; }
  .btn.wide:active { transform: translateY(3px); box-shadow: 0 1px 0 #1c0408; }
  .btn:focus-visible, a:focus-visible, summary:focus-visible, input:focus-visible { outline: 4px solid #1c0408; outline-offset: 3px; }
  .after { margin-top: 20px; font-size: 16px; }
  .fine { color: #1c0408; font-size: 16px; }
  input[type=text] { background: #fff4ea; color: #1c0408; border: 2px solid #1c0408; border-radius: 10px; font-size: 24px; padding: 14px; }
  details { margin-top: 22px; }
  summary { cursor: pointer; min-height: 48px; display: flex; align-items: center; justify-content: space-between; gap: 12px; list-style: none; font-family: "Barlow Condensed", sans-serif; font-style: italic; font-weight: 900; font-size: 23px; line-height: 1; text-transform: uppercase; }
  summary::-webkit-details-marker { display: none; }
  summary::after { content: "+"; font-style: normal; font-size: 34px; }
  details[open] summary::after { content: "\\2013"; }
  .other { margin-top: 6px; }
  .other a { display: inline-flex; align-items: center; min-height: 48px; font-weight: 600; }
  .banner { border-width: 2px; border-radius: 12px; font-weight: 600; font-size: 16px; }
  .banner.err { background: #fff4ea; color: #1c0408; border-color: #1c0408; margin: 0 0 18px; }
  .number { font-family: "Barlow Condensed", sans-serif; font-weight: 900; font-size: clamp(76px, 24vw, 130px); line-height: 1; margin: 22px 0; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .strip { border-top: 2px solid #1c0408; margin-top: 26px; }
  .strip p, .tip, .tip a { color: #1c0408; font-size: 15px; }
  .stamp { color: #1c0408; font-style: italic; font-weight: 900; font-size: clamp(56px, 17vw, 110px); }
  @media (max-width: 340px) { main { padding-left: 52px; padding-right: 14px; } }
`;

export const layout = (body: unknown, title: string, page: string, share?: ShareMeta, skin?: "pipes") => html`<!doctype html>
  <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <meta name="theme-color" content="${skin ? "#ff2f8e" : "#0b0d11"}" />
      <title>${title}</title>
      <link rel="icon" href="/favicon.png" type="image/png" sizes="${FAVICON_SIZE}x${FAVICON_SIZE}" />
      <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
      ${share ? shareTags(title, share) : ""}
      <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
      <link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:${skin ? "ital,wght@0,700;0,800;0,900;1,900" : "wght@700;800"}&family=Barlow:wght@400;500;600${skin ? ";700" : ""}&display=swap" />
      <style>
        :root {
          --iron: #0b0d11; --plate: #14181e; --plate-2: #1b2028; --edge: #262d36;
          --chalk: #f3efe6; --ash: #8d96a1; --tape: #ff7a1a; --tape-ink: #1a0f05;
          --lift: #43d17a; --fault: #ff5f5f;
          color-scheme: dark;
        }
        * { box-sizing: border-box; }
        html { background: var(--iron); }
        body { margin: 0; background: var(--iron); color: var(--chalk); font-family: "Barlow", "Helvetica Neue", Arial, sans-serif; font-size: 17px; line-height: 1.5; -webkit-font-smoothing: antialiased; }
        main { max-width: 640px; margin: 0 auto; padding: 56px 22px 72px; }
        .eyebrow { display: inline-flex; align-items: center; gap: 10px; font-family: "Barlow Condensed", "Arial Narrow", sans-serif; font-weight: 700; font-size: 15px; letter-spacing: .14em; text-transform: uppercase; color: var(--tape); }
        .eyebrow::before { content: ""; width: 26px; height: 3px; background: var(--tape); }
        h1 { font-family: "Barlow Condensed", "Arial Narrow", sans-serif; font-weight: 800; font-size: clamp(44px, 9vw, 68px); line-height: .95; letter-spacing: -.01em; text-transform: uppercase; margin: 14px 0 18px; text-wrap: balance; }
        h2 { font-family: "Barlow Condensed", "Arial Narrow", sans-serif; font-weight: 700; font-size: 26px; line-height: 1.05; letter-spacing: .01em; text-transform: uppercase; margin: 0 0 6px; }
        p { margin: 0 0 12px; max-width: 58ch; }
        .lede { font-size: 19px; color: var(--chalk); max-width: 46ch; }
        .fine { color: var(--ash); font-size: 15px; }
        a { color: var(--chalk); text-decoration-color: var(--tape); text-underline-offset: 3px; }
        a:hover { color: var(--tape); }
        b { font-weight: 600; }

        .pre { display: flex; gap: 12px; align-items: baseline; margin: 30px 0 0; padding: 14px 16px; border: 1px solid var(--edge); border-radius: 6px; background: var(--plate); }
        .pre .k { font-family: "Barlow Condensed", sans-serif; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--tape); font-size: 15px; white-space: nowrap; }
        .pre p { margin: 0; }

        /* the barbell rail: three plates for three real steps */
        .rail { list-style: none; margin: 34px 0 0; padding: 0; position: relative; }
        .rail::before { content: ""; position: absolute; left: 25px; top: 24px; bottom: 24px; width: 4px; background: var(--edge); border-radius: 2px; }
        .step { position: relative; display: grid; grid-template-columns: 54px 1fr; gap: 18px; padding: 0 0 34px; }
        .step:last-child { padding-bottom: 0; }
        .plate { width: 54px; height: 54px; border-radius: 50%; background: var(--plate-2); border: 4px solid var(--tape); box-shadow: inset 0 0 0 4px var(--iron); display: grid; place-items: center; font-family: "Barlow Condensed", sans-serif; font-weight: 800; font-size: 24px; color: var(--chalk); position: relative; z-index: 1; }
        .step .body { padding-top: 8px; }

        .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; padding: 13px 20px; border-radius: 6px; border: 0; background: var(--tape); color: var(--tape-ink); font-family: "Barlow Condensed", sans-serif; font-weight: 800; font-size: 19px; letter-spacing: .06em; text-transform: uppercase; text-decoration: none; cursor: pointer; }
        .btn:hover { filter: brightness(1.08); }
        .btn:focus-visible, input:focus-visible, .copy:focus-visible { outline: 3px solid var(--tape); outline-offset: 2px; }
        .btn.ghost { background: transparent; color: var(--chalk); box-shadow: inset 0 0 0 2px var(--edge); }
        .btn.ghost:hover { box-shadow: inset 0 0 0 2px var(--tape); color: var(--tape); }
        .btn.wide { width: 100%; padding: 16px; font-size: 22px; margin-top: 20px; }
        .btn[disabled] { opacity: .6; cursor: default; }

        .url { display: flex; gap: 8px; align-items: stretch; margin: 12px 0 10px; }
        .url code { flex: 1; background: var(--iron); border: 1px solid var(--edge); border-radius: 6px; padding: 12px 14px; font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 16px; overflow-x: auto; white-space: nowrap; color: var(--chalk); }
        .copy { background: var(--plate-2); border: 1px solid var(--edge); color: var(--chalk); border-radius: 6px; padding: 0 16px; cursor: pointer; font-family: "Barlow Condensed", sans-serif; font-weight: 700; font-size: 17px; letter-spacing: .06em; text-transform: uppercase; }
        .copy:hover { border-color: var(--tape); color: var(--tape); }

        label { display: block; font-family: "Barlow Condensed", sans-serif; font-weight: 700; font-size: 18px; letter-spacing: .06em; text-transform: uppercase; color: var(--ash); margin: 22px 0 8px; }
        .field { position: relative; }
        input[type=text], input[type=password] { width: 100%; padding: 14px 76px 14px 14px; border-radius: 6px; border: 1px solid var(--edge); background: var(--iron); color: var(--chalk); font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 17px; }
        input[type=text]:focus, input[type=password]:focus { border-color: var(--tape); outline: none; }
        .toggle { position: absolute; right: 8px; top: 50%; transform: translateY(-50%); background: transparent; border: 0; color: var(--ash); font-family: "Barlow Condensed", sans-serif; font-weight: 700; font-size: 15px; letter-spacing: .06em; text-transform: uppercase; cursor: pointer; padding: 6px 8px; border-radius: 4px; }
        .toggle:hover { color: var(--chalk); background: var(--plate-2); }

        fieldset { border: 0; padding: 0; margin: 22px 0 0; }
        legend { font-family: "Barlow Condensed", sans-serif; font-weight: 700; font-size: 18px; letter-spacing: .06em; text-transform: uppercase; color: var(--ash); padding: 0; margin-bottom: 8px; }
        .opt { display: grid; grid-template-columns: 22px 1fr; gap: 12px; align-items: start; background: var(--plate); border: 1px solid var(--edge); border-radius: 6px; padding: 12px 14px; margin: 0 0 8px; cursor: pointer; font-family: "Barlow", sans-serif; font-size: 16px; letter-spacing: 0; text-transform: none; color: var(--chalk); }
        .opt:has(input:checked) { border-color: var(--tape); }
        .opt input { margin: 3px 0 0; accent-color: var(--tape); }
        .opt small { display: block; color: var(--ash); font-size: 14px; margin-top: 2px; }

        .banner { border-radius: 6px; padding: 12px 14px; font-size: 15px; margin: 18px 0 0; border: 1px solid; }
        .banner.ok { border-color: var(--lift); color: var(--lift); background: rgba(67,209,122,.08); }
        .banner.err { border-color: var(--fault); color: #ffb3b3; background: rgba(255,95,95,.08); }
        .banner.note { border-color: var(--edge); color: var(--chalk); background: var(--plate); }
        #mobile { display: none; }

        .strip { margin-top: 44px; padding-top: 20px; border-top: 1px solid var(--edge); }
        .strip p { color: var(--ash); font-size: 15px; max-width: none; }
        .strip a { white-space: nowrap; }
        sup a { text-decoration: none; color: var(--tape); font-weight: 700; }
        .preview { margin: 0 0 18px; }
        .tip { margin-top: 8px; color: var(--ash); font-size: 15px; }
        .tip a { color: var(--ash); text-decoration: underline; text-decoration-color: var(--edge); text-decoration-thickness: 1px; text-underline-offset: 3px; }
        .tip a:hover { color: var(--tape); text-decoration-color: var(--tape); }
        table { width: 100%; border-collapse: collapse; font-size: 15px; }
        th { font-family: "Barlow Condensed", sans-serif; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--ash); font-size: 15px; }
        th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--edge); vertical-align: top; }
        .small { font-size: 13px; color: var(--ash); font-family: ui-monospace, Menlo, monospace; }
        .stamp { font-family: "Barlow Condensed", sans-serif; font-weight: 800; font-size: clamp(64px, 14vw, 110px); line-height: .9; text-transform: uppercase; color: var(--tape); margin: 0 0 8px; }
        @media (prefers-reduced-motion: no-preference) { .btn, .copy, .opt { transition: filter .15s, border-color .15s, color .15s, box-shadow .15s; } }
        @media (max-width: 480px) { main { padding: 36px 16px 56px; } .step { grid-template-columns: 46px 1fr; gap: 14px; } .plate { width: 46px; height: 46px; font-size: 21px; } .rail::before { left: 21px; } }
      </style>
      ${skin ? raw(`<style>${PIPES}</style>`) : ""}
    </head>
    <body>
      <main data-page="${page}">${body}</main>
    </body>
  </html>`;
