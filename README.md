# Silverline

A personal RAW photo editor for the Mac. It has a Library module (rate, flag, filter), a Develop module (sliders, curve, HSL, crop), export, and an **AI object edit** that changes only the part you brush.

Built for Sony a6400 `.ARW`, and opens `.DNG` too (tested with an iPhone ProRAW DNG). Other RAW formats that macOS can read (CR3, NEF, …) should also open; those are untested. Import a folder, pick single RAW/DNG files, or drag files or folders onto the window.

![Develop module](docs/develop.png)

![How it works](docs/how-it-works.svg)

## Run it

```bash
cd ~/raw-editor && npm start
```

The first start compiles the small Swift helper (`bin/rawtool`), which takes a few seconds. Then click **Import Folder…** and pick a folder of RAW files.

## What's in this version

| Module | Features |
|---|---|
| Library | folder import, thumbnails, grid and loupe, ★ ratings, pick/reject flags, filter, multi-select, metadata panel |
| Develop | white balance (temp/tint + picker), exposure, contrast, highlights, shadows, whites, blacks, vibrance, saturation, point tone curve, HSL (8 colours), sharpening, noise reduction, vignette, crop with aspect ratios, straighten, presets (5 built-in + your own), history panel, undo/redo, before/after and split view, 1:1 zoom, live histogram, copy/paste settings |
| Export | JPEG (quality), PNG or TIFF (8 or 16-bit), full size or long edge, camera EXIF kept, batch export from Library |
| AI object edit | brush a mask, type what to change, and the result comes back as a layer you can switch off, undo or delete |

Edits never touch the RAW file. They are saved in a hidden `.silverline` folder next to your photos (`DSC00087.ARW.json`, plus the AI layer PNGs).

## Shortcuts

| Key | Action | Key | Action |
|---|---|---|---|
| G / E / D | Grid / loupe / develop | ← → | Previous / next |
| 0–5 | Rating | P / X / U | Pick / reject / unflag |
| \\ | Before / after | Y | Side-by-side before/after |
| Z or click | Zoom 100% / fit | R | Crop & straighten |
| W | White balance picker | B | AI brush (⌥ erases, `[` `]` size) |
| ⌘Z / ⇧⌘Z | Undo / redo | ⇧⌘C / ⇧⌘V | Copy / paste settings |
| ⇧⌘E | Export | ⇧⌘I | Import folder |
| Tab / ⇧Tab | Hide panels | ? | All shortcuts |

Double-click a slider's name to reset it.

## AI object edit

1. In Develop, press **B** and brush over the object. Include the space it should grow into. For "taller", paint above it too.
2. Type the change, e.g. *make the statue a little taller*, and press **Generate**.
3. After about 30–60 seconds it shows up under **AI layers**.

How it works:

- It goes through the **Codex CLI in your ChatGPT app**, so it uses your ChatGPT plan. There is no API key and no per-edit bill. Each edit does count toward your plan's usage limits.
- Only three images leave your Mac: the crop around your brush, its mask, and a 1024-px copy of the whole photo for lighting and perspective.
- The app shifts and colour-matches the result to fit. Then it blends it in **only inside the brush**, with the soft edge falling inside the brushed area.
- Every pixel outside the brush is copied from the original. The test checks this at full resolution: 0 of about 21 million outside pixels changed.
- AI layers sit *under* the develop sliders, so changing exposure afterwards also changes the edited object.

| Before (layer off) | After: "make the frog statue noticeably taller" |
|---|---|
| ![](docs/ai-before.png) | ![](docs/ai-after.png) |

Brush the whole object if you can. If you brush only half a statue, the model may redraw the whole statue inside that half, and it won't line up at the brush edge.

## Tests

```bash
npm test
```

This runs the real app on a throwaway profile. It checks the library, sliders, undo, presets, crop, JPEG and 16-bit TIFF export, and EXIF.

```bash
node test/run.js --ai
```

This also runs one real AI edit and the pixel-identity check, and uses one edit of your ChatGPT plan. Put at least one RAW file in `samples/` first.

## Files

```
main.js            Node side: files, sidecars, Swift helper, export, Codex call
preload.js         the only bridge between window and Node
native/rawtool.swift  RAW decode (Apple Core Image), thumbnails, metadata, JPEG/PNG/TIFF writing
renderer/gl.js     GPU pipeline: AI layer compositing + develop shader
renderer/app.js    UI: modules, panels, tools, shortcuts, export, AI flow
renderer/ai.js     region choice, masks, feathering, alignment and colour match
renderer/settings.js  defaults, white balance maths, tone curve, presets
test/              end-to-end test driving the real window
```

## Known limits

- Noise reduction runs at decode, so it updates when you let go of the slider, not while you drag.
- AI results come back at most about 1536 px. A very large brushed area can look softer than the rest of the photo.
- There are no local adjustment masks (gradients, radial, brush) for sliders yet.
- No lens profile picker: Apple's engine applies its own lens correction automatically.
