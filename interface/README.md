# ArtScape Interface

A web map for exploring urban art in Seattle. You can search and filter through murals, mosaics, sculptures and graffiti, view details, save favorite artworks, and generate walking tours.

Live site: https://makeabilitylab.cs.washington.edu/public/urban-art/

## Run It Yourself

1. Copy `js/config.example.js` to `js/config.js` and add your own Mapbox public token (it starts with `pk.`).
2. Start a local web server in this folder (e.g., `python3 -m http.server 8000`).
3. Open `http://localhost:8000` in a browser.

The artwork photos are not included in this repository. The example config loads them from the live site so they will still appear when you run it locally.
