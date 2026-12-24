# Will's Locadora — Samsung TV (Tizen 5.5)

Lean 10-foot client for the public Locadora catalogue. One flat screen: a
5 × 2 poster shelf (10 titles per page, 40 per stand), one title sheet and the
Stremio handoff. There is no WebGL, no 3D tape inspection and no shared web
bundle; the whole app is `index.html` + `tv.css` + one `app.js` (~13 KiB).

- Build: `npm run build:tv` → `dist-tv/` (then package as before with Tizen Studio/Tizen CLI).
- Remote: arrows move focus, OK opens the title (or fires the focused button),
  Back closes the sheet or `Estante`/`Buscar`, Back on the shelf exits.
- Shelf: `Estante` picks one of 9 genres and a store year (1920–current);
  `‹ ›` or left/right at the shelf edge flips the 10-title page inside the
  40-title stand (and on to the next/previous stand when the Worker has one).
- Title sheet: `Assistir no Stremio` opens `stremio:///detail/movie/<tt>/<tt>`
  (or `…/series/<tt>`) through the installed Stremio app (app id
  `3202306031311` + name/handler discovery). The status line reports honestly:
  opened at the title (`exact`), only at Stremio's home (`app_home`) when the
  TV build ignores the URI, or unavailable.
- Network: only `https://locadora-api.willstartpage.workers.dev` (catalogue
  routes + `/v1/image` poster proxy). Tizen packages send `Origin: null`, which
  the public Worker allowlists for that exact origin only.
