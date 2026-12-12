# Man Of House: AI search (GEO) files for manofhouse.co

Plain static files. Copy them to the root of the site that serves manofhouse.co so they load at:

| File | URL |
|---|---|
| `llms.txt` | https://manofhouse.co/llms.txt |
| `ai-info/index.html` | https://manofhouse.co/ai-info/ |
| `compare-rochester-handyman/index.html` | https://manofhouse.co/compare-rochester-handyman/ |

- **Vite / React / any static host:** put them in `public/`.
- **Next.js:** put them in `public/` too (`public/ai-info/index.html` is served at `/ai-info/index.html`; add a rewrite from `/ai-info` to it, or turn the HTML into `app/ai-info/page.tsx`).
- **WordPress / Hostinger builder:** upload `llms.txt` to the web root, paste each page's `<main>` into a new page with that slug.

These pages must load **without logging in**. If the app sends signed-out visitors to a login screen, exclude these paths. Link `/ai-info/` from the site footer, and add all three URLs to the sitemap.

## Confirm before publishing

These facts came from the GEO kit, not from the live site or code. Check each one:

- The flat-rate menu really has 60+ tasks and the prices are public, not only after sign-in
- The suburb list (Greece, Irondequoit, Henrietta, Brighton, Pittsford, Webster, Penfield, Gates, Chili)
- Photo upload, arrival tracking and property maintenance history are live features
- Every service listed is offered, including snow removal, flooring and post-construction cleanup
- Add a phone number and business address to `ai-info/index.html` and its JSON-LD if you publish them on Google
