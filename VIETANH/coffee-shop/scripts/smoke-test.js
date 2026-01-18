const http = require('http');
const querystring = require('querystring');
const EXPLICIT_PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : null;
const PORT_RANGE_START = process.env.SMOKE_PORT_START ? parseInt(process.env.SMOKE_PORT_START, 10) : 3001;
const PORT_RANGE_SIZE = process.env.SMOKE_PORT_SIZE ? parseInt(process.env.SMOKE_PORT_SIZE, 10) : 10;
const HOSTS = (process.env.SMOKE_HOSTS || '127.0.0.1,localhost')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

let activePort = EXPLICIT_PORT;
let activeHost = null;

let cookieJar = [];
function storeCookies(res) {
  const sc = res.headers['set-cookie'];
  if (!sc) return;
  const cookies = Array.isArray(sc) ? sc : [sc];
  if (cookies.length) {
    for (const c of cookies) {
      const kv = c.split(';')[0];
      // replace or push
      const key = kv.split('=')[0];
      const exists = cookieJar.findIndex(x => x.startsWith(key + '='));
      if (exists >= 0) cookieJar[exists] = kv; else cookieJar.push(kv);
    }
  }
}

function cookieHeader() {
  return cookieJar.join('; ');
}

function doRequest(method, path, headers = {}, body = null, follow = true) {
  return new Promise((resolve) => {
    if (!activePort) {
      resolve({ error: 'no-port' });
      return;
    }
    if (!activeHost) {
      resolve({ error: 'no-host' });
      return;
    }
    const mergedHeaders = Object.assign({ Accept: 'text/html' }, headers);
    const opts = { hostname: activeHost, port: activePort, path, method, headers: mergedHeaders, timeout: 5000 };
    if (cookieJar.length) opts.headers = Object.assign({}, opts.headers, { Cookie: cookieHeader() });
    const req = http.request(opts, (res) => {
      let chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', async () => {
        const bodyStr = Buffer.concat(chunks).toString('utf8');
        storeCookies(res);
        if (follow && (res.statusCode === 302 || res.statusCode === 301) && res.headers.location) {
          // follow relative location
          const loc = res.headers.location;
          try {
            const next = await doRequest('GET', loc, {}, null, false);
            resolve(next);
            return;
          } catch (e) {
            resolve({ status: res.statusCode, headers: res.headers, body: bodyStr });
            return;
          }
        }
        resolve({ status: res.statusCode, headers: res.headers, body: bodyStr });
      });
    });
    req.on('error', (err) => resolve({ error: (err && err.message) ? err.message : String(err || 'error') }));
    req.on('timeout', () => { req.abort(); resolve({ error: 'timeout' }); });
    if (body) req.write(body);
    req.end();
  });
}

function probePort(hostname, p) {
  return new Promise((resolve) => {
    const hint = process.env.SMOKE_APP_HINT || '0.1 Coffee';
    const opts = { hostname, port: p, path: '/', method: 'GET', headers: { Accept: 'text/html' }, timeout: 1200 };
    const req = http.request(opts, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk.toString('utf8');
        if (body.length > 4096) body = body.slice(0, 4096);
      });
      res.on('end', () => {
        // Ensure we are hitting the expected app, not some other service.
        const ok = typeof res.statusCode === 'number' && body.includes(hint);
        resolve(ok);
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.abort(); resolve(false); });
    req.end();
  });
}

async function detectPort() {
  if (activePort && !activeHost) activeHost = HOSTS[0] || '127.0.0.1';
  if (activePort && activeHost) return activePort;
  for (let p = PORT_RANGE_START; p < PORT_RANGE_START + PORT_RANGE_SIZE; p++) {
    for (const h of HOSTS) {
      // eslint-disable-next-line no-await-in-loop
      const ok = await probePort(h, p);
      if (ok) {
        activePort = p;
        activeHost = h;
        return activePort;
      }
    }
  }
  return null;
}

async function run() {
  await detectPort();
  if (!activePort) {
    console.error(`No server detected on ports ${PORT_RANGE_START}-${PORT_RANGE_START + PORT_RANGE_SIZE - 1}. Start the app first, or set PORT.`);
    process.exit(2);
  }
  console.log('Running extended smoke tests against http://' + (activeHost || 'localhost') + ':' + activePort);

  // 1) GET /
  const home = await doRequest('GET', '/');
  console.log('/', '->', home.status || home.error);
  if (home.error) process.exit(2);

  // 2) Register new test user (if already exists, we'll login)
  const ts = Date.now();
  const testEmail = `smoke${ts}@example.local`;
  const regBody = querystring.stringify({ name: 'smoke', email: testEmail, password: 'pass123' });
  const reg = await doRequest('POST', '/auth/register', { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(regBody) }, regBody);
  console.log('/auth/register ->', reg.status || reg.error);

  // 3) Login
  const loginBody = querystring.stringify({ email: testEmail, password: 'pass123' });
  const login = await doRequest('POST', '/auth/login', { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(loginBody) }, loginBody);
  console.log('/auth/login ->', login.status || login.error);
  if (login.error || (login.status && login.status >= 400)) {
    console.error('Login failed — aborting smoke test');
    process.exit(3);
  }

  // 3b) RBAC: regular user must NOT access admin
  const adminAsUser = await doRequest('GET', '/admin', {}, null, false);
  console.log('/admin (as user) ->', adminAsUser.status || adminAsUser.error);
  if (adminAsUser.error) process.exit(4);
  if (adminAsUser.status !== 403) {
    console.error('Expected /admin to be 403 for regular user');
    console.error('Got:', { status: adminAsUser.status, location: adminAsUser.headers && adminAsUser.headers.location });
    process.exit(4);
  }

  // 4) Discover a product id to add to cart by scanning /products and product page for form action
  let productId = 1;
  try {
    const prodList = await doRequest('GET', '/products');
    const m = prodList.body && prodList.body.match(/href="\/products\/(.*?)"/);
    if (m && m[1]) {
      const slug = m[1].split('"')[0];
      // fetch product page
      const ppage = await doRequest('GET', '/products/' + slug);
      const match = ppage.body && ppage.body.match(/action="\/cart\/add\/(\d+)"/);
      if (match && match[1]) productId = match[1];
    }
  } catch (e) { /* fallback to 1 */ }
  const addBody = querystring.stringify({ qty: 1, size: '', toppings: '', sweetness: '' });
  const add = await doRequest('POST', `/cart/add/${productId}`, { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(addBody) }, addBody);
  console.log(`/cart/add/${productId} ->`, add.status || add.error);

  // 5) Get /cart
  const cart = await doRequest('GET', '/cart');
  console.log('/cart ->', cart.status || cart.error);

  // 5b) Deterministic chatbot check (rule-based endpoint)
  const chatRuleBody = JSON.stringify({ message: 'giờ mở cửa' });
  const chatRule = await doRequest('POST', '/chat', { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(chatRuleBody), 'Accept': 'application/json' }, chatRuleBody, false);
  console.log('/chat ->', chatRule.status || chatRule.error);
  try {
    const parsed = JSON.parse(chatRule.body || '{}');
    const reply = parsed && parsed.reply ? String(parsed.reply) : '';
    if (!reply || (!reply.includes('07') && !reply.includes('22'))) {
      console.error('Unexpected deterministic chatbot reply:', reply);
      process.exit(4);
    }
  } catch (e) {
    console.error('Deterministic chatbot JSON parse failed');
    process.exit(4);
  }

  // 5c) AI chatbot check (reply must be non-empty)
  const chatAiBody = JSON.stringify({ message: 'giờ mở cửa' });
  const chatAi = await doRequest('POST', '/chat/ai', { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(chatAiBody), 'Accept': 'application/json' }, chatAiBody, false);
  console.log('/chat/ai ->', chatAi.status || chatAi.error);
  try {
    const parsed = JSON.parse(chatAi.body || '{}');
    const reply = parsed && parsed.reply ? String(parsed.reply) : '';
    if (!reply || reply.length < 2) {
      console.error('Unexpected AI chatbot reply:', reply);
      process.exit(4);
    }
  } catch (e) {
    console.error('AI chatbot JSON parse failed');
    process.exit(4);
  }

  // 6) Checkout
  const checkoutBody = querystring.stringify({ address: '123 Test St', phone: '0123456789' });
  const checkout = await doRequest('POST', '/cart/checkout', { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(checkoutBody) }, checkoutBody);
  console.log('/cart/checkout ->', checkout.status || checkout.error);

  // 7) Logout and login as admin, then admin should access /admin
  const logout = await doRequest('GET', '/auth/logout');
  console.log('/auth/logout ->', logout.status || logout.error);
  const adminLoginBody = querystring.stringify({ email: 'admin@coffee.local', password: 'admin123', admin: 1 });
  const adminLogin = await doRequest('POST', '/auth/login', { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(adminLoginBody) }, adminLoginBody);
  console.log('/auth/login (admin) ->', adminLogin.status || adminLogin.error);
  const adminHome = await doRequest('GET', '/admin');
  console.log('/admin (as admin) ->', adminHome.status || adminHome.error);

  const adminMenu = await doRequest('GET', '/admin/menu');
  console.log('/admin/menu (as admin) ->', adminMenu.status || adminMenu.error);

  const failures = [home, login, add, cart, chatRule, chatAi, checkout, logout, adminLogin, adminHome, adminMenu].filter(r => r.error || (r.status && r.status >= 400));
  if (failures.length) {
    console.error('Some smoke steps failed:', failures.map(f => ({ status: f.status, error: f.error }))); process.exit(4);
  }
  console.log('Extended smoke test passed'); process.exit(0);
}

run();
