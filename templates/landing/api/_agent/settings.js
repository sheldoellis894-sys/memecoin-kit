// Site settings the moderator switches on /admin (api/admin.js), kept in ${PROJECT}/settings.json in the site's store.
//   demo  "Holder preview" on the page: golden decorations without a wallet check. Off when the file is missing.
// Visitors' pages read them with GET /api/street?settings (api/street.js).
export const settingsPath = (env) => `${env.PROJECT}/settings.json`;

/** The settings, everything off when there is no store, no file or a damaged file. */
export async function readSettings(env, store) {
  try { const t = store ? await store.read(env, settingsPath(env)) : null; const j = t ? JSON.parse(t) : {}; return { demo: j.demo === true }; }
  catch { return { demo: false }; }
}
