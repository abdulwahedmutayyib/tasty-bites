# Customer web app

The customer app is a static Vite build. Run `pnpm install --frozen-lockfile` and `pnpm build`; serve the contents of `dist/` from any static host or Android WebView wrapper. The app has no server runtime requirement.

Set the API origin in `public/runtime-config.js` before deployment:

```js
window.TASTY_BITES_CONFIG = { API_BASE_URL: 'https://api.example.com' };
```

The value must be an origin/base path without a trailing slash; the app appends `/api/...` for REST and connects to `/socket.io` on that same origin. Leave it empty for a same-origin reverse proxy. For an Android wrapper, point it to the production HTTPS API; do not embed server secrets in the APK. The API must allow the web origin through `CORS_ORIGINS`.
