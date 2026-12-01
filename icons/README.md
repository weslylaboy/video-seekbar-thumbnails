# Icons

The icon is a small video screen, a progress bar with a gold marker, and
a little picture of a sun and mountains.

icon.svg is the source (32 x 32). The PNG files from 32 to 512 are made
from this file. icon-16.svg is a sharper drawing for the 16 pixel size.
The light files (icon-light.svg and the light PNGs) are a light version.
The manifest uses the dark ones.

icon-16.png to icon-128.png go in the manifest.
icon-256.png and icon-512.png are for the store. AMO wants a square PNG,
at least 128 x 128. 512 is a good size to upload.

The PNG files were made with CairoSVG. To rebuild one:

```sh
python3 -c "import cairosvg; cairosvg.svg2png(url='icon.svg', write_to='icon-128.png', output_width=128, output_height=128)"
```
