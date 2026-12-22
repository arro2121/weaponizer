# Weaponizer on Cloudflare

This folder puts Weaponizer on the internet for anyone, at a free `workers.dev` address.

- `public/index.html` is the game.
- `worker.js` serves the game, runs the 1v1 match server, and (optionally) the AI forge.
- `wrangler.toml` tells Cloudflare how to set it up.

## Put it online

You need a computer (Windows, Mac or Linux) and a free Cloudflare account.

1. Install Node.js (the LTS version) from https://nodejs.org
2. Unzip this folder, then open a terminal in it.
3. Run `npm install`
4. Run `npx wrangler login` and approve the sign-in in your browser.
5. Run `npx wrangler deploy`

It prints your game's address, like `https://weaponizer.YOUR-NAME.workers.dev`. Send that to anyone.

To update the game later, replace `public/index.html` and run `npx wrangler deploy` again.

## Optional: turn on the AI forge

Without this, players get the free armory and the levels, and 1v1 works. The AI forge is hidden.

To turn it on, get an API key from https://console.anthropic.com, then run:

    npx wrangler secret put ANTHROPIC_API_KEY

and paste the key. Every forge anyone does on your site is billed to your key, so set a spending limit in the Anthropic console first.
