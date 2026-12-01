# Icons

The mark is a rounded video tile, a seek rail with a gold playhead, and a
floating thumbnail card (sun and mountains) pointing at the playhead.

| File | Role |
| --- | --- |
| `icon.svg` | Source artwork (32×32 viewBox), dark tile. Render 32–512 from this. |
| `icon-16.svg` | Pixel-hinted 16×16 companion of the same mark. |
| `icon-light.svg`, `icon-light-16.svg` | Light-theme variants. Not used in the manifest: the dark tile with a light-blue border already reads on light and dark browser chrome. |
| `icon-16.png` … `icon-128.png` | Manifest icons. 16 px is rendered from `icon-16.svg`; the others from `icon.svg`. |
| `icon-256.png`, `icon-512.png` | Store listing icons. AMO asks for a square PNG or JPEG, at least 128×128 (512 is a good upload). |

PNGs were produced with [CairoSVG](https://cairosvg.org/). To rebuild:

```sh
python3 -c "import cairosvg; cairosvg.svg2png(url='icon.svg', write_to='icon-128.png', output_width=128, output_height=128)"
```
