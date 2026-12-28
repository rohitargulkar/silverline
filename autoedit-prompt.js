// What Claude is told for Auto Edit. Claude sees the whole photo and answers with
// Silverline settings (JSON). Nothing is painted by AI: every value becomes a normal slider.

const CONTROLS = `GLOBAL CONTROLS (key: range — what it does in this editor)
- temp: 2000..50000 Kelvin white balance. Higher = warmer/more orange. The camera's as-shot value is given below.
- tint: -150..150. Positive = more magenta, negative = more green.
- exposure: -5..5 stops (0.33 = one third of a stop).
- contrast: -100..100 S-curve around mid grey.
- highlights: -100..100. Negative recovers bright areas (skies, lamps); positive brightens them.
- shadows: -100..100. Positive lifts dark areas; negative deepens them.
- whites: -100..100 sets the brightest point. blacks: -100..100 sets the darkest point (negative = deeper blacks).
- clarity: -100..100 midtone local contrast (texture and punch). Negative softens (skin, haze).
- vibrance: -100..100 boosts muted colours more than saturated ones. saturation: -100..100 all colours equally.
- curve: tone curve points [[x, y], ...] with x, y in 0..1, sorted by x, must include [0, y0] and [1, y1]. [[0,0],[1,1]] = no change.
- hsl: {"hue": [8 numbers], "sat": [8], "lum": [8]} each -100..100, bands in order: Red, Orange, Yellow, Green, Aqua, Blue, Purple, Magenta.
- sharpen: 0..150 (default 25). lumaNR: 0..100 luminance noise reduction. colorNR: 0..100 colour noise reduction.
- vignette: -100..100. Negative darkens the corners, positive lightens them.

LOCAL MASKS (optional, at most 4): Silverline finds the area, then applies your local values on top of the global ones.
- "select" is one of: "subject" (main subject), "people", "sky", "object" (put a short description in "what", e.g. "the frog statue"),
  "landscape" (put one of mountains, water, vegetation, ground, architecture, natural-ground in "what").
- "invert": true selects everything EXCEPT that area (e.g. invert subject = background).
- "adj" keys, all relative to the global edit: exposure -4..4 stops; contrast, highlights, shadows, clarity, saturation -100..100;
  temp -100..100 (warmer/cooler shift), tint -100..100.
Use a mask only where a part of the photo clearly needs different treatment (e.g. sky too bright, subject too dark).`;

const FORMAT = `Reply with ONLY one JSON object, no other text:
{
  "look": "one short sentence describing the edit you chose",
  "global": { "temp": ..., "tint": ..., "exposure": ..., "contrast": ..., "highlights": ..., "shadows": ..., "whites": ..., "blacks": ...,
              "clarity": ..., "vibrance": ..., "saturation": ..., "curve": [[0,0],[1,1]], "hsl": {"hue": [...], "sat": [...], "lum": [...]},
              "sharpen": ..., "lumaNR": ..., "colorNR": ..., "vignette": ... },
  "masks": [ { "name": "short label", "select": "...", "what": "...", "invert": false, "why": "...", "adj": { ... } } ]
}
Leave out any global key you want at its default (0, or the as-shot white balance). "masks" may be [].`;

function describe(info = {}) {
  const parts = [];
  if (info.make || info.model) parts.push(`Camera: ${[info.make, info.model].filter(Boolean).join(' ')}`);
  if (info.lens) parts.push(`Lens: ${info.lens}`);
  if (info.exposureTime) parts.push(`Shutter: ${info.exposureTime >= 1 ? info.exposureTime + 's' : '1/' + Math.round(1 / info.exposureTime) + 's'}`);
  if (info.fNumber) parts.push(`Aperture: f/${info.fNumber}`);
  if (info.iso) parts.push(`ISO ${info.iso}`);
  if (info.asShotTemp) parts.push(`As-shot white balance: temp ${Math.round(info.asShotTemp)}, tint ${Math.round(info.asShotTint || 0)}`);
  return parts.join('. ');
}

const img = (b64) => ({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } });

// req: { jpegB64, info, style, previous?: { settings JSON }, resultJpegB64? }
function autoEditContent(req) {
  const style = String(req.style || '').trim().slice(0, 300);
  const intro = [
    'You are an expert photo editor working inside Silverline, a RAW editor like Lightroom.',
    'The image is the RAW file rendered with default settings (as-shot white balance, everything else at 0).',
    describe(req.info) + '.',
    'Decide how to edit it so it looks amazing: well exposed, vivid where it should be, with depth, light that leads the eye and a clear subject.',
    'Be confident: the result should look clearly better than the original, like a skilled photographer\'s final edit, not a timid nudge.',
    'Judge each part of the photo (subject, sky, shadows, highlights, background) and what it needs.',
    'Protect highlights and skin tones, avoid halos, crushed blacks, neon colours or an over-processed look.',
    style ? `The photographer asked for this style: "${style.replace(/"/g, "'")}". Follow it.` : 'No particular style was requested: aim for a polished, true-to-life look.',
  ].join('\n');
  if (!req.previous) return [img(req.jpegB64), { type: 'text', text: `${intro}\n\n${CONTROLS}\n\n${FORMAT}` }];
  // Second pass: Claude checks its own result and corrects it.
  return [
    { type: 'text', text: 'Image 1: the photo with default settings.' }, img(req.jpegB64),
    { type: 'text', text: 'Image 2: the same photo with your edit applied.' }, img(req.resultJpegB64),
    { type: 'text', text: `${intro}\n\n${CONTROLS}\n\nThese are the settings you chose:\n${JSON.stringify(req.previous)}\n\n` +
      'Look at image 2 critically, part by part. Fix anything that is too much, too little, or off in colour.' +
      ' Keep the same masks in the same order (you may change their adj values; to drop one set "remove": true; do not add new ones).' +
      ` Return the complete corrected settings.\n\n${FORMAT}` },
  ];
}

module.exports = { autoEditContent };
