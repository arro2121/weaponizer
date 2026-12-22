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

## The AI forge

The AI forge works straight away using Cloudflare's own AI models. Cloudflare gives a free amount of AI use every day; when it runs out, forging pauses until the next day.

For the best weapons (Claude), add an Anthropic API key: in the Cloudflare dashboard open the weaponizer project › Settings › Variables and Secrets › Add, type Secret, name `ANTHROPIC_API_KEY`, and paste the key from https://console.anthropic.com. Every forge anyone does is then billed to that key, so set a spending limit in the Anthropic console first.
