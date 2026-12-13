# Admin and kitchen panel

The panel is a static Vite build served under `/admin/`. Configure `public/runtime-config.js` with the API base URL before deployment. Administrators enter a JWT issued by a trusted identity provider; it is held in `sessionStorage` for the current browser tab and cleared when the user signs out or the API rejects it. Never put tokens in the runtime config or build environment.

Install with `pnpm install --frozen-lockfile`, then run `pnpm build`. The output is in `dist/`.
