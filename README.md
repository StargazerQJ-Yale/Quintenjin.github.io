# Quinten Jin — personal site

Plain HTML, CSS, and JavaScript. No build step and no dependencies beyond Google Fonts.

| File | What it does |
| --- | --- |
| `index.html` | All page content. Edit text here. |
| `style.css` | Design tokens (colors and fonts at the top), layout, light/dark themes |
| `script.js` | Theme toggle, generated paper-cut rosettes, scroll reveal, nav highlighting |
| `papercut.js` | "Fold & cut" studio: canvas drawing mirrored through the dihedral group D<sub>n</sub> |
| `geometry.js` | Living graph-paper background: cursor lens, mouse-driven curves, click ripples, drag-to-draw Fourier epicycles |
| `bspline.js` | B-spline playground: draggable control points with Cox–de Boor basis functions |
| `recommend.js` | "For you" panel: effort-normalized engagement per `[data-rec]` part, EM-fitted interest mixture, skim penalty, MMR-diversified suggestions, plus cross-visitor trends when configured |
| `config.js` | Supabase URL and publishable key for cross-visitor trends (empty both to turn trends off) |
| `supabase/schema.sql` | Database table, row-level security, abuse limits, and the `rec_stats` aggregate function |

**Preview:** open `index.html` in a browser.

**Tailored links:** add `?for=research`, `engineering`, `math`, `arts` or `community` to the URL to tilt the "For you" predictions toward that audience.

**Turning on cross-visitor trends:**
1. Create a free project at supabase.com.
2. In the project's SQL editor, run `supabase/schema.sql`.
3. Copy the Project URL and the publishable (anon) key from *Project Settings → API* into `config.js`, then deploy.

Visitors only send anonymous "part read" events (a random visitor id and a part name). The database never returns raw rows, only aggregate counts. Site-wide stats are ignored until at least 5 visitors have reported. Visitors can opt out in the panel, and browsers that send Global Privacy Control or Do Not Track never report.

**Deploy (GitHub Pages):** push these files to a repo named `<your-github-username>.github.io` and the site goes live at that address. In any other repo, turn on Pages under *Settings → Pages* and it is served at `<username>.github.io/<repo>/`. All paths are relative, so both setups work.
