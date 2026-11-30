// Packs one built project into a folder that runs on its own, for moving a site to the client's hosting.
//
//   set PROJECT=ullu&& npm run build && node scripts/pack-site.mjs      (Windows)
//   PROJECT=ullu npm run build && node scripts/pack-site.mjs             (macOS, Linux)
//
// Result: templates/landing/release/<project>/ with
//   dist/            the built pages and pictures
//   api/, src/lib/   only the server functions this project uses (config "server.functions") and the files they import
//   server/          the small Node server (server/serve.mjs) that serves dist/ and runs api/
//   package.json     only the packages those files need
//   .env.example, Dockerfile, README.md
// Nothing of the other projects goes in.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const project = process.env.PROJECT;
if (!project) { console.error('Set PROJECT, e.g. PROJECT=ullu'); process.exit(1); }
const here = process.cwd();
const config = JSON.parse(fs.readFileSync(path.resolve('../../projects', project, 'project.config.json'), 'utf8'));
if (!fs.existsSync('dist/index.html')) { console.error('No dist/: run "npm run build" with the same PROJECT first'); process.exit(1); }
const built = fs.readFileSync('dist/index.html', 'utf8');
if (!built.includes(config.name)) { console.error(`dist/ looks like another project (no "${config.name}" in it): build again with PROJECT=${project}`); process.exit(1); }

const out = path.resolve('release', project);
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
fs.cpSync('dist', path.join(out, 'dist'), { recursive: true });

// server functions and everything they import (relative imports are followed, packages are collected)
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const packages = new Set();
const copied = new Set();
function take(rel) {
  const norm = path.normalize(rel);
  if (copied.has(norm)) return;
  copied.add(norm);
  const src = path.resolve(here, norm);
  const text = fs.readFileSync(src, 'utf8');
  fs.mkdirSync(path.dirname(path.join(out, norm)), { recursive: true });
  fs.writeFileSync(path.join(out, norm), text);
  for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)) {
    const spec = m[1];
    if (spec.startsWith('.')) take(path.join(path.dirname(norm), spec));
    else if (!spec.startsWith('node:')) packages.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
  }
}
const functions = config.server?.functions || [];
// the city map of all houses (layout lights): the README names it in the numbers and in the checks after launch
const city = built.includes('data-ul-city-map');
for (const name of functions) {
  if (!fs.existsSync(`api/${name}.js`)) { console.error(`api/${name}.js not found`); process.exit(1); }
  take(`api/${name}.js`);
}
take('server/serve.mjs');

const deps = {};
for (const p of packages) deps[p] = pkg.dependencies?.[p] || pkg.devDependencies?.[p] || '*';
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({
  name: `${project}-site`, private: true, type: 'module', engines: { node: '>=22' },
  scripts: { start: 'node server/serve.mjs' }, dependencies: deps,
  // @vercel/blob brings an old zod through Vercel's sign-in helper; `npm audit` reports it. The newer zod is taken instead
  // (the helper runs only on Vercel; a site on its own server keeps its data in files and never loads it)
  ...(packages.has('@vercel/blob') ? { overrides: { zod: '^4.6.7' } } : {}),
}, null, 2) + '\n');
// package-lock.json pins the exact versions of those packages: every install (npm ci, the Docker image) gets the same code
fs.rmSync(path.join(out, 'package-lock.json'), { force: true });
if (packages.size) execSync('npm install --package-lock-only --ignore-scripts --no-audit --no-fund', { cwd: out, stdio: 'inherit' });

const street = functions.includes('street');
fs.writeFileSync(path.join(out, '.env.example'), [
  `PROJECT=${project}`,
  'PORT=3000',
  'HOST=127.0.0.1',
  ...(functions.length ? [
    '# where the site keeps its small data files (the street of houses): a folder the server may write to',
    'STORE=file',
    'DATA_DIR=./data',
    ...(street ? [
      '# required: a long random string, 16 characters or more (the server does not start without it); visitor ids are stored only as hashes made with it. Never change it after launch',
      'STREET_SALT=',
      '# optional: words not allowed in names on the street, comma separated',
      'STREET_BLOCK=',
      '# optional: how hard the check is that a browser passes before its first house goes on the street',
      '# (empty = 16, about a second on a phone; 0 turns it off; more than 18 is slow on old phones)',
      'STREET_PROOF_BITS=',
    ] : []),
    '# the visitor address comes from X-Forwarded-For only when the request comes from a proxy on this machine or in the',
    '# private network (nginx, Docker). 1 = always trust it (a proxy on another public address), 0 = never',
    'TRUST_PROXY=',
  ] : []),
  ...(functions.includes('admin') ? [
    '# the moderator page /admin: one password, at least 16 characters and at least 8 different ones: Latin letters, digits and symbols (without it the page is off). Keep it secret',
    'ADMIN_PASSWORD=',
  ] : []),
  // settings of this project's own functions: config "server.env": [{ "key": "NAME", "note": "what it is" }]
  ...(config.server?.env || []).flatMap((e) => [`# ${e.note || ''}`.trimEnd(), `${e.key}=`]),
  '',
].join('\n'));

// what never goes into a Docker image: the settings with the salt and every copy of them (.env.local, .env.bak …),
// the data of the street, installed packages. Only the empty .env.example goes in
fs.writeFileSync(path.join(out, '.dockerignore'), ['.env*', '!.env.example', 'data', 'node_modules', '*.log', ''].join('\n'));

fs.writeFileSync(path.join(out, 'Dockerfile'), [
  'FROM node:24-alpine',
  'WORKDIR /app',
  'COPY package.json package-lock.json ./',
  'RUN npm ci --omit=dev',
  'COPY . .',
  '# the site runs as the unprivileged user "node"; only the data folder is writable for it',
  'RUN mkdir -p /data && chown node:node /data',
  'USER node',
  'ENV HOST=0.0.0.0 PORT=3000 STORE=file DATA_DIR=/data',
  'VOLUME /data',
  'EXPOSE 3000',
  'CMD ["node", "server/serve.mjs"]',
  '',
].join('\n'));

// the page nginx shows while the site's process is down or restarting (step 4 of the README): the 404 page of the site
// with other words, so it looks like the site
{
  const nf = path.join(out, 'dist', '404.html');
  if (fs.existsSync(nf)) {
    const se = { title: 'Back in a minute', text: 'The site is restarting. Try again in a minute', button: 'Try again', ...(config.serverError || {}) };
    const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
    const nfw = { title: 'Page not found', text: 'This address is not on the site', button: 'Back to the home page', ...(config.notFound || {}) };
    let page = fs.readFileSync(nf, 'utf8');
    for (const k of ['title', 'text', 'button']) page = page.split(`>${esc(nfw[k])}<`).join(`>${esc(se[k])}<`);
    page = page.replace(/<title>[^<]*<\/title>/, `<title>${esc(se.title)} · ${esc(config.name)}</title>`).replace('>404<', '>&#8635;<');
    fs.writeFileSync(path.join(out, 'dist', '50x.html'), page);
  }
}

const siteUrl = (config.url || '').replace(/\/+$/, '');
const domain = siteUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '') || 'example.com';

// the site address is written into the pages (link previews in X and Telegram, share texts);
// set-domain.mjs swaps it for another domain without a new build
fs.writeFileSync(path.join(out, 'site-url.txt'), siteUrl + '\n');
fs.writeFileSync(path.join(out, 'set-domain.mjs'), `// Puts the site on another domain without a new build: node set-domain.mjs https://your-domain.com
// It replaces the old address (site-url.txt) in every page and script in dist/, then remembers the new one.
import fs from 'node:fs';
import path from 'node:path';
const arg = (process.argv[2] || '').trim().replace(/\\/+$/, '');
if (!/^https:\\/\\/[a-z0-9.-]+\\.[a-z]{2,}$/i.test(arg)) { console.error('Usage: node set-domain.mjs https://your-domain.com'); process.exit(1); }
const old = fs.readFileSync('site-url.txt', 'utf8').trim();
if (!old) { console.error('site-url.txt is empty'); process.exit(1); }
let files = 0, hits = 0;
const walk = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
  const f = path.join(dir, e.name);
  if (e.isDirectory()) walk(f);
  else if (/\\.(html|js|css|json|xml|txt|webmanifest)$/i.test(e.name)) {
    const t = fs.readFileSync(f, 'utf8'); const n = t.split(old).length - 1;
    if (n) { fs.writeFileSync(f, t.split(old).join(arg)); files++; hits += n; }
  }
} };
walk('dist');
fs.writeFileSync('site-url.txt', arg + '\\n');
console.log(\`\${old} -> \${arg}: \${hits} places in \${files} files\`);
`);

fs.writeFileSync(path.join(out, 'README.md'), `# ${config.name} ($${config.ticker}) - website

A built website that runs on any Linux server with Node.js 22 or newer (24 LTS recommended), or with Docker. No build step is needed on the server.
Run exactly **one** process of the site: the limits and the queue of writes to the data files live inside that process.

## What is inside

- \`dist/\` - the pages, scripts and pictures
- \`server/serve.mjs\` - a small web server: serves \`dist/\` and runs the functions in \`api/\`
${functions.length ? `- \`api/\` - server functions: ${functions.map((f) => `\`/api/${f}\``).join(', ')}\n` : ''}- \`.env.example\` - settings; copy it to \`.env\` and fill it in
- \`set-domain.mjs\` - puts the site on your domain (step 2 below)

## 1. Server

Any Linux VPS (Ubuntu 22.04 or 24.04): 1 CPU, 1 GB RAM, 10 GB disk is plenty. Install Node.js 22 or newer (24 LTS recommended), nginx and certbot.
Node.js 20 gets no security fixes since April 2026: do not use it. Point your domain (DNS record A) to the server's IP.

Before anything else, close the server (once):

\`\`\`
sudo apt update && sudo apt -y upgrade && sudo apt -y install ufw fail2ban unattended-upgrades
sudo ufw allow OpenSSH && sudo ufw allow 80/tcp && sudo ufw allow 443/tcp && sudo ufw --force enable   # only SSH, HTTP and HTTPS are open
sudo dpkg-reconfigure -plow unattended-upgrades                                                          # security updates install themselves
sudo systemctl enable --now fail2ban                                                                     # bans addresses that guess SSH passwords
\`\`\`

Log in with an SSH key, then turn password logins off: in \`/etc/ssh/sshd_config\` set \`PasswordAuthentication no\` and \`PermitRootLogin prohibit-password\`, then \`sudo systemctl restart ssh\`. Keep the site's port (3000) closed to the internet: it listens on 127.0.0.1 only, nginx is the door.

## 2. Install

\`\`\`
sudo mkdir -p /srv/${project} && sudo cp -r ./* ./.env.example ./.dockerignore /srv/${project}/ && cd /srv/${project}
sudo node set-domain.mjs https://your-domain.com   # the pages are built for ${siteUrl || 'another address'}; this swaps it for yours
sudo npm ci --omit=dev                             # installs exactly the versions in package-lock.json
sudo cp .env.example .env && sudo chown root:root .env && sudo chmod 600 .env   # then fill in .env (below): sudo nano .env
sudo mkdir -p data && sudo chown www-data:www-data data && sudo chmod 700 data   # only the site's process reads and writes its data
\`\`\`
${functions.length ? `
Fill in \`.env\`:

${street ? `- \`STREET_SALT\` - a long random string (for example \`openssl rand -hex 32\`). Required: the server does not start without it. Set it once and never change it: every house on the street is tied to it
` : ''}${(config.server?.env || []).map((e) => `- \`${e.key}\` - ${e.note || ''}\n`).join('')}- ${functions.includes('admin') ? `\`ADMIN_PASSWORD\` - the password of the moderator page, 16 characters or more (at least 8 different ones), only Latin letters, digits and symbols (for example \`openssl rand -base64 24\`)
- ` : ''}\`DATA_DIR=./data\` - the folder with the site's data${street ? ' (the street: houses, bans, the moderation log)' : ''}. Back it up; never delete it on updates
- \`TRUST_PROXY\` - leave empty when nginx runs on the same server (as below)
` : ''}${functions.includes('admin') ? `
The moderator page is \`https://your-domain.com/admin\` (password = \`ADMIN_PASSWORD\`)${functions.includes('stats') ? `: Numbers - visits, game starts, shares, saves, Buy clicks${city ? ', city map opens' : ''} and contract copies by day, with a CSV file (no cookies, no personal data)` : ''}${street ? `${functions.includes('stats') ? '; ' : ': '}Street - remove a house, ban a browser, lift a ban (the house comes back), take a run of numbers off at once (after a flood of new houses), the log of actions` : ''}; Settings - ${street ? 'demo mode on or off (the "Holder preview" switch for visitors, off at launch) and ' : ''}a new admin password. Without \`ADMIN_PASSWORD\` the page is off.

Changing the password: Settings tab → "Change the admin password" (the current one, then the new one twice, 16+ characters). From then on only the new password opens the page, \`ADMIN_PASSWORD\` from \`.env\` stops working and every signed-in device is signed out. The new password is kept in \`data/\` as a hash, never as text. Forgot it? Put a new \`ADMIN_PASSWORD\` into \`.env\` and restart the service (\`sudo systemctl restart ${project}\`): the new \`ADMIN_PASSWORD\` works again.
` : ''}
## 3. Keep it running (systemd)

\`\`\`
# /etc/systemd/system/${project}.service
[Unit]
Description=${config.name} website
After=network.target

[Service]
WorkingDirectory=/srv/${project}
EnvironmentFile=/srv/${project}/.env
ExecStart=/usr/bin/node server/serve.mjs
Restart=always
User=www-data
# the site may write only to its data folder; the rest of the system is read-only for it
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/srv/${project}/data

[Install]
WantedBy=multi-user.target
\`\`\`

If Node is not in \`/usr/bin/node\`, put the path from \`which node\` into \`ExecStart\`.
\`sudo systemctl daemon-reload && sudo systemctl enable --now ${project}\`, then \`curl -I http://127.0.0.1:3000\` answers 200.
systemd reads \`.env\` itself (\`EnvironmentFile\`), so the file stays readable by root only.

## 4. HTTPS in front (nginx)

\`\`\`
# /etc/nginx/sites-available/${project}  (link it into sites-enabled)
server {
  listen 80;
  server_name your-domain.com;
  server_tokens off;
  client_max_body_size 64k;
  # security headers for every answer (the site sends most of them too; nginx keeps them when the site is down)
  add_header Strict-Transport-Security "max-age=31536000" always;
  add_header X-Content-Type-Options "nosniff" always;
  add_header Referrer-Policy "strict-origin-when-cross-origin" always;
  add_header Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=(), usb=()" always;
  # the page shown while the site restarts (dist/50x.html)
  error_page 502 503 504 /50x.html;
  location = /50x.html { root /srv/${project}/dist; internal; }
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
\`\`\`

\`sudo nginx -t && sudo systemctl reload nginx && sudo certbot --nginx -d your-domain.com\` - certbot adds HTTPS and the redirect from http.
Keep the site's port on 127.0.0.1 (as above): the server trusts X-Forwarded-For only from this machine or the private network.
The site compresses pages, styles and scripts itself (brotli or gzip), so nginx needs no gzip settings.
${functions.includes('admin') ? `
A second lock on the moderator page (recommended): only the moderator's own address may open it. Put this inside the same \`server { }\`, above \`location /\`, with the moderator's IP:

\`\`\`
  location ~ ^/(admin|api/admin) {
    allow 203.0.113.7;     # the moderator's IP; one line per address
    deny all;
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
\`\`\`

When the moderator has no fixed address, use a second password instead of \`allow\`/\`deny\`: \`sudo apt -y install apache2-utils && sudo htpasswd -c /etc/nginx/${project}-admin moderator\`, then \`auth_basic "Moderator"; auth_basic_user_file /etc/nginx/${project}-admin;\` in that location.
` : ''}

Behind Cloudflare or another CDN nginx sees the CDN's addresses, not the visitors', and the limits that count by address (${street ? 'houses a day, ' : ''}wrong admin passwords) would take many visitors for one. Give nginx the visitor's address: in \`http { }\` add \`real_ip_header CF-Connecting-IP;\` and one \`set_real_ip_from <range>;\` line for every range listed on https://www.cloudflare.com/ips/
${functions.includes('geo') ? `
Optional, the visitor's city${street ? ' on the house card' : ''}: nginx with the GeoIP2 module and a free city database (MaxMind GeoLite2 City or DB-IP Lite), passing \`X-Geo-Country\` and \`X-Geo-City\` to the site:

\`\`\`
geoip2 /usr/share/GeoIP/GeoLite2-City.mmdb { $geo_country country iso_code; $geo_city city names en; }   # in http { }
proxy_set_header X-Geo-Country $geo_country;   # in location / { }
proxy_set_header X-Geo-City $geo_city;
\`\`\`

Behind Cloudflare the country comes by itself (the city too with "Add visitor location headers" on). Without any of this everything works${street ? '; the card just has no city' : ', just without the city'}.
` : ''}
## Or with Docker

\`\`\`
docker build -t ${project} .
docker run -d --restart unless-stopped -p 127.0.0.1:3000:3000 -v ${project}-data:/data --env-file .env -e HOST=0.0.0.0 -e DATA_DIR=/data ${project}
\`\`\`

(\`-e HOST\` and \`-e DATA_DIR\` win over the same lines in \`.env\`: the site listens inside the container and keeps its data in the volume.) nginx in front as in step 4.

## Back up the data${street ? ' (the street)' : ''}

Everything the visitors made lives in \`data/\`. A copy every night, kept 14 days:

\`\`\`
sudo mkdir -p /var/backups/${project}
echo '15 3 * * * root tar -czf /var/backups/${project}/data-$(date +\\%F).tgz -C /srv/${project} data && find /var/backups/${project} -name "data-*.tgz" -mtime +14 -delete' | sudo tee /etc/cron.d/${project}-backup
\`\`\`

Copy the files somewhere off the server too (another machine, cloud storage). Check once that a copy really comes back:

\`\`\`
mkdir -p /tmp/restore-check && tar -xzf /var/backups/${project}/data-YYYY-MM-DD.tgz -C /tmp/restore-check && ls -la /tmp/restore-check/data
\`\`\`

To restore: \`sudo systemctl stop ${project}\`, put the \`data\` folder from the copy in place of \`/srv/${project}/data\` (owner \`www-data\`), \`sudo systemctl start ${project}\`.

## Check after launch

- \`https://your-domain.com\` opens${street ? `; the street loads; a house can be put on the street${city ? ' and appears on the city map' : ''}` : ''}
${functions.includes('admin') ? '- `https://your-domain.com/admin` opens with the password\n' : ''}- a link to the site pasted into X or Telegram shows the preview picture
- \`https://your-domain.com/no-such-page\` shows the site's own "not found" page
- \`curl -I https://your-domain.com\` shows \`strict-transport-security\` and \`x-content-type-options\`; \`http://\` redirects to \`https://\`
- from outside, \`http://your-domain.com:3000\` does not open (the port is closed)

## Update

Replace \`dist/\` and \`site-url.txt\` (and \`api/\`, \`server/\`, \`src/\` if they changed) with the ones from the new release, run \`node set-domain.mjs https://your-domain.com\` again (it does nothing when the release was already built for your domain), and restart the service. If \`package.json\` or \`package-lock.json\` changed, run \`sudo npm ci --omit=dev\` first. Never touch \`data/\` or \`.env\`.
`);

console.log(`Packed ${project} → ${path.relative(here, out)}`);
console.log(`  functions: ${functions.join(', ') || 'none'}; packages: ${[...packages].join(', ') || 'none'}`);
