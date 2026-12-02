# Azhar Amir Kimanje Â· Portfolio

Static site served by GitHub Pages at https://kimanjea.github.io/azhar/. No build step.

| Path | What it is |
|---|---|
| `index.html` | Home: positioning, shipped apps, current roles, research, publications, recognition |
| `research.html` | R&D projects, publications, research interests, organizations |
| `work.html` | Shipped apps (App Store, Meta Quest Store, Microsoft Store) and the splat gallery (every 4DGS clip and 3DGS splat) |
| `past.html` | Past projects: Youthforce XR Lounge, security digital twins, SPU GradPro, Wanderus, The XR Museum, Prebrief |
| `experience.html` | Every role grouped by organization, leadership, entrepreneurship, volunteering |
| `recognition.html` | Awards, grants, scholarships, certificates |
| `about.html` | Story, education, skills, languages |
| `styles/site.css` | Design tokens and all styles (light and dark follow the system setting) |
| `scripts/site.js` | Nav, mobile menu, copy email, scroll reveals. Pages work without it. |
| `img/` | Optimized images (`work/` screenshots, `logos/`, `portrait.jpg`, `og.jpg` share image) |
| `Azhar-Amir-Kimanje-Resume.pdf` | One-page resume (main download on Home and About) |
| `Azhar-Amir-Kimanje-CV.pdf` | Full CV (Experience page and contact section) |
| `4dgs/` | The splat player (`player.js`, `player.css`, used by both categories), the 4DGS AR page and one folder per clip |
| `3dgs/` | 3DGS category: `ar.html?s=<name>` (one AR page for all), and one folder per splat: `<name>.sog` (web), `<name>.usdz` (download), `scene.json`, `poster.jpg`, `ar-qr.svg`, `usdz-qr.svg`, `card.html` |
| `_legacy/` | The previous Bootstrap site and full-size original images. Not published (GitHub Pages skips `_` folders). |

The navigation and contact footer are repeated in every page. When you add a page or change a nav link, update all seven files.

## Adding a 3DGS

1. Export it from a finished SplatPipe 3D job (uses your hand crop, `edits/edited.ply`, when there is one):
   `python web3d.py <job folder> <name> <this repo> --title "..."` (SplatPipe folder; needs `usd-core>=26.3`, `segno`, `numpy`, `pillow`).
   This writes `3dgs/<name>/` with the web splat, the USDZ (OpenUSD Gaussian splat), both QR codes and `card.html`.
2. That's it for the page: the exporter adds the splat to `3dgs/index.json`, and the gallery on `work.html` shows every item in `4dgs/index.json` and `3dgs/index.json`, one splat at a time. After changing `4dgs/player.js` or `player.css`, bump the `?v=` on their links in every page that loads them. Add `--credit "<html>"` for the footage credit.
3. Keep every file under 100 MB (GitHub's limit): the exporter lowers the USDZ's colour detail (`--sh 1`) to fit.
