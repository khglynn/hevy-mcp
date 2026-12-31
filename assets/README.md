# Brand assets

*Added 2026-09-02.* The images the Worker serves are embedded in the code as base64 (`src/og-image.ts`, `src/favicon.ts`) so the deploy stays a single file with no asset bucket. The HTML files here are their source of truth; the PNGs are what got rendered from them.

| Source | Rendered | Served at | Used for |
|---|---|---|---|
| `og-card.html` | `og-card.png` (1200x630) | `/og.png` | Link previews (iMessage, Slack, Twitter cards) via the `og:image` tag on the start, connect, and privacy pages |
| `icon.html` (Lift's eye, the same drawing as lift.kevinhg.com's favicon) | `icon-256.png` (256x256, see-through round the eye) | `/favicon.png`, `/favicon.ico` | Browser tab, the OAuth `logo_uri`, and the MCP server icon |
| `icon.html` | `icon-home-180.png` (180x180, see-through too) | `/apple-touch-icon.png` | iOS home screen |
| `copper.mjs` | WebP, straight into `src/art.ts` | `/art/<name>.webp` | The copper pipework on the pages |

## The pipework

`copper.mjs` draws it: pipes, bends, bolts, dials and the wall behind them worked out dot by dot in ink, so there is no stock texture and nothing to trace. `node assets/copper.mjs hevy` prints one piece to `assets/copper/hevy.png` to look at (not committed); `node assets/copper.mjs` draws every piece and rewrites `src/art.ts` (needs `cwebp`, about 20 seconds). `src/layout.ts` places the pieces by their size in px, so a change of size there is a change here too. Browsers keep a picture for a day, and every address carries `ART_VERSION`, which changes whenever a picture does, so a redrawn one shows at once.

`wall` is the odd one out: the two pinks behind everything, 200 dots wide and blown up. Lift's wall has fine ruled lines as well. They were left out here because these pages are mostly words, and the lines ran under them.

## Re-rendering the card and icons

Any headless browser works. With the Playwright CLI (the Playwright MCP's browser cannot open `file://` URLs, so serve the folder first):

```bash
cd assets && python3 -m http.server 8791 --bind 127.0.0.1 &
npx playwright screenshot --viewport-size=1200,630 --wait-for-timeout=2500 http://127.0.0.1:8791/og-card.html og-card.png
# The icons need a see-through background, which that command can't give, so they use the headless shell Playwright installs
# (~/.cache/ms-playwright on Linux, ~/Library/Caches/ms-playwright on a Mac):
<chrome-headless-shell> --default-background-color=00000000 --hide-scrollbars --window-size=256,256 --screenshot=icon-256.png http://127.0.0.1:8791/icon.html
<chrome-headless-shell> --default-background-color=00000000 --hide-scrollbars --window-size=180,180 --screenshot=icon-home-180.png http://127.0.0.1:8791/icon.html
kill %1
```

The card loads Barlow from Google Fonts, so give it the wait. Then embed the bytes:

```bash
python3 - <<'EOF'
import base64, re
for png, ts, name in [("assets/og-card.png", "src/og-image.ts", "OG_PNG_B64"), ("assets/icon-256.png", "src/favicon.ts", "FAVICON_PNG_B64"), ("assets/icon-home-180.png", "src/favicon.ts", "TOUCH_PNG_B64")]:
    b64 = base64.b64encode(open(png, "rb").read()).decode()
    src = open(ts).read()
    src = re.sub(rf'(export const {name} =\n  ")[^"]+(")', lambda m: m.group(1) + b64 + m.group(2), src)
    open(ts, "w").write(src)
EOF
```

Keep the card under about 100 KB; the whole Worker bundle ships on every request.

## What the connector card in Claude shows

Claude shows the parent domain's site icon, not anything this server declares (`AGENTS.md`, Icon). `logo_uri` (injected in `src/index.ts`) stays for hosts that read it.
