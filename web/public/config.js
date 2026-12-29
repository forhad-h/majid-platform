// Settings read when the map starts, not when it is built: the map image's nginx
// writes this file from its environment (OIDC_ISSUER, OIDC_CLIENT_ID), so one
// image serves every environment. In development it stays empty and the VITE_*
// values from .env apply.
window.__MAJID_CONFIG__ = {};
