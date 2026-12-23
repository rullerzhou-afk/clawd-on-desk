# Theme Creation And Installation Guide

Install a downloaded Clawd theme, or create your own desktop pet theme with custom characters and animations.

`states.executing` is an optional animation for Claude Code's tool-call phase. Without it, Clawd reuses the complete `working` visual selection, including session tiers, animation overrides and applicable display hints/eye tracking. It does not add a new required asset or a synthetic theme binding. A theme that supplies `executing` gets its own Settings animation card; `timings.minDisplay.executing` defaults to the theme's working duration. Mini mode continues using `mini-working`.

## Install A Downloaded Theme

A Clawd theme is a folder whose top level contains `theme.json`. The folder name is the theme id; the display name shown in Clawd comes from `theme.json.name`.

1. Download, clone, or unzip the theme.

2. Make sure the folder shape is correct:
   ```text
   pixel-cat/
     theme.json
     assets/
       idle.png
       working.gif
       ...
   ```
   If unzipping creates `pixel-cat/pixel-cat/theme.json`, move the inner folder into the themes directory.

3. Put the theme folder in your Clawd user themes directory:
   - Windows: `%APPDATA%/clawd-on-desk/themes/pixel-cat/`
   - macOS: `~/Library/Application Support/clawd-on-desk/themes/pixel-cat/`
   - Linux: `~/.config/clawd-on-desk/themes/pixel-cat/`

4. Open `Settings...` -> `Theme` and select the theme. If Clawd was already open and the theme does not appear, restart Clawd.

Avoid using a folder id that matches a built-in theme (`clawd`, `calico`, or `cloudling`) or an official downloadable theme id (`hash-sage` or `whale-chan`). Built-in themes take priority over user themes with the same id, and an official id is reserved for the downloadable official theme manager. Importing a theme with a reserved id is rejected.

## Create A New Theme

1. Scaffold a theme:
   ```bash
   node scripts/create-theme.js my-theme
   ```
   The script writes to your Clawd user themes directory by default:
   - Windows: `%APPDATA%/clawd-on-desk/themes/my-theme/`
   - macOS: `~/Library/Application Support/clawd-on-desk/themes/my-theme/`
   - Linux: `~/.config/clawd-on-desk/themes/my-theme/`
   - No argument also works: it creates the next available `my-theme` scaffold automatically

2. (Optional) Customize the generated metadata:
   ```bash
   node scripts/create-theme.js pixel-cat --name "Pixel Cat" --author "Your Name"
   ```

3. Edit `theme.json` — set your theme name, author, and file mappings

4. Create your assets in the `assets/` folder

5. Open `Settings...` -> `Theme` and select your theme. Restart Clawd if the new folder is not listed yet.

6. (Optional) Validate:
   ```bash
   node scripts/validate-theme.js ~/.config/clawd-on-desk/themes/my-theme
   ```

If you prefer the manual route, copying `themes/template/` yourself still works. The scaffold script just automates the same starting point and patches `name` / `author` for you.

## Theme Directory Structure

```
my-theme/
  theme.json              ← Configuration (required)
  assets/
    idle-follow.svg       ← Idle animation with eye tracking (SVG required only if idle is in eyeTracking.states)
    thinking.gif          ← Any format: SVG, GIF, APNG, WebP, PNG, JPG, JPEG
    typing.gif
    error.gif
    happy.gif
    notification.gif
    sleeping.gif
    waking.gif
    ...                   ← Additional animations for reactions, tiers, etc.
  sounds/                 ← Optional per-theme audio files
    complete.mp3
    confirm.mp3
```

## Creation Tiers

### Beginner: Swap Art + GIF Animations (Hours)

**Minimum viable theme depends on your capability switches.**

1. Start from `themes/template/`
2. Choose whether you want eye tracking:
   - `eyeTracking.enabled: true` → every file in a state listed by `eyeTracking.states` must be SVG. In the template, `idle` is listed: only `states.idle[0]` follows the cursor and it must include the legacy `#eyes-js` target; put additional non-SVG idle visuals in `idleAnimations`
   - `eyeTracking.enabled: false` → idle can also be GIF / APNG / WebP / PNG / JPG / JPEG
3. Create simple frame animations (4-12 frames) for other states using [Piskel](https://www.piskelapp.com/) (free, browser-based) or [Aseprite](https://www.aseprite.org/) (paid, pixel art pro tool)
4. Export as APNG / WebP / GIF, or use single-frame PNG / JPG / JPEG for static poses
5. Update `theme.json` to point to your files

**Recommended workflow for character art:**
- AI image generation (Midjourney, Stable Diffusion) → transparent PNG
- Or hand-draw in any pixel art editor
- Remove background with [remove.bg](https://www.remove.bg/) or `rembg` (Python CLI)

### Intermediate: Full Animation Set (1-2 Days)

Everything from beginner, plus:
- Custom working tiers (typing → juggling → building)
- Click reactions (poke left/right, double-click flail)
- Idle random animations (reading, looking around)
- Sleep sequence (yawning → collapsing → sleeping)
- Mini mode support (8 additional mini animations)

### Advanced: Full SVG + CSS Animations (Unlimited)

Skip the template entirely. Author all animations as SVG with CSS `@keyframes`:
- Infinite scalability (no pixelation at any zoom level)
- CSS animation control (timing, easing, iteration)
- SVG filter effects (blur, glow, drop-shadow)
- Reference `assets/svg/clawd-*.svg` in the repo for examples

### External Theme Runtime Limits

External themes are treated as untrusted input. SVG files in user themes are sanitized before rendering:

- `<script>`, event handler attributes such as `onclick`, `javascript:` URLs, external resource URLs, absolute paths, and path traversal references are removed
- Comments, `<!DOCTYPE>` declarations (including the entities they define), and processing instructions such as `<?xml-stylesheet?>` are removed, and an XML declaration that names an encoding other than UTF-8 is replaced. Save SVG files as UTF-8
- Elements and attributes whose names contain non-ASCII characters are removed. IDs, text, and attribute values may use any characters
- CSS animation in `<style>` is allowed, but `@import` and unsafe `url(...)` references are stripped. If a `<style>` or attribute contains `image-set(...)`, `image(...)` or `src(...)`, even in a comment, or an unsafe address written with CSS escapes, all of its CSS is dropped, including animations
- Files are referenced by relative path inside the theme's own directory only; elements in the XHTML namespace are removed
- `url(#local-id)` fragment references for filters, masks, gradients, and markers are allowed

Do not build a user theme that depends on JavaScript inside SVG files. The built-in Cloudling theme uses `trustedRuntime.scriptedSvgFiles`, but that capability is only honored for themes loaded from Clawd's packaged/repo `themes/` directory. If an external theme declares `trustedRuntime`, Clawd ignores it.

Ordinary CSS and SMIL animation can run in Chromium's lower-power `<img>` channel, but that channel does not expose `contentDocument` for runtime controls such as reliable pause/resume or document inspection. List a sanitized SVG basename in `rendering.objectChannelFiles` only when that specific asset has been verified to require document-backed behavior; do not list every animated SVG. Listed files become required theme assets and opt the theme into the higher-power scripted rendering profile. This field does not enable JavaScript: external theme SVGs are still sanitized first, including dynamic SMIL attribute values.

The `<object>` channel hands its animation timeline to the compositor, which advances it once per display refresh — needlessly expensive for a background pet on high-refresh displays. When a listed object-channel SVG should animate more coarsely than that, add it to `rendering.discreteSampling` with an integer steps-per-second value between `1` and `60`. Clawd snaps each infinite CSS animation's period and delay onto a `1/rate`-second grid and gives them a shared start time, so the document as a whole changes at most `rate` times per second when every continuous visual change comes from those aligned animations (a 12-second loop at `24` becomes `steps(288, end)`). Loops at least half a grid step long move by at most half a grid step — 20.8 ms at `24` — while shorter loops are promoted to a full grid step (1 ms becomes 41.67 ms), so a fast loop can read differently and should be watched before it is declared. Transitions, finite animations, scripted animations, and SMIL keep their own timing and can still update outside the grid. Do not declare sprite-style assets that already switch frames with `step-end`; verify each asset and start from `24`. Keys must be SVG basenames that also route through the object channel (or set `rendering.svgChannel` to `"object"`). On displays above or below 100% scaling, Clawd sets a reciprocal root `zoom` so these animations can stay on the compositor; the root must have a `viewBox`, otherwise scale cancellation is skipped and animations stay on the main thread. Avoid CSS lengths on the root element itself (rather than its children), because they do not scale with the viewBox.

Every animation in a file listed in `rendering.objectChannelFiles` must stay on Chromium's compositor: `@keyframes` may only animate `transform` or `opacity`; Chromium refuses the independent `translate`, `rotate`, and `scale` properties on SVG targets, so they are not allowed (the project also keeps `filter`/`backdrop-filter` out of this allowlist as a stricter local policy). A `<use>` element with non-zero `x`/`y` — including offsets supplied by CSS — must not also animate `transform`; an element referenced by `<use>`, and all of its descendants, must not carry animations themselves; SMIL elements (`<animate>`, `<animateTransform>`, `<animateMotion>`, `<set>`) and nested `<svg>` elements are not allowed. The built-in Clawd theme is guarded by `test/clawd-object-channel-compositing.test.js`, and third-party theme authors can apply the same checks before shipping. This test covers known static rules only: passing it does not prove compositing, because Chromium also has target restrictions such as effective zoom and `vector-effect`; use the trace check for a definitive result.

## theme.json Reference

### Required Fields

| Field | Type | Description |
|-------|------|-------------|
| `schemaVersion` | `1` | Must be `1` |
| `name` | string | Display name |
| `version` | string | Semver (e.g. `"1.0.0"`) |
| `viewBox` | object | `{ x, y, width, height }` — logical canvas in SVG units |
| `states` | object | Maps state names to file arrays or `{ files, fallbackTo }` objects (see below) |

### Common Metadata

These fields are optional, but commonly useful:

| Field | Type | Description |
|-------|------|-------------|
| `author` | string | Display name for the theme author |
| `description` | string | Short summary shown to users |
| `license` | string | Freeform display metadata only. Use it only for assets you own; it does not override the actual rights for bundled artwork by itself. |

### Required States

Current validator/runtime baseline requires these core states:

| State | When | Notes |
|-------|------|-------|
| `idle` | No agent activity | Must have real files. Must be SVG only when idle is listed in `eyeTracking.states` |
| `thinking` | User submitted prompt | Must have real files |
| `working` | Agent using tools | Must have real files. Base working file for single-session fallback |
| `sleeping` | After sleep sequence | Must exist with either real files or `fallbackTo` |
| `waking` | Mouse wakes from sleep | Required only when `sleepSequence.mode` is `full` |

### Additional Common States

These are common optional states you can add when you want distinct visuals for those events:

| State | When | Notes |
|-------|------|-------|
| `yawning` | Sleep sequence start | |
| `dozing` | After yawning | Use SVG only if `dozing` is listed in `eyeTracking.states` |
| `collapsing` | Falling asleep | |
| `error` | Tool failure | |
| `attention` | Task completed | |
| `notification` | Permission / alert | |
| `sweeping` | Context compaction | |
| `carrying` | Worktree creation | |
| `juggling` | Subagent active | Declare this and/or `jugglingTiers` if you want a distinct juggling visual |
| `roam` | Free roam walk | Bind a dedicated walk visual; see Free Roam Walk Visual below |

### Free Roam Walk Visual

While free roam moves the pet across the screen, themes without a `roam` binding show the idle visual with a synthetic walking bob. Bind a dedicated walk visual to replace it:

```json
"states": {
  "roam": ["my-theme-walk.apng"]
}
```

- Any playback format works (SVG with CSS/SMIL animations, GIF, APNG, WebP)
- Draw the walk art **facing right** — the renderer mirrors it automatically while the pet walks left
- If your art faces left instead, declare a top-level `"roamFlipAssets": true` to invert the mirror
- If the walk art carries legible glyphs, give it a pre-mirrored variant in `mirroredFiles` (see Mini Mode)
- Without a `roam` binding nothing breaks: the pet keeps the idle-visual-plus-bob fallback

### Optional Update Visuals

Themes may optionally declare updater-specific visuals without introducing new runtime states:

```json
"updateVisuals": {
  "checking": "checking-special.svg"
}
```

- `updateVisuals.checking` is optional
- when present, it overrides the visual used during update `checking`
- when omitted, update checking falls back to the theme's `thinking` state
- when a new version is found, updater uses the theme's `notification` state
- download / success / error still use the normal `carrying` / `attention` / `error` state bindings

Themes may also declare an optional stable updater anchor if they do not want update bubbles to follow per-state hitboxes:

```json
"updateBubbleAnchorBox": { "x": -4, "y": -3, "width": 23, "height": 20 }
```

- `updateBubbleAnchorBox` is optional
- it uses the same viewBox coordinate system as hitboxes and `layout.contentBox`
- when present, update bubbles anchor to this box for all updater stages
- when omitted, updater falls back to `layout.marginBox`, then `layout.contentBox`, then the current hitbox
- this is mainly useful for third-party themes that do not ship a full `layout` block but still want stable update bubble spacing

If `sleepSequence.mode` is `full` (the default), `yawning`, `dozing`, `collapsing`, and `waking` also need real files. If `sleepSequence.mode` is `direct`, those extra sleep-sequence files are optional and the pet can go straight to `sleeping`.

### Eye Tracking

Eye tracking makes the character follow the user's cursor. It requires the idle SVG to contain specific element IDs.

```json
"eyeTracking": {
  "enabled": true,
  "states": ["idle"],
  "ids": {
    "eyes": "eyes-js",
    "body": "body-js",
    "shadow": "shadow-js"
  }
}
```

**How it works:**
- `#eyes-js` — receives `translate(dx, dy)` to follow cursor (max 3px)
- `#body-js` — receives a smaller translate for subtle body lean (optional)
- `#shadow-js` — receives translate + scaleX for shadow stretch toward cursor (optional)

**To disable eye tracking:** set `"enabled": false`. All states can then use any format (SVG, GIF, APNG, WebP, PNG, JPG, JPEG). Your idle animation will just loop without cursor following.

Advanced SVG themes may use `eyeTracking.trackingLayers` instead of the legacy single `ids` map when different character layers need different cursor-follow strength. See `themes/calico/theme.json` for a working example.

### Capability Switches

The existing schema fields are the only runtime truth. They already act as the theme's capability switches:

| Field | Current meaning |
|-------|-----------------|
| `eyeTracking.enabled` | Global eye-tracking on/off switch. When `false`, states do not need SVG just for cursor tracking. |
| `eyeTracking.states` | Per-state whitelist for eye tracking. Only listed states must be SVG and will use the object channel. |
| `rendering.objectChannelFiles` | Optional SVG basename list for files that specifically require document-backed runtime control. Listed files are required assets; external SVGs remain sanitized. |
| `rendering.discreteSampling` | Optional map from an object-channel SVG basename to an integer steps-per-second value (`1`–`60`). Snaps every infinite CSS animation's period and delay onto a `1/rate`-second grid with a shared start time, so the whole document changes at most `rate` times per second when every continuous visual change comes from those animations (a 12-second loop at `24` → `steps(288, end)`). Loops at least half a grid step long move by at most half a grid step (20.8 ms at `24`); shorter loops are promoted to a full grid step (1 ms → 41.67 ms). Fast loops can read differently; transitions, finite and scripted animations, and SMIL keep their own timing. Do not declare sprite-style assets that already switch frames with `step-end`. Verify each asset. Recommended value: `24`. Non-100% displays use reciprocal root `zoom`; a root `viewBox` is required, and root CSS lengths do not scale with it. Accessory following on these files also updates at this rate, except while one-shot CSS animations are still playing (it then follows every frame) and except when the document contains other animations the sampler cannot align (such as initially paused ones), which keep it on every frame. Do not use scripts or animations started later to move accessory follow targets. |
| `miniMode.supported` | Enables mini mode for this theme. When `false`, Mini Mode is gated off in the menu/tray and edge-snap path. |
| `idleAnimations` | Optional idle random pool. Omit or leave empty to keep idle on `states.idle[0]`. |
| `idleVisualOptions` | Optional selectable-only files for the Default idle visual picker. These files do not enter either idle random pool. |
| `idleEasterEggs` | Optional conditional idle pool. Each entry runs only for an exact selected head + mouth accessory pair and is subject to its own probability and cooldown. |
| `reactions` | Optional click/drag reaction block. Omit it to disable click and drag reactions entirely. |
| `workingTiers` | Optional multi-session working overrides. Omit to fall back to `states.working`. A tier may list several `files` to pick from (see Working Tiers). |
| `jugglingTiers` | Optional subagent juggling overrides. Its legacy `minSessions` / `maxSessions` fields count live subagents, not top-level sessions. Omit to fall back to `states.juggling` if you provide that state. |
| `customization.petTint` | Opts the theme into the app's built-in pet color filters. Omit it or set it to `false` when filters distort authored colors. Themes cannot provide custom CSS filter strings. |
| `customization.outfits` | Declares SVG body patterns for catalog outfits. Omit it to hide the Outfit picker. |
| `customization.accessories` | Opts the theme into Clawd's built-in **head** accessory catalog only when every reachable visual has a deterministic attachment or an explicit hidden policy. Exact `files` entries may also prepare optional assets exposed by the animation-override picker; those files become required theme assets. |
| `customization.mouthAccessories` | Independently opts the theme into the built-in mouth accessory catalog under the same complete-coverage rule, including optional picker assets declared by exact `files` entries. Omit it for head-only themes. |

The loader also derives read-only metadata such as `idleMode` (`tracked` / `animated` / `static`) from these fields, but that metadata is not a second schema authority.

#### Outfits

An outfit changes the fill of the SVG itself, so the clothing follows the body through animation and mirroring. Head and mouth accessories still use their own layers. Settings remembers the choice per theme and pauses the saved color filter until the user selects **None**.

This example adds a jacket and tie to a theme that uses Clawd’s pixel grid. Replace the flat filename with your own, or omit both `flatFiles` and `flat` if every pose uses the same coordinates.

```json
{
  "customization": {
    "outfits": {
      "bodyFill": "#DE886D",
      "flatFiles": ["sleep.svg"],
      "patterns": {
        "work": {
          "standing": [[-60, 11, 140, 60, "#2B2F3A"], [7, 11, 1, 2, "#C8323C"]],
          "flat": [[-60, 14, 140, 60, "#2B2F3A"], [7, 14, 1, 1, "#C8323C"]]
        }
      }
    }
  }
}
```

- `work` is the current catalog ID. Use a six-digit hex `fill` attribute on the body shapes or groups in every SVG. Matching ignores case. CSS fills and raster images do not participate.
- Each pattern paints 1–128 rectangles in order over the original color. Each row is `[x, y, width, height, "#RRGGBB", optionalOpacity]` in SVG user units. Dimensions are positive and opacity ranges from 0 to 1. The repeating tile starts at (-60, -60) and measures 140 × 140. Raw SVG and CSS are unsupported.
- For fixed glasses, also declare `lenses` (two openings) and `pupil` (the resting left pupil), each box given as `[x, y, width, height]`. Use matching geometry on the right. The renderer constrains single-target tracking and clips eyes in face coordinates. List CSS keyframe names for independent pupil translations in `gazeAnimations`. Keep blinking inside the gaze group.
- See `themes/clawd/theme.json` for the complete Work outfit. Check all poses, including the flat files and any animation overrides, in the app.

#### Accessory attachments

Head and mouth accessories render as separate layers outside the pet media, so they keep their own colors. Their fixed paint order is pet media, head, then mouth — a head `files[basename]` descriptor may opt a single visual into `behindPet: true` to paint the head layer below the pet media for that visual only. Static attachments stay on the normal media channel; while either selected slot uses `followTarget`, that SVG is rendered through the object channel so the external layers can follow their animated targets. Each slot must provide complete attachment coverage before Settings exposes its picker:

```json
"customization": {
  "petTint": false,
  "accessories": {
    "default": {
      "staticFrame": { "cx": 7.5, "baseY": 6.5, "width": 16 }
    },
    "mini": {
      "staticFrame": { "cx": 7.5, "baseY": 6.5, "width": 16 }
    },
    "files": {
      "idle.svg": {
        "staticFrame": { "cx": 7.5, "baseY": 6.5, "width": 16 },
        "hitBoxPadding": { "left": 1, "top": 2, "right": 1, "bottom": 0 },
        "followTarget": {
          "id": "body-js",
          "frame": { "cx": 7.5, "baseY": 6.5, "width": 16 }
        }
      },
      "sleeping.png": { "visibility": "hidden" }
    },
    "itemOverrides": {
      "cowboy-hat": {
        "files": {
          "sleeping.png": { "visibility": "hidden" }
        }
      }
    }
  },
  "mouthAccessories": {
    "default": {
      "staticFrame": { "cx": 12, "baseY": 11, "width": 5 }
    },
    "files": {
      "notification.svg": {
        "staticFrame": { "cx": 12, "baseY": 11, "width": 5 },
        "followTarget": {
          "id": "mouth-anchor-right",
          "frame": { "cx": 0.5, "baseY": 1, "width": 1 },
          "normalizeReflection": "x"
        }
      }
    }
  }
}
```

- `staticFrame` uses the effective viewBox of that visual. `cx` is the head center, `baseY` is the accessory resting line, and `width` is the reference head width.
- `hitBoxPadding` is optional per-side non-negative motion padding (`left` / `top` / `right` / `bottom`) in the visual's effective viewBox units. It widens only the **drag/click region**; it never moves the drawn accessory. Use it when an animated `followTarget` carries the accessory outside its `staticFrame` — without it those pixels are visible but not draggable.
  - Accepted on `default`, `mini`, and any `files[basename]` descriptor, but not alongside `{ "visibility": "hidden" }` (a hidden accessory has no hit region to pad).
  - Every side is optional and defaults to `0`; `{}` is legal and means "no padding". Each side is capped at one effective viewBox dimension by schema validation, and runtime hit geometry clamps the accessory-only contribution to the render-visible viewBox — so a value past the viewBox buys nothing.
  - Write the values for the visual as drawn, unmirrored. When the pet mirrors (mini mode against the left edge, or a left-heading free-roam walk) the runtime mirrors the padded box for you, so `left` stays the accessory's own left even after the flip.
  - Mirroring assumes the art is horizontally centred in the pet window. The renderer mirrors about the window centre while hit geometry mirrors about the art rect, so a theme that pushes its art sideways — via `objectScale.fileOffsets[file].x` or a per-file `fileScales` entry — sees the mirrored hit region drift by twice that offset. Every theme that currently enables accessories is centred; `calico` is not, which is safe only because it has no `customization.accessories`.
  - To pick values, animate the pose and note how far the `followTarget` anchor travels from its `staticFrame` in viewBox units, then round outward. Deriving the bound from the animation's own constants beats sampling it: a sampled figure depends on how fast the machine ran. Built-in envelopes live in `src/pet-accessory-hitbox.js` and are verified by `test/accessory-motion-electron.test.js`; that table is built-in only, so a third-party theme must declare its own padding here.
- Accessory projection currently supports the SVG default `preserveAspectRatio="xMidYMid meet"` only (omitting the attribute has that default). Themes using `none`, `slice`, or another alignment must not opt into accessories until that projection mode is supported.
- `default` covers root-viewBox files. `mini` covers mini-viewBox files. A file with its own `fileViewBoxes` entry needs an exact `files[basename]` descriptor.
- `followTarget.id` is an exact SVG element id, not a CSS selector. Its `frame` coordinates are expressed in that target element's local SVG coordinate system, before the target's own and ancestor transforms. It is used only while that file renders through an accessible `<object>` document; `<img>`, PNG, APNG, GIF, and WebP use the required static fallback.
- Mouth targets may set `normalizeReflection: "x"` when an internally mirrored target would otherwise reverse an asymmetric mouth item. The runtime keeps the full projected position and only flips the accessory pixels around that projected rectangle's own center.
- Head attachments may define sparse `itemOverrides.<catalog-id>.files` entries. An exact item/file descriptor wins over the materialized base file descriptor; there is no additional default or mini fallback. `itemOverrides` requires the PR #811 accessory runtime (the first release after 0.16.0); Clawd 0.16.0 and older reject this new key instead of ignoring it.
- `mouthAccessories` intentionally has no `itemOverrides` in this schema version.
- Use `{ "visibility": "hidden" }` for poses where an accessory should disappear, such as a covered sleeping pose. Do not combine `visibility` with placement fields.
- `behindPet` is an optional boolean on a head `files[basename]` descriptor. It is rejected on `default` / `mini` and ignored on the mouth slot, whose layer always stays above the pet. It paints the head layer behind the pet media for that visual, which keeps sprite-drawn effects that rise above the head — such as the idle-reading thought particles — visible instead of being covered by wide headwear. The rest of the descriptor is unchanged (an explicit `staticFrame` is still required), it must not be combined with `{ "visibility": "hidden" }`, and hit geometry is unaffected. Set it in `itemOverrides.<catalog-id>.files[basename]` to apply it to a single head accessory. In the built-in Clawd reading idle, only `western-cowboy-hat` and `halo` clear the head, so Clawd opts in just those two to keep the pet from covering the bottom row of the other headwear. It requires Clawd 1.8.0: v1.7.0 and earlier reject the whole theme and fall back to Clawd instead of ignoring the field, so themes using it must raise `minAppVersion` to `1.8.0`.
- Every reachable state, reaction, idle animation, tier, display hint, mini state, low-power override, update visual, DND sleep transition, and declared idle easter egg must be covered. Incomplete or stale metadata disables only the affected head or mouth capability.
- Themes choose attachment geometry only. They cannot add accessory files, URLs, scripts, selector heuristics, or custom renderer code.

### State Visual Fallback

State bindings accept the legacy array form, or an object with `files` and optional `fallbackTo`:

```json
"states": {
  "attention": ["happy.gif"],
  "error": { "fallbackTo": "attention" },
  "carrying": { "fallbackTo": "working" },
  "sleeping": { "files": ["sleeping.gif"] }
}
```

- `files` — the state's own assets (Working Tiers explains how `thinking`, `working` and `juggling` pick among several files)
- `fallbackTo` — visual-only fallback target inside `states`
- Supported `fallbackTo` source states: `error`, `attention`, `notification`, `sweeping`, `carrying`, `sleeping`
- Fallback does **not** skip the logical state. Timers, hitboxes, and state transitions still run as the original state.

### Sleep Sequence

Use `sleepSequence.mode` to choose between the full sleep path and the new direct-sleep path:

```json
"sleepSequence": {
  "mode": "full"
}
```

- `full` — default. Runtime keeps `yawning -> dozing -> collapsing -> sleeping`, and `waking` should have real files.
- `direct` — after `mouseSleepTimeout`, runtime goes straight to `sleeping`. On wake, if `waking` has real files it plays once; otherwise the pet returns straight to idle/current display state.

### Working Tiers

Different animations based on how many agent sessions are running concurrently:

```json
"workingTiers": [
  { "minSessions": 3, "file": "building.gif" },
  { "minSessions": 2, "file": "juggling.gif" },
  { "minSessions": 1, "file": "typing.gif" }
]
```

`jugglingTiers` uses the same object shape, but its legacy `minSessions` and `maxSessions` names count live subagents within a session.

A tier can list several files in `files` instead of a single `file`, and Clawd picks one of them at random:

```json
"workingTiers": [
  { "minSessions": 2, "files": ["juggling.gif", "conducting.gif"] },
  { "minSessions": 1, "file": "typing.gif", "files": ["typing.gif", "reading.gif", "debugging.gif"] }
]
```

- The same applies to `states.thinking`, to `states.working` when there are no `workingTiers`, and to `states.juggling` when there are no `jugglingTiers`: when they list several files, one is picked at random.
- A pick holds for as long as the pet stays in that state, so repeated hook events (every tool call) keep the same file. Clawd picks again when the pet enters the state anew (for example thinking → working → thinking), when the tier changes because the session or subagent count crossed a `minSessions` threshold, and after a theme reload.
- `files` wins over `file`. Keep `file` next to `files` only when the theme must also run on Clawd 1.3.0 or earlier, which reads `file` and ignores `files`; list that file inside `files` too. `validate-theme` warns when it is missing from `files`.
- Every file in `files` is a required asset, and accessory attachments must cover it like any other visual.
- A matching `displayHintMap` entry still wins over the pool.
- Settings → Animation Overrides shows one card per tier with the first file of its pool. Replacing it swaps that first file and keeps the rest of the pool, as it does for a state with several files.

### Reactions

Click and drag response animations:

```json
"reactions": {
  "drag":       { "file": "react-drag.gif", "fileLeft": "react-drag-left.gif", "fileRight": "react-drag-right.gif" },
  "clickLeft":  { "file": "react-left.gif",  "duration": 2500 },
  "clickRight": { "file": "react-right.gif", "duration": 2500 },
  "annoyed":    { "file": "react-annoyed.gif", "duration": 3500 },
  "double":     { "files": ["react-double.gif"], "duration": 3500 }
}
```

- `drag` — plays while being dragged (no duration, loops until released). Optional `fileLeft` / `fileRight` play when dragging horizontally in that direction; omitted directions fall back to `file`.
- `clickLeft` / `clickRight` — double-click reaction, direction-aware
- `annoyed` — 50% chance on double-click instead of directional
- `double` — 4-click rapid reaction, `files` array for random selection

Omit the entire `reactions` block to disable all click and drag reactions.

### Idle Animations

Random animations played during idle periods:

```json
"idleAnimations": [
  { "file": "idle-look.gif", "duration": 6500 },
  { "file": "idle-reading.gif", "duration": 14000 }
]
```

Omit `idleAnimations` or use an empty array if you want idle to stay on `states.idle[0]` with no random pool.

To offer a visual only in Settings → Default idle visual, declare `idleVisualOptions` as an array of objects with a `file` basename:

```json
"idleVisualOptions": [
  { "file": "idle-pool.apng" }
]
```

The picker lists every `states.idle` file, then `idleAnimations`, then `idleVisualOptions`, without duplicates. `states.idle[0]` stays the theme default. Files in `idleVisualOptions` never enter the random `idleAnimations` pool or the random `states.idle` choice; they appear while resting only after a user selects one. Invalid entries and missing assets are dropped with a loader warning. Variants may replace this whole array to offer their own choices.

If an animation's effect reaches out to the right of the pet (bubbles, sparks, a thrown object), set `"mirrorOnRightSide": true` on its entry. The pet window may overhang the right screen edge, so while the pet sits on the right half of its display the animation plays mirrored and the effect stays on screen. Draw such art reaching right; give it a `mirroredFiles` variant if it carries legible glyphs.

This also applies when the animation is selected as the default idle visual; its direction updates when a drag ends, even without a drag reaction. The follow-idle file (`states.idle[0]`) is never mirrored, so cursor tracking keeps its direction. The flag is ignored for entries whose file or mirrored variant is that follow-idle file.

### Conditional Idle Easter Eggs

`idleEasterEggs` declares rare idle visuals that belong to one exact head + mouth accessory combination. It does not add another user-selectable idle option:

```json
"idleEasterEggs": [
  {
    "file": "outlaw-bender.svg",
    "duration": 15000,
    "chance": 0.05,
    "cooldownMs": 1800000,
    "requiresAccessories": {
      "head": "cowboy-hat",
      "mouth": "cigarette"
    }
  }
]
```

- `file` must be a safe basename and is included in required-asset validation, capability coverage, hitbox projection, and animation-cycle discovery.
- `duration` is 100–60000ms. `cooldownMs` is 0–86400000ms.
- `chance` is greater than 0 and at most 1. Entries are checked in declaration order against one random roll; their cumulative chance must not exceed 1. The ordinary `idleAnimations` pool is used when no easter egg wins.
- `requiresAccessories.head` and `.mouth` are both required and must exactly match the active catalog item ids. There is no wildcard or `none` shorthand.
- The runtime checks eligibility before the roll and again immediately before display. Hidden, low-power, mini, roaming, dragging, menu-open, or non-idle pets neither play the egg nor consume its chance/cooldown. Duration and cooldown begin only after the renderer reports that the logical visual actually committed; an automatic settlement retry may commit under a newer visual generation without losing that playback timer.
- Both accessory attachment maps must cover the easter-egg file. Use `{ "visibility": "hidden" }` for either external slot when the sprite embeds that item in its own artwork.
- Third-party easter-egg SVGs receive the normal user-theme sanitizer. Built-in sprites are trusted runtime assets and therefore require repository-level static safety tests instead.

### Hit Boxes

Clickable area in viewBox units. Only the `default` hitbox is required:

```json
"hitBoxes": {
  "default":  { "x": -1, "y": 5, "w": 17, "h": 12 },
  "sleeping": { "x": -2, "y": 9, "w": 19, "h": 7 },
  "wide":     { "x": -3, "y": 3, "w": 21, "h": 14 }
},
"sleepingHitboxFiles": ["sleeping.gif"],
"wideHitboxFiles": ["error.gif", "notification.gif"]
```

Use `fileHitBoxes` when one specific asset needs a tighter or taller clickable area than the shared buckets:

```json
"fileHitBoxes": {
  "working-typing.svg": { "x": -2, "y": -7, "w": 20, "h": 24 }
}
```

File-specific hitboxes apply to the final displayed filename and override `sleepingHitboxFiles`, `wideHitboxFiles`, and `default`.
When overriding `fileHitBoxes` in a variant, each rect must include all four fields (`x`, `y`, `w`, `h`). Incomplete rects are dropped with a console warning, and any base-theme rect for the same file remains active.

### Mini Mode

Mini mode hides the character at the screen edge. Set `"supported": false` or omit the block to skip:

```json
"miniMode": {
  "supported": true,
  "offsetRatio": 0.486,
  "states": {
    "mini-idle":   ["mini-idle.svg"],
    "mini-enter":  ["mini-enter.gif"],
    "mini-peek":   ["mini-peek.gif"],
    "mini-alert":  ["mini-alert.gif"],
    "mini-happy":  ["mini-happy.gif"],
    "mini-sleep":  ["mini-sleep.gif"],
    "mini-crabwalk": ["mini-crabwalk.gif"],
    "mini-enter-sleep": ["mini-enter-sleep.gif"]
  }
}
```

If `miniMode.supported` is `true`, the validator expects all 8 mini states shown above. `mini-idle` only needs to be SVG when `mini-idle` is listed in `eyeTracking.states`.

`mini-working` is optional. If you provide `miniMode.states["mini-working"]`, Clawd can show a compact working animation while the pet is in mini mode. If you omit it, working/thinking/juggling events do not break mini mode; Clawd keeps the current mini visual.

Two more mini states are optional:

- `mini-peek-hold` plays in a loop after `mini-peek` reaches its `miniMode.timings.autoReturn["mini-peek"]` time while the pointer is still over the pet. Without it, Clawd shows `mini-idle` as before. Leaving the pet returns to `mini-idle` and slides the window home.
- `mini-sleep-peek` plays while hovering over a sleeping mini pet. Without it, the window still slides but `mini-sleep` remains visible. Leaving returns to `mini-sleep`; turning off Do Not Disturb slides home and shows `mini-idle`.

The hover slide can also be tuned without changing the entry or resting position. `miniMode.offsetRatio` above controls how far the pet hides at rest; the following `peek.offsetRatio` controls the extra distance it slides on hover:

```json
"miniMode": {
  "peek": { "offsetRatio": 0.0806, "delayMs": 375, "durationMs": 125 },
  "sleepPeek": { "offsetRatio": 0.0806, "delayMs": 0, "durationMs": 750 },
  "states": {
    "mini-peek-hold": ["mini-peek-hold.svg"],
    "mini-sleep-peek": ["mini-sleep-peek.svg"]
  },
  "timings": { "autoReturn": { "mini-peek": 1292 } }
}
```

`offsetRatio` moves `Math.round(current window width × offsetRatio)` pixels; omit it for 25px. `delayMs` is the wait after hover before the window starts sliding (default 0ms). `durationMs` sets both the outward and return slide (default 200ms); easing remains `t × (2 − t)`. Each omitted `sleepPeek` field inherits the matching `peek` field, then the default. Valid ranges are `offsetRatio` 0–0.5, `delayMs` 0–5000, and `durationMs` 16–5000. Invalid fields are ignored with a loader warning. A pointer that leaves during the delay cancels the pending slide. All fields and both states are opt-in; themes that omit them keep the existing hover behavior.

`mirroredFiles` (top level) is optional. Clawd mirrors some visuals: every mini visual against the left screen edge, and a dedicated `roam` visual while the walk heads left (including the pre-entry crabwalk toward the left edge). Raster art with legible text or glyphs (a scroll, a talisman, code symbols) reads backwards once mirrored. Map each such file to a variant whose glyphs are pre-mirrored; whenever Clawd draws that file mirrored it shows the variant instead, and the mirror turns its text the right way round:

```json
"mirroredFiles": {
  "mini-happy.apng": "mini-happy-left.apng",
  "my-theme-walk.apng": "my-theme-walk-left.apng"
}
```

Keep the variant pixel-identical to the original outside the glyphs. It reuses the original file's hit box, while per-file layout entries (`fileViewBoxes`, `objectScale.fileScales` / `fileOffsets`) are looked up by the file actually shown, so repeat any you set for the original. A walk that turns around swaps between the two files, so the loop restarts at the turn.

### Timings

All values in milliseconds. Omit any to use defaults:

```json
"timings": {
  "mouseIdleTimeout": 20000,
  "mouseSleepTimeout": 60000,
  "yawnDuration": 3000,
  "wakeDuration": 1500,
  "deepSleepTimeout": 600000,
  "minDisplay": {
    "attention": 4000,
    "error": 5000,
    "working": 1000
  },
  "autoReturn": {
    "attention": 4000,
    "error": 5000
  }
}
```

Theme-specific DND sleep transitions are available for built-in-style polish:

```json
"timings": {
  "dndSleepTransitionSvg": "idle-to-sleeping.svg",
  "dndSleepTransitionDuration": 4850
}
```

Most third-party themes do not need this. Use `sleepSequence.mode: "direct"` if you simply want fewer sleep assets.

### Light and Dark Appearances

A theme can ship two complete asset sets instead of publishing two theme IDs. Keep the light set in `assets/` as usual, add a sibling directory (for example `assets-dark/`), and declare it in `theme.json`:

```json
"appearance": {
  "dark": { "assetsDir": "assets-dark" }
}
```

- `assetsDir` must be a single directory name (`A–Z`, `a–z`, `0–9`, `_`, `-`; up to 64 characters) directly inside the theme folder. It cannot be `assets` (case-insensitive) or a symbolic link.
- The dark directory must mirror every regular file in `assets/` at the same relative path. Extra dark-only files are allowed but unused; top-level extra SVGs are still sanitized and their raster references are checked, so a missing image in one of them also makes the whole dark set unavailable. There is no per-file fallback to the light set.
- Raster files referenced by dark SVGs must also live in the dark directory. Clawd sanitizes the dark SVGs into a separate cache; if a referenced image is missing there, the whole dark set is treated as unavailable.
- If anything above is wrong, Clawd silently keeps using the light set and logs one `dark appearance unavailable` warning per load. A missing raster also produces the cache layer's existing `Missing raster dependency` warning. The theme still loads — `strict` mode does not make an incomplete dark directory fatal.
- Dark support applies to external themes only. Built-in themes ignore `appearance`.
- Older Clawd versions do not know this field. They ignore it and load `assets/`, so declaring a dark directory does **not** require raising `minAppVersion`.
- Users choose **Follow system**, **Light**, or **Dark** in **Settings → Theme → [your theme] → Appearance**. A missing preference follows the operating system, and the switch only appears when the dark set is usable.

Run `node scripts/validate-theme.js <theme-dir>` before publishing: the validator additionally checks the directory name, completeness, and dark SVG raster references.

### Sounds

Themes can map logical sound names to files in a sibling `sounds/` directory:

```json
"sounds": {
  "complete": "complete.mp3",
  "confirm": "confirm.mp3",
  "error": "error.ogg"
}
```

- Built-in logical names are `complete` and `confirm`
- Additional names are allowed, but only code paths that call that sound name will play them
- Set a sound value to `null` to disable it for the theme
- User overrides in `Settings...` -> `Animation Overrides` -> `Sounds` are stored separately and do not edit the theme package

### Object Scale

Fine-tune rendered size relative to viewBox. Defaults work for most themes:

```json
"objectScale": {
  "widthRatio": 1.9,
  "heightRatio": 1.3,
  "offsetX": -0.45,
  "offsetY": -0.25
}
```

For mixed-format themes where individual files need small alignment fixes, `objectScale.fileScales` and `objectScale.fileOffsets` can tune a specific asset by filename. See `themes/calico/theme.json` for a larger APNG example.

### File-Specific ViewBoxes

Most themes use one root `viewBox` for every normal-mode asset. If one asset uses a different logical canvas, declare it in `fileViewBoxes`:

```json
"fileViewBoxes": {
  "mini-crabwalk.svg": { "x": -32, "y": -24, "width": 88, "height": 72 }
}
```

This is mainly for special transition assets. Prefer one shared canvas unless a specific file truly needs a different coordinate system.

### Layout Normalization

If two themes have very different visible body heights even though the window size is the same, add a `layout` block. This lets Clawd align the character by visible body area and baseline instead of the raw file canvas:

```json
"layout": {
  "contentBox": { "x": -4, "y": -3, "width": 23, "height": 20 },
  "centerX": 7.5,
  "baselineY": 17,
  "visibleHeightRatio": 0.58,
  "baselineBottomRatio": 0.05
}
```

- `contentBox` — the visible body area in viewBox units, not the whole exported canvas. Settings also frames the theme card thumbnail with it: measured against the preview file's own `fileViewBoxes` entry when that file has a valid one and the content box fits inside it, and against the root `viewBox` otherwise
- `centerX` — the horizontal anchor inside the viewBox
- `baselineY` — the standing baseline inside the viewBox
- `visibleHeightRatio` — the height of `contentBox` as a fraction of the window height (default `0.58`). See [Character Size](#character-size) for how to pick it
- `baselineBottomRatio` — distance from the baseline to the bottom of the window

Mini mode still uses the existing `objectScale` + per-file offsets, so this is mainly for normal mode alignment.

The theme card's preview file is the optional top-level `preview` when you declare one, and `states.idle[0]` otherwise; a variant card uses the variant's own `preview` (or its first `idleAnimations` file) when that asset exists, and is framed by that file. Point `preview` at a file whose canvas contains `contentBox` — a file drawn on a smaller canvas makes the card fall back to the root `viewBox`.

### Character Size

The size slider sets the window size, not the character size. How much of that window the character fills is up to the theme, so two themes can look very different at the same slider position. To match the built-in themes:

- Make `contentBox` hug the idle pose: measure the pose's visible bounding box in viewBox units. Transparent canvas margins are not part of the body.
- Aim for that bounding box to have `sqrt(width × height)` at about 36% of the window's side length. Clawd, Calico and Cloudling all sit within a few percent of that.
- With a tight `contentBox`, that works out to `visibleHeightRatio ≈ 0.36 × sqrt(contentBox.height / contentBox.width)`:

  | Tight `contentBox`, height : width | `visibleHeightRatio` |
  |---|---|
  | wide, 1 : 1.5 | about 0.29 |
  | square, 1 : 1 | about 0.36 |
  | standing figure, 1.5 : 1 | about 0.44 |

- Do not copy `0.58` from the example above onto a tight `contentBox`. Clawd's own `contentBox` is about twice as tall as its body, which is why its ratio is that large. With a box that hugs the body, `0.58` makes the character clearly too large: about 1.6 times the built-in size for a square pose, and close to twice for a wide one.
- The formula is a starting point. Check the result next to Clawd at the same slider position and nudge the ratio until the two appear about the same size. Every normal-mode state scales with this ratio. Once the pet is in mini mode, the ratio no longer applies.

## Asset Guidelines

### Supported Formats

| Format | Best for | Eye tracking | Notes |
|--------|----------|-------------|-------|
| SVG | Idle states, all animations | Yes (with IDs) | Infinite scale, CSS animations |
| APNG | Frame animations | No | Best quality, alpha channel |
| GIF | Pixel art animations | No | Binary transparency only |
| WebP | Photo-style animations | No | Good compression |
| PNG | Static poses | No | Good for single-frame non-tracked states |
| JPG / JPEG | Static poses without transparency | No | Fine for opaque or composited artwork |

### Minimal Static Theme Example

If you only have still artwork, that is fine. A theme with single-frame PNG / WebP / JPG / JPEG files is a first-class path now. The simplest authoring recipe is:

- set `eyeTracking.enabled` to `false`
- set `miniMode.supported` to `false` unless you really drew all 8 mini states
- use one real file each for `idle`, `thinking`, `working`, and `sleeping`
- add `sleepSequence.mode: "direct"` if you do not want to draw `yawning` / `dozing` / `collapsing` / `waking`
- use `fallbackTo` on interruption states when one still image is enough

Example:

```json
"eyeTracking": {
  "enabled": false,
  "states": []
},
"sleepSequence": {
  "mode": "direct"
},
"states": {
  "idle": ["idle.jpg"],
  "thinking": ["thinking.jpg"],
  "working": ["working.jpg"],
  "attention": ["happy.jpg"],
  "error": { "fallbackTo": "attention" },
  "notification": { "fallbackTo": "attention" },
  "sleeping": ["sleeping.jpg"]
},
"miniMode": {
  "supported": false
}
```

### Canvas Size

All assets should share the same logical canvas defined by `viewBox`. For raster formats (GIF/APNG/WebP):
- Export at 2x-3x the viewBox dimensions for crisp rendering
- Example: viewBox 45x45 → export GIFs at 90x90 or 135x135 pixels
- Keep the character positioned consistently across all frames

### SVG Eye Tracking Structure

For SVGs that need eye tracking, include these groups with exact IDs:

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="-15 -25 45 45">
  <!-- Bottom layer: shadow (optional) -->
  <g id="shadow-js" style="transform-origin: 7.5px 15px">
    <ellipse cx="7.5" cy="16" rx="6" ry="1.5" fill="rgba(0,0,0,0.15)"/>
  </g>

  <!-- Middle layer: character body (optional, enables lean effect) -->
  <g id="body-js">
    <!-- Your character body here -->
  </g>

  <!-- Top layer: eyes (required for eye tracking) -->
  <g id="eyes-js">
    <!-- Your character eyes here -->
  </g>
</svg>
```

## Validation

Run the validator before distributing your theme:

```bash
node scripts/validate-theme.js path/to/your-theme
```

The validator checks:
- `theme.json` schema (required fields, types, schemaVersion)
- Asset file existence (all referenced files)
- Eye tracking SVG structure (required IDs)
- Mini mode completeness when `miniMode.supported=true`
- Hit box configuration
- Variant patch structure when `variants` are declared

## Debugging Tips

- **Theme not appearing in Settings?** Check that `theme.json` is valid JSON (no trailing commas, no comments — use `_comment` fields instead), and that the folder containing it is directly under the user themes directory
- **Assets not loading?** Check file names match exactly (case-sensitive on Linux/macOS)
- **Eye tracking not working?** Verify your SVG has `id="eyes-js"` on the eye group, and `eyeTracking.enabled` is `true`
- **Character jumping between states?** Ensure all assets share the same canvas size and character position
- **Animation not looping?** GIF/APNG must be set to loop; SVG CSS `@keyframes` need `infinite` iteration
- **Scripted SVG animation not running?** External theme SVG scripts are intentionally stripped. Use CSS animation, APNG/GIF/WebP, or contribute a built-in theme if trusted scripted runtime is required.

## Distribution

To submit your theme for the downloadable catalog, follow [Contributing external themes](contributing-themes.md) ([中文版](contributing-themes.zh-CN.md)). Proposals and reviews start in the `clawd-on-desk` application repository; accepted packages are published separately through `clawd-themes`. You can also distribute independently using the options below.

### As a GitHub repository
1. Create a repo with your theme folder structure
2. Users clone/download to their themes directory
3. Include a screenshot or GIF preview in your README

### As a zip file
1. Zip the theme folder (the folder containing `theme.json`)
2. Users extract to `{userData}/themes/`
   - Windows: `%APPDATA%/clawd-on-desk/themes/`
   - macOS: `~/Library/Application Support/clawd-on-desk/themes/`
   - Linux: `~/.config/clawd-on-desk/themes/`

## Theme Installation (User Side)

1. Download/clone the theme to the themes directory (see paths above)
2. In `Settings...` -> `Theme`, check the capability badges (`Tracked idle`, `Animated idle`, `Static theme`, `Mini`, `Direct sleep`, `Fine motion`, `No reactions`) to confirm what the theme supports
3. Select the theme card. The theme appears by its `name` field from `theme.json`.
4. Restart Clawd only if a newly copied theme folder does not appear yet.

> **Security note:** Third-party SVG files are automatically sanitized — `<script>`, event handlers, and `javascript:` URLs are stripped before rendering.
