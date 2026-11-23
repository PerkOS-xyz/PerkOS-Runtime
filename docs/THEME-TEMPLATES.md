# Theme templates

Theme Studio lets anyone start with PerkOS colors or a template, change colors and images, and save a local theme from the Themes page. PerkOS API publishes network templates first and can add more between desktop releases. [Open the standalone mockup](mockups/theme-studio.html).

## Portable design

Today `src/shared/themes.ts` defines `ThemeFile` as `{ name, scheme, version: 1, tokens }`; `ProjectTheme` accepts a built-in ID or a file. In `src/renderer/public/theme-palette.js`, `builtInThemes` includes network entries produced by `networkTheme`. `parseTheme` enforces `maxBytes = 32 * 1024`; `validateTheme` recognizes `colorTokens`, `optionalColorTokens`, `styleTokens` and `--brand-gradient`. `cssTokens` converts `-rgb` values to CSS channel triples.

Keep the `.perkos-theme.json` extension and add a version 2 variant. Version 1 imports round-trip as palettes, including sparse tokens and typography. Duplicate seeds the new editor from the effective palette and previews the derived result before saving. Existing palettes keep their rendering.

| Field | Version 2 value |
| --- | --- |
| `version`, `name`, `scheme` | `2`, trimmed name of 1–80 characters, and `dark` or `light` |
| `colors` | Required `background`, `surface`, `text`, `primary`, `secondary`, `success`, `warning`, `danger`; optional `bar` and `gradient` (two or three stops) |
| `logo`, `sparky` | Optional images for the app's in-content brand mark and Sparky's chat avatar |
| `networkHeader` | Optional `{ name, logo, notices, source, terms, reviewedAt }`. Omitting it hides the header. |
| Image | `{ mime, base64 }` containing one complete asset |

Save the portable design with each local or project theme, independent of any catalogue revision. Keep global/system/project precedence in `src/renderer/public/theme-start.js`. Compile the colors for startup and load image slots after validation. Keep images in bounded local data storage, with a reference from the startup preference. Replace image records and their references atomically and report quota failures without losing the previous theme.

## Derivation and validation

Normalize inputs to uppercase six-digit hex. Mix sRGB channels linearly with integer rounding. Use relative luminance (linearize sRGB at the 0.04045 breakpoint, apply weights 0.2126/0.7152/0.0722) and calculate contrast as (lighter + 0.05) / (darker + 0.05) on actual composited backgrounds.

| Role | Rules and output tokens |
| --- | --- |
| Background and surface | Background sets `--bg-rgb`, `--terminal-bg`, `--scrim-rgb`, `--graph-ink-rgb`. Surface sets `--surface-rgb`, `--bg-raised-rgb`, `--popover-bg`, `--changes-selection`. |
| Hover and borders | Mix surface 8% toward text for `--surface-hover-rgb`, reducing the mix until text passes. Mix surface 25% and 40% toward text for `--line` and `--line-strong`. Use text for `--line-ink-rgb`, strong border for `--bar-button-line`, and a contrast-checked role for focus and essential outlines. |
| Text | Set `--text`, `--text-strong`, `--code-text`, `--code-name`, `--graph-text`, `--graph-business-text`, `--graph-brain-text` and `--graph-tooltip-text`. Mix text 25% toward surface for `--text-muted`, `--text-faint` and `--off`, walking back toward text until each passes. Apply the same rule on hover for `--text-muted-surface-2`. |
| Primary and secondary | Keep primary in `--accent-fill`. Choose black or white, whichever contrasts more, for `--accent-fill-ink` and `--primary-ink`. Use that rule on the actual fills for `--team-picker-ink` and `--stop-ink`. Map primary to `--ember-rgb` and secondary to `--ember-soft-rgb`, `--sparky-rgb`, `--info-rgb`, `--waiting-rgb` and their aliases. |
| Status | Map success, warning and danger to `--ok-rgb`, `--warn-rgb`, `--danger-rgb` and their aliases, including `--diff-add-text`, `--usage-warm`, `--priority-high` and `--dictation-error`. Pair color with labels and icons. |
| Bar and gradient | `--bar-fill` defaults to surface. Generate `--brand-gradient` as `linear-gradient(90deg, …)` with two or three stops, defaulting to primary twice; set `--logo-start-rgb` and `--logo-end-rgb` to its endpoints. Use the gradient for decorative marks and meters. |

Use the remaining code, terminal, graph, alert and accent assignments in `networkTheme` with the corresponding derived roles. Keep `--black-rgb`, `--white-rgb`, `--canvas-overlay`, radius, font, outline and shadow at checked scheme defaults in `src/renderer/src/styles.css`. CSS derives opacity variants and aliases. Test compiler coverage against the token allowlists.

Require 4.5:1 for text on background, surface, hover, bar, buttons, chat bubbles, popovers and code panels. When an accent or status is used as text, move it toward the theme text in 1% steps until it passes on all relevant backgrounds; keep the original swatch for decorative uses and primary fill. Check essential non-text boundaries and focus at 3:1. Report the failing roles and ratio beside the relevant control. Block Save, Export and Publish while a required pair fails.

Accept PNG, JPEG, WebP and SVG. Verify bytes and successful decode, cap each image at 128 KiB decoded from base64 and 1024 × 1024 pixels, and reject animation. SVG needs a bounded finite viewBox and an allowlist of static drawing elements and attributes. Reject scripts, events, links including fragment references, external resources, CSS, foreign objects, entities and doctypes. Parse without external resolution and rasterize the validated tree to a bounded bitmap for display. Use image elements and revoke object URLs on replacement, cancel and unmount. Enforce a 544 KiB UTF-8 file cap before JSON parsing for v2 (including base64 and metadata), then enforce v1's 32 KiB cap on v1 files. Validate the same schema at import, save, publication and catalogue ingestion.

## Themes page

Extend `src/renderer/src/ThemesPage.tsx` and `src/renderer/src/settings/ThemesSection.tsx`, which already provide Import, Duplicate and the token color form. Keep existing page-level system and project preferences and local Rename/Delete. Open Theme Studio beside the template list.

| Control | Behavior |
| --- | --- |
| Filter themes, theme tiles, New theme, Duplicate | Filter by name, group or scheme. Select a tile to inspect it. Duplicate opens an editable draft; New theme starts from PerkOS defaults. |
| Theme name, Scheme | Set display name and light/dark. A fresh draft may switch to matching defaults; an edited draft keeps its swatches and revalidates. |
| Background, Surface, Text, Primary, Secondary, Success, Warning, Danger | Edit the named swatches with visible hex values and immediate contrast feedback. |
| Custom bar color, Bar color | Toggle an independent app bar and left rail color. Otherwise use Surface. |
| Brand gradient, Gradient start, Gradient end, Third stop, Gradient middle | Toggle decorative gradient, set endpoints and optionally insert a middle stop. |
| Logo image, Sparky image, Remove | Choose or replace a local file per role. Remove restores the default mark or Sparky avatar. |
| Show network header, Network name, Network logo, Trademark notices, Logo source, Logo terms, Review date | Toggle the header under the app bar. Require name, logo, notices and provenance when enabled. Remove clears the chosen mark. Keep values in the draft when hidden; omit the header on save. |
| Save as local theme, Export theme, Import theme, Reset, Cancel | Save under Your themes and select the copy. Export embeds images. Import validates and previews before Save. Reset restores the starting draft; Cancel discards changes. |

Reuse `src/renderer/src/ThemePreview.tsx` for tile previews, including bar, gradient, rail, mark and status cards. Scope the live preview to the draft and reuse board and chat presentation with fixed example data and inert navigation. Show the top bar, rail, optional network header, Done/Waiting/Failed cards, Sparky avatar, messages, composer and primary button. Keep focus in the editor as values update. The standalone mockup demonstrates draft changes, preview and session-local saves with fixture templates. Its upload and import demos accept raster images and version 2 files.

## PerkOS API and Admin

Follow `DESK_FORMAT` and `Desk.version` in `src/shared/desks.ts`, the public list/detail pattern in `src/main/plugins/desks/catalogue-api.ts`, and `src/main/plugins/desks/catalogue.ts` with its `public-snapshot.json`. Proposed endpoints on `PERKOS_API`:

- `GET /theme-templates` returns `{ ok: true, format: 1, themes: [{ id, version, name, scheme }] }` for visible published revisions.
- `GET /theme-templates/:id?version=N` returns `{ ok: true, template: { id, version, theme } }` for the matching visible revision. The outer version is the published revision. Match the body to the listing. Hidden or unavailable revisions return 404; relist once if publication moved between reads.
- Store a stable ID, mutable draft with an edit revision, immutable published revisions, and a public pointer or hidden state. Publish validates and advances the pointer transactionally. Draft edits leave the current publication visible. Reject stale writes. Hide clears the pointer and retains history; republish creates a higher revision. Audit the actor, time, revision and rights review. Require authenticated publisher authorization for mutations.
- At admin.perkos.xyz, list Draft, Published and Hidden templates, open a draft in the same design controls, validate and preview the exact revision, then Save draft, Publish or Hide. Require a rights review before activation. Curate v2 network inputs against the current network themes as references.

Seed the desktop catalogue from a bundled snapshot generated like `scripts/update-desk-snapshot.ts`, using the last validated cache if present. Fetch anonymously in the main process on first use and every five minutes (`CATALOGUE_INTERVAL = 300_000`). Bound request time, body size and concurrency, disallow redirects and honor `Retry-After`. Cap listings at 64. Skip and report malformed entries; on transport or version consistency failure retain the last good set and show its age. Atomically replace the cache on success, including an empty list, so withdrawn entries disappear. An offline cache may still show a withdrawn entry until a successful refresh.

Show catalogue cards under Networks alongside built-ins with a Published label and separate ID namespace. Save or duplicate a catalogue card before selecting it as a global, system or project theme. Refresh updates the offered templates; saved copies remain stable offline.

## Network marks and notices

`BuiltInTheme.mark` references a bundled asset. `src/shared/trademarks.ts` exposes `themeNotices` and `stellarNotices`. `src/renderer/src/assets/theme-marks/NOTICE.md` records provenance, review date and display rules for `stellar-logo-white.png`. Apply the same review to each published mark: preserve proportions, color and clear space, choose an approved variant for the bar color, and display it separately from the app logo and project title. Keep it modest and avoid implying affiliation or endorsement. Display the required notices near the first or most prominent use and in credits, including native About where applicable. Tile notices appear on focus or selection. For Stellar, carry both the Stellar Development Foundation trademark attribution and the independent software / no affiliation, sponsorship or endorsement notice from `stellarNotices`. Carry notices with local copies and exports. People must have rights to the marks they supply; when rights are unverified, publish only the palette with the header off.

## Theme Studio desk

[Theme Studio](desks/theme-studio.json) is a public format-1 desk descriptor. Once it is published to the desk catalogue, select it when creating a project, choose a work folder, and seat a Codex agent as the Theme designer and another as the Theme reviewer. A second Codex designer can take a separate brief. Choose agent review in the app's review setting to route completed work to the reviewer. Sparky watches design and review progress. The wizard asks about the intended brand, network or person, the light or dark look, and the logo source and usage terms in one brief because the desk format allows one answer for `project.goal`.

For the first catalogue release, create one project from this desk and give it the shared goal of preparing the network collection. Add these six tasks to its board. Each designer starts from the corresponding `builtInThemes` entry in `src/renderer/public/theme-palette.js` and records the chosen scheme and mark terms in the task brief.

| Board task | Built-in palette reference |
| --- | --- |
| Design the Base template | `base` |
| Design the Solana template | `solana` |
| Design the Stellar template | `stellar` |
| Design the Robinhood Chain template | `robinhood-chain` |
| Design the Stacks template | `stacks` |
| Design the Ethereum template | `ethereum` |

Each task delivers one version 2 `.perkos-theme.json` file, board and chat previews, contrast results, and a record of the mark source, terms and required notices or the decision to leave the header off. The reviewer checks those deliverables and records approval per task. Once the template catalogue and Admin editor are available, a publisher opens one draft per approved template and publishes each through PerkOS Admin.

## Ordered build tasks

Paths are repo-relative. API and Admin paths are proposed integration points because those source trees are outside this checkout. Tests ship with each step.

| # | Deliverable | Files |
| --- | --- | --- |
| 1 | Runtime v2 contract and deterministic compiler with v1 regression fixtures | `src/shared/themes.ts`, `src/renderer/public/theme-palette.js`, `src/renderer/public/theme-palette.d.ts`, `tests/theme-template-palette.test.jsx` |
| 2 | Runtime portable file and image validation with malformed and oversize fixtures | `src/shared/theme-template-file.ts`, `src/shared/theme-template-images.ts`, `tests/theme-template-file.test.ts` |
| 3 | Runtime persistence and project overrides, including legacy round trips | `src/renderer/public/theme-start.js`, `src/renderer/src/theme.ts`, `src/shared/desks.ts`, `src/main/core/projects.ts`, `src/shared/contract.ts`, `tests/theme-template-storage.test.jsx` |
| 4 | Runtime color editor, tiles and scoped board/chat preview | `src/renderer/src/settings/ThemesSection.tsx`, `src/renderer/src/settings/ThemeStudio.tsx`, `src/renderer/src/settings/ThemeStudioPreview.tsx`, `src/renderer/src/ThemePreview.tsx`, `src/renderer/src/styles.css`, `tests/theme-studio.test.jsx` |
| 5 | Runtime image pickers and theme branding in board and chat | `src/renderer/src/settings/ThemeStudio.tsx`, `src/renderer/src/settings/ThemeStudioPreview.tsx`, `src/renderer/src/ThemeBranding.tsx`, `src/renderer/src/styles.css`, `src/renderer/src/work/ProjectBoard.tsx`, `src/renderer/src/work/SparkyPanel.tsx`, `src/shared/trademarks.ts`, `tests/theme-branding.test.jsx` |
| 6 | Runtime Save, Import, Export, Reset and Cancel | `src/renderer/src/settings/ThemeStudio.tsx`, `src/renderer/src/settings/ThemesSection.tsx`, `tests/theme-template-roundtrip.test.jsx` |
| 7 | API draft and revision store with locking and audit tests | `db/migrations/001_theme_templates.sql`, `src/theme-templates/store.ts`, `tests/theme-templates/store.test.ts` |
| 8 | API authenticated draft/publish/hide and contract validation | `src/routes.ts`, `src/theme-templates/admin-routes.ts`, `src/theme-templates/validate.ts`, `tests/theme-templates/admin.test.ts` |
| 9 | API public listing and revision detail with visibility tests | `src/routes.ts`, `src/theme-templates/public-routes.ts`, `tests/theme-templates/public.test.ts` |
| 10 | Admin editor, draft list and preview | `src/routes.tsx`, `src/theme-templates/ThemeTemplatesPage.tsx`, `src/theme-templates/ThemeEditor.tsx`, `src/theme-templates/ThemePreview.tsx`, `src/theme-templates/client.ts`, `tests/theme-templates/editor.test.tsx` |
| 11 | Admin rights review, Publish and Hide with conflict recovery | `src/theme-templates/ThemeTemplatesPage.tsx`, `src/theme-templates/client.ts`, `tests/theme-templates/publish.test.tsx` |
| 12 | Runtime catalogue cache, preload bridge and generated snapshot from initial network publications | `src/main/plugins/themes/index.ts`, `src/main/plugins/themes/catalogue.ts`, `src/main/plugins/themes/catalogue-api.ts`, `src/main/plugins/themes/public-snapshot.json`, `src/main/index.ts`, `src/preload/index.ts`, `src/shared/contract.ts`, `scripts/update-theme-snapshot.ts`, `tests/theme-catalogue.test.ts` |
| 13 | Runtime catalogue cards with filter, offline and saved-copy tests | `src/renderer/src/settings/ThemesSection.tsx`, `src/renderer/src/ThemePreview.tsx`, `tests/theme-catalogue-picker.test.jsx` |
