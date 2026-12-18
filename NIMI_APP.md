# Fantasy Map Generator

Azgaar's Fantasy Map Generator adapted for Nimi Desktop and Hosted Web. Procedurally generate continents, climates, rivers, cultures, states, burgs, religions, trade routes, and heraldry—then craft map-grounded lore, generate optional scene or emblem illustrations, and archive full `.map` worlds directly on your Nimi PC.

## First steps

1. Open the app to land immediately on a freshly generated interactive world map—no sign-in is required for procedural map generation, layer toggling, heightmap and entity editors, or local `.map`, SVG, PNG, JPEG, GeoJSON, and JSON exports.
2. Click the top-left menu arrow (**Tab**) to switch layers, customize styles, open entity editors, or generate a new world (**F2**).
3. To generate grounded world histories, city lore, diplomatic briefs, or NPCs, open **Tools -> AI Lore**, click the **AI** button in the Notes Editor, or click the floating **Assistant** button. To render scenic cityscapes or heraldry for a selected burg, state, or marker, click the **AI Art** action in its editor or **Tools -> AI Art**.
4. To archive a world to your Nimi PC or reload saved worlds across sessions, open **Save -> Nimi PC** or **Load -> Nimi PC World Archive**.

## Models and configuration

All AI routing and credentials are managed by Nimi Center on your Nimi PC. This app never asks for or stores third-party provider API keys.

- **AI Worldbuilder & Lore (`lore`, required for AI text):** Powers the streaming AI Worldbuilder dialog (Notes Editor and Tools tab) and the interactive map Assistant (`read_map`, proposals, and grounded worldbuilding chat).
- **Scene & Emblem Artwork (`art`, optional):** Powers on-demand `image.generate` artwork for burgs, states, markers, and regional views. Leave unset if you only need text lore and cartography.

## Data handling and storage

- **Guest mode (before connecting Nimi):** Maps, browser quick saves, and autosaves stay strictly inside your local browser IndexedDB (`BrowserSaves`) or local `.map` files you download. Nothing is synced to Nimi PC until you connect and save explicitly.
- **Nimi PC World Archive (when connected):** Saving to **Nimi PC** stores compressed `.map.gz` snapshots in your Nimi PC Runtime managed asset storage (`storage.assets`) with integrity verification and an atomic manifest index (`fmg/v1/archive-index.json`), avoiding 256 KiB JSON size limits for large maps.
- **Local and Nimi PC isolation:** Browser saves are never silently merged into your Nimi PC World Archive. Open any browser save or active map and use **Save -> Nimi PC** whenever you want to archive it to your Nimi PC.
- **Disconnects, sign-out, revocation, or account switch:** Transient disconnects abort in-flight AI requests without wiping your active map, notes, or working lore. Explicit sign-out, revocation, or account switching aborts active AI operations and clears the in-memory Nimi PC Archive list cache.

## Known limitations

- **Large map renders and AI jobs:** Procedural generation and high-scale PNG/tile exports run in your browser session. Closing or reloading the page cancels in-flight AI generations.
- **Separate Desktop and Web storage partitions:** Desktop (`managed-web`) and Hosted Web (`web`) maintain separate Nimi Runtime registrations. Use standard `.map` file download/upload to move worlds between partitions or upstream FMG installations.
- **Offline state:** If your Nimi PC disconnects mid-session, Nimi PC Archive actions report the disconnected state clearly without claiming a save succeeded; local `.map` download remains available at all times.

## Help and source

- Nimi adaptation repository: https://github.com/nimiplatform/Fantasy-Map-Generator
- Issue tracker and support: https://github.com/nimiplatform/Fantasy-Map-Generator/issues
- Upstream project (MIT): https://github.com/Azgaar/Fantasy-Map-Generator
