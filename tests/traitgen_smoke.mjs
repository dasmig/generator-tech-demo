import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { verifyRequestApis } from './request_api_checks.mjs';

const site = path.resolve(process.argv[2] || '.');
const libraries = path.resolve(process.argv[3] || path.join(site, '..'));
const screenshots = process.env.DEMO_SCREENSHOT_DIR;
const chrome = process.env.CHROME_PATH || (process.platform === 'win32'
  ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  : 'google-chrome');
const profile = await mkdtemp(path.join(tmpdir(), 'traitgen-smoke-'));
const server = http.createServer(async (request, response) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  const file = path.resolve(site, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!file.startsWith(site + path.sep)) {
    response.writeHead(403).end();
    return;
  }
  try {
    const data = await readFile(file);
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm' };
    response.writeHead(200, { 'Content-Type': type[path.extname(file)] || 'application/octet-stream' });
    response.end(data);
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(error);
    response.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
  }
});
let browser;
let socket;
let mockBiodata = false;
const pending = new Map();
let sequence = 0;

async function waitFor(check, description) {
  for (let attempt = 0; attempt < 300; ++attempt) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error('Timed out: ' + description);
}

function send(method, params = {}) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Timed out: ' + method));
    }, 30000);
    pending.set(id, {
      resolve: value => { clearTimeout(timeout); resolve(value); },
      reject: error => { clearTimeout(timeout); reject(error); }
    });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const result = await send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true
  });
  if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
  return result.result.value;
}

async function catalogue(library, filename) {
  const text = await readFile(path.join(libraries, library, 'resources', 'lite', filename), 'utf8');
  const lines = text.trim().split(/\r?\n/).filter(line => line && !line.startsWith('#'));
  const headers = lines.shift().split('\t');
  return lines.map(line => Object.fromEntries(line.split('\t').map((value, index) => [headers[index], value])));
}

async function capture(name, target) {
  if (!screenshots) return;
  await mkdir(screenshots, { recursive: true });
  await evaluate(`document.querySelector(${JSON.stringify(target)}).scrollIntoView({behavior:'instant', block:'start'})`);
  const image = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await writeFile(path.join(screenshots, name + '.png'), Buffer.from(image.data, 'base64'));
}

try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = spawn(chrome, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=0',
    '--user-data-dir=' + profile, 'about:blank'
  ], { stdio: 'ignore' });
  let launchError;
  browser.once('error', error => { launchError = error; });
  let port;
  await waitFor(async () => {
    if (launchError) throw launchError;
    try {
      port = Number((await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return false;
    }
  }, 'Chrome startup');
  const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  socket = new WebSocket(targets.find(target => target.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    const request = pending.get(message.id);
    if (request) {
      pending.delete(message.id);
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    }
    if (message.method === 'Fetch.requestPaused') {
      const requestId = message.params.requestId;
      const response = mockBiodata
        ? send('Fetch.fulfillRequest', { requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }],
          body: Buffer.from('var createBiodatagenModule = () => Promise.resolve({ init: () => false });').toString('base64') })
        : send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
      response
        .catch(error => console.error(error));
    }
  });
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1280, height: 900, deviceScaleFactor: 1, mobile: false
  });
  await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
  await waitFor(() => evaluate('typeof tgMod !== "undefined" && tgMod !== null'), 'trait module');
  assert.equal(await evaluate('tgMod.init()'), true);
  // Demos other than the persona start as collapsed tiles; open them all so their controls can be focused
  await evaluate("document.getElementById('toggle-all').click()");
  const generate = (count, seed) => evaluate(`JSON.parse(tgMod.generateTraits(${count}, ${JSON.stringify(seed)}))`);
  const axes = ['openness', 'conscientiousness', 'extraversion', 'agreeableness', 'neuroticism'];
  const loadings = await catalogue('trait-generator', 'loadings.tsv');
  for (const count of [1, 3, 5, 8]) {
    for (const seed of ['0', '1', 'ffffffffffffffff']) {
      const result = await generate(count, seed);
      assert.equal(result.traits.length, count);
      assert.equal(new Set(result.traits.map(trait => trait.key)).size, count);
      const groups = result.traits.map(trait => trait.group).filter(Boolean);
      assert.equal(new Set(groups).size, groups.length);
      assert.deepEqual(Object.keys(result.axes), axes);
      assert.ok(Object.values(result.axes).every(Number.isFinite));
      assert.equal(result.explanation.axes.length, 5);
      assert.equal(result.explanation.traits.length, count);
      for (let axis = 0; axis < axes.length; ++axis) {
        const explanation = result.explanation.axes[axis];
        const effects = result.explanation.traits.map((trait, index) => {
          const expected = Number(loadings.find(row =>
            row.trait === result.traits[index].key && row.axis === axes[axis])?.loading || 0);
          assert.ok(Math.abs(trait.effects[axis] - expected) < 1e-12, 'Trait effect differs from pinned catalogue');
          return trait.effects[axis];
        });
        assert.ok(Math.abs(explanation.effect - effects.reduce((sum, value) => sum + value, 0)) < 1e-12);
        assert.ok(Math.abs(explanation.base + explanation.effect - result.axes[axes[axis]]) < 1e-12);
        assert.equal(explanation.value, result.axes[axes[axis]]);
      }
      assert.match(result.signature.seed, /^[0-9a-f]{16}$/);
      assert.deepEqual(await generate(count, result.signature.seed), result);
    }
    const random = await generate(count, '');
    assert.deepEqual(await generate(count, random.signature.seed), random);
  }
  assert.deepEqual((await generate(3, '1')).traits.map(trait => trait.key), ['calm', 'resilient', 'traditional']);
  assert.equal((await generate(3, 'FFFFFFFFFFFFFFFF')).signature.seed, 'ffffffffffffffff');
  for (const count of [-1, 0, 53]) assert.match((await generate(count, '1')).error, /count/);
  for (const seed of ['xyz', '-1', '0x1', ' 1', '10000000000000000']) {
    assert.match((await generate(3, seed)).error, /hexadecimal/);
  }
  await evaluate(`document.getElementById('tg-count').value = '5';
    document.getElementById('tg-seed').value = 'ffffffffffffffff';
    document.getElementById('tg-seed').focus()`);
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13,
    text: '\r', unmodifiedText: '\r'
  });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await waitFor(() => evaluate('document.querySelectorAll("#tg-output > table tbody tr").length === 7'), 'keyboard generation');
  const rows = await evaluate('Array.from(document.querySelectorAll("#tg-output > table tbody tr"), row => Array.from(row.cells, cell => cell.textContent))');
  assert.equal(rows[0][1], (await generate(5, 'ffffffffffffffff')).traits.map(trait => trait.label).join(', '));
  assert.equal(rows[6][1], 'ffffffffffffffff');
  assert.ok(rows.slice(1, 6).every(row => /^-?\d+\.\d{3}$/.test(row[1])));
  await evaluate(`document.getElementById('tg-seed').value = 'xyz';
    document.getElementById('tg-form').dispatchEvent(new Event('submit', { cancelable: true }))`);
  assert.match(await evaluate('document.getElementById("tg-status").textContent'), /Generation failed:.*hexadecimal/);
  await evaluate(`document.getElementById('tg-seed').value = '1';
    document.getElementById('tg-generate').click()`);
  assert.match(await evaluate('document.getElementById("tg-status").className'), /ready/);
  await waitFor(() => evaluate('Array.from(document.querySelectorAll(".status")).every(status => status.classList.contains("ready"))'), 'all modules');
  await verifyRequestApis((module, method, args) =>
    evaluate(`JSON.parse(${module}.${method}(...${JSON.stringify(args)}))`));

  // Weather: a year replays from its seed, a day's hours belong to that day of the year, and errors are reported.
  const weather = (method, args) => evaluate(`JSON.parse(wtMod.${method}(...${JSON.stringify(args)}))`);
  for (const units of ['metric', 'imperial']) {
    const year = await weather('yearSeeded', [48.85, 2.35, 2024, units, '1f']);
    assert.equal(year.days.length, 366);
    assert.equal(year.days[0].date, '2024-01-01');
    assert.equal(year.normals.cell, '49.00,3.00');
    assert.deepEqual(await weather('yearSeeded', [48.85, 2.35, 2024, units, '1f']), year);
    const day = await weather('daySeeded', [48.85, 2.35, '2024-03-10', units, '1f']);
    assert.equal(day.hours.length, 24);
    const { hours, ...rest } = day;
    assert.deepEqual(rest, year.days[69]);
    assert.equal(day.units, units);
    assert.ok(year.days.every(d => d.gust >= d.wind && d.snow_depth >= 0 && d.solar_radiation >= 0));
  }
  assert.match((await weather('yearSeeded', [40, -40, 2024, 'metric', '1'])).error, /from land/);
  assert.match((await weather('yearSeeded', [48.85, 2.35, 2024, 'kelvin', '1'])).error, /Units/);
  assert.match((await weather('daySeeded', [48.85, 2.35, '2024-02-30', 'metric', '1'])).error, /date/);
  assert.match((await weather('yearSeeded', [48.85, 2.35, 2024, 'metric', 'xyz'])).error, /hexadecimal/);
  await evaluate("byId('wt-lat').value = '-33.87'; byId('wt-lon').value = '151.21'; byId('wt-year').value = '2023'; byId('wt-generate').click()");
  await waitFor(() => evaluate('byId("wt-output").querySelectorAll(".weather-chart .pick").length === 365'), 'weather chart');
  await evaluate("byId('wt-output').querySelector('.pick[data-day=\"200\"]').dispatchEvent(new MouseEvent('click', { bubbles: true }))");
  await waitFor(() => evaluate('byId("wt-hours").querySelectorAll("tbody tr").length === 24'), 'weather hours');
  assert.match(await evaluate('byId("wt-status").className'), /ready/);

  // country-generator 3.3: locales, time zones and holidays, compiled in (DASMIG_COUNTRY_EMBED_LOCALE). The answers
  // are the library's: its docs and known answers have them.
  const countryLocale = args => evaluate(`JSON.parse(ctgMod.countryLocale(...${JSON.stringify(args)}))`);
  const localeCountries = await evaluate('JSON.parse(ctgMod.supportedCountries())');
  assert.equal(localeCountries.length, 195, 'The lite tier has the 195 sovereign states');
  assert.deepEqual(await evaluate(`Array.from(byId('ctg-locale-country').options, option => option.value).sort()`),
    [...localeCountries].sort(), "The locale country list must be the library's own");
  const brazil = await countryLocale(['BR', 2025, false, '2024-12-31', 1735653600]); // 2024-12-31 14:00 UTC
  assert.equal(brazil.error, undefined, brazil.error);
  const ptBR = brazil.locales.find(l => l.tag === 'pt-BR');
  assert.equal(ptBR.date, '31 de dezembro de 2024');
  assert.equal(ptBR.date_short, '31/12/2024');
  assert.equal(ptBR.time, '15:04');
  assert.equal(ptBR.number, '1.234.567,891');
  assert.equal(ptBR.money.replace(/ /g, ' '), 'R$ 1.234,50');
  const saoPaulo = brazil.zones.find(z => z.name === 'America/Sao_Paulo');
  assert.equal(saoPaulo.utc_offset, '-03:00');
  assert.equal(saoPaulo.local_time, '2024-12-31 11:00');
  assert.equal(brazil.holidays[0].name, 'Confraternização Universal');
  assert.equal(brazil.holidays.at(-1).name_en, 'Christmas Day');
  assert.ok(!brazil.holidays.some(h => h.kind === 'optional'), 'Optional days only when asked');
  assert.ok((await countryLocale(['BR', 2025, true, '2024-12-31', 1735653600])).holidays.some(h => h.name_en === 'Carnival'));
  const us2022 = await countryLocale(['US', 2022, false, '2024-01-15', 1705320000]);
  assert.equal(us2022.holidays[0].observed, '2021-12-31', "New Year's Day 2022 is observed on Friday");
  assert.equal(us2022.locales[0].tag, 'en-US');
  const berlin = (await countryLocale(['DE', 2024, false, '2024-01-15', 1705320000])).zones[0];
  assert.deepEqual([berlin.name, berlin.abbreviation, berlin.dst], ['Europe/Berlin', 'CET', false]);
  assert.match((await countryLocale(['BR', 1960, false, '2024-01-15', 1705320000])).holidays_error, /1970 to 2050/);
  assert.ok((await countryLocale(['XX', 2025, false, '2024-01-15', 1705320000])).error, 'An unknown country is an error');
  await evaluate("byId('ctg-locale-country').value = 'JP'; byId('ctg-year').value = '2024'; byId('ctg-locale').click()");
  assert.match(await evaluate('byId("ctg-status").textContent'), /Japan.*2024 holidays/);
  assert.ok(await evaluate('byId("ctg-output").querySelectorAll("table").length === 3'), 'Locales, zones and holidays tables');
  assert.ok(await evaluate('byId("ctg-output").textContent.includes("Asia/Tokyo")'));

  // id-generator: numbers come with what they encode, documents with a monospace zone and no image.
  const identity = (method, args) => evaluate(`JSON.parse(idMod.${method}(...${JSON.stringify(args)}))`);
  const identityCountries = await evaluate('JSON.parse(idMod.supportedCountries())');
  assert.ok(identityCountries.includes('BR') && identityCountries.length >= 90, 'The identity module lists the countries with names');
  const yes = await identity('generateIdentitySeeded', ['BR', 'passport', '2023-07-01', false, '2a']);
  assert.equal(yes.identity.country_code, 'BR');
  assert.equal(yes.identity.numbers[0].scheme, 'br-cpf');
  assert.ok(yes.encodes['br-cpf'].startsWith('place'), 'What a CPF encodes comes from the survey');
  assert.ok(yes.identity.documents[0].mrz[0].startsWith('P<BRA'), 'A name gives a document its zone');
  const safely = await identity('generateIdentitySeeded', ['BR', 'passport', '2023-07-01', true, '2a']);
  assert.ok(safely.identity.numbers[0].reserved && safely.identity.documents[0].reserved);
  assert.equal(JSON.stringify(await identity('generateIdentitySeeded', ['BR', 'passport', '2023-07-01', false, '2a'])), JSON.stringify(yes), 'A seed replays');
  const drawnIds = await Promise.all(['1', '2', '3', '4', '5', '6', '7', '8'].map(seed => identity('generateIdentitySeeded', ['', '', '2023-07-01', true, seed])));
  assert.ok(new Set(drawnIds.map(p => p.identity.country_code)).size > 2, 'Any country is drawn');
  assert.ok(drawnIds.every(p => identityCountries.includes(p.identity.country_code)));
  assert.ok((await identity('generateIdentity', ['XX', '', '', false])).error, 'An unknown country reports an error');
  assert.ok((await identity('generateIdentity', ['BR', 'licence', '', false])).error, 'An unknown document reports an error');
  assert.equal(await evaluate("byId('id-safe').value"), 'yes', 'Safe is on by default');
  await evaluate("byId('id-country').value = 'MX'; byId('id-date').value = '2023-07-01'; byId('id-generate').click()");
  await waitFor(() => evaluate("byId('id-output').querySelector('td.mrz') !== null"), 'identity zone');
  assert.equal(await evaluate("getComputedStyle(byId('id-output').querySelector('td.mrz')).whiteSpace"), 'pre');
  assert.ok(await evaluate("byId('id-output').textContent.includes('What the scheme encodes') && byId('id-output').textContent.includes('Machine-readable zone')"));
  assert.equal(await evaluate("byId('id-output').querySelectorAll('img, canvas, svg').length"), 0, 'No likeness of a document');
  assert.ok(await evaluate("byId('idgen-card').textContent.includes('Test data')"));

  // finance-generator: accounts with what the parts mean, cards as a table, test numbers by default.
  const wallet = (method, args) => evaluate(`JSON.parse(fgMod.${method}(...${JSON.stringify(args)}))`);
  const financeCountries = await evaluate('JSON.parse(fgMod.supportedCountries())');
  assert.ok(financeCountries.includes('DE') && financeCountries.length >= 90, 'The finance module lists the countries with names');
  assert.ok((await wallet('networks', ['US'])).includes('visa'));
  const german = await wallet('generateFinanceSeeded', ['DE', 'both', 'any', 'test_number', '', '2023-07-01', false, '2a']);
  assert.equal(german.finance.accounts.length, 2);
  assert.ok(german.finance.accounts[0].iban.startsWith('DE'));
  assert.equal(german.finance.cards[0].source, 'test_number');
  assert.ok(german.finance.cards[0].holder.length > 0, 'A name gives a card its holder');
  assert.equal(JSON.stringify(await wallet('generateFinanceSeeded', ['DE', 'both', 'any', 'test_number', '', '2023-07-01', false, '2a'])), JSON.stringify(german), 'A seed replays');
  const range = await wallet('generateFinanceSeeded', ['US', 'none', 'debit', 'network_range', 'visa', '2023-07-01', false, '3']);
  assert.equal(range.finance.cards[0].network, 'visa');
  assert.equal(range.finance.cards[0].security_code, '', 'No security code on a range number');
  assert.ok((await wallet('generateFinance', ['US', 'none', 'debit', 'network_range', '', '', true])).error, 'Safe refuses a range number');
  assert.ok((await wallet('generateFinance', ['XX', 'current', 'none', 'test_number', '', '', false])).error, 'An unknown country reports an error');
  assert.equal(await evaluate("byId('fg-source').value"), 'test_number', 'Test numbers by default');
  assert.equal(await evaluate("byId('fg-safe').value"), 'yes', 'Safe is on by default');
  await evaluate("byId('fg-country').value = 'FR'; byId('fg-country').dispatchEvent(new Event('change')); byId('fg-date').value = '2023-07-01'; byId('fg-generate').click()");
  await waitFor(() => evaluate("byId('fg-output').textContent.includes('What it means')"), 'finance tables');
  assert.ok(await evaluate("byId('fg-output').textContent.includes('fields only, no likeness') && !byId('fg-network').disabled"));
  assert.equal(await evaluate("byId('fg-output').querySelectorAll('img, canvas, svg').length"), 0, 'No likeness of a card');
  assert.ok(await evaluate("byId('fingen-card').textContent.includes('card testing')"));

  // property-generator: the country list is the library's, forced fields are honoured, the earner's income gives
  // a cost, no income gives none, a seed replays, and the card renders the home and the evidence.
  const home = (method, args) => evaluate(`JSON.parse(ptMod.${method}(...${JSON.stringify(args)}))`);
  const propertyCountries = await evaluate('JSON.parse(ptMod.supportedCountries())');
  assert.ok(propertyCountries.includes('DE') && propertyCountries.length >= 190, 'The property module lists its countries');
  assert.equal(await evaluate("ptMod.incomeCurrency('DE')"), 'EUR');
  const flat = await home('generatePropertySeeded', ['DE', 'city', 'couple', '', 'flat_large', 'tenant_market', '40', 'earner', '', '2023-07-01', '2a']);
  assert.equal(flat.home.country_code, 'DE');
  assert.equal(flat.home.type, 'flat_large');
  assert.equal(flat.home.holding, 'tenant_market');
  assert.equal(flat.home.household_type, 'couple');
  assert.equal(flat.anchor_age, 40);
  assert.ok(flat.household_income && flat.household_income.currency === 'EUR', "The earner's income is in the country's currency");
  assert.ok(flat.home.monthly_cost && flat.home.monthly_cost.amount > 0, 'An income gives the home a cost');
  assert.ok(['measured', 'modelled', 'filled'].includes(flat.evidence.type));
  assert.equal(JSON.stringify(await home('generatePropertySeeded', ['DE', 'city', 'couple', '', 'flat_large', 'tenant_market', '40', 'earner', '', '2023-07-01', '2a'])),
    JSON.stringify(flat), 'A seed replays');
  const given = await home('generatePropertySeeded', ['US', '', '', '3', '', '', '', 'amount', '85000', '2023-07-01', '3']);
  assert.equal(given.home.household_size, 3);
  assert.deepEqual(given.household_income, { amount: 85000, currency: 'USD' });
  const free = await home('generatePropertySeeded', ['BR', '', '', '', '', '', '', 'none', '', '2023-07-01', '4']);
  assert.equal(free.home.monthly_cost, null, 'No income, no cost');
  assert.equal(free.earner, null);
  assert.ok((await home('generateProperty', ['XX', '', '', '', '', '', '', 'none', '', ''])).error, 'An unknown country reports an error');
  assert.ok((await home('generateProperty', ['DE', '', '', '', '', '', '12', 'none', '', ''])).error, 'An age under 16 reports an error');
  await evaluate("byId('pt-country').value = 'FR'; byId('pt-country').dispatchEvent(new Event('change')); byId('pt-date').value = '2023-07-01'; byId('pt-generate').click()");
  await waitFor(() => evaluate("byId('pt-output').textContent.includes('Evidence for FR')"), 'property tables');
  assert.ok(await evaluate("byId('pt-output').textContent.includes('Fictional home in FR') && byId('pt-currency').textContent === '(EUR)'"));

  // company-generator: the country list is the library's, forced fields are honoured, safe gives numbers nobody holds,
  // a seed replays, the legal forms are the country's, and the card renders the company and the evidence.
  const firm = (method, args) => evaluate(`JSON.parse(cpMod.${method}(...${JSON.stringify(args)}))`);
  const companyCountries = await evaluate('JSON.parse(cpMod.supportedCountries())');
  assert.ok(companyCountries.includes('DE') && companyCountries.length >= 190, 'The company module lists its countries');
  const forms = await evaluate("JSON.parse(cpMod.legalForms('DE'))");
  assert.ok(forms.some(form => form.abbreviation === 'GmbH'), "The legal forms are the country's");
  const smith = ['DE', 'F', 'small', '', 'GmbH', 'enterprises', true, true, '2025-07-01', '2a'];
  const built = await firm('generateCompanySeeded', smith);
  assert.equal(built.company.country_code, 'DE');
  assert.equal(built.company.isic_section, 'F');
  assert.equal(built.company.size, 'small');
  assert.equal(built.company.legal_form, 'GmbH');
  assert.ok(built.company.domain.endsWith('.example') && built.company.numbers.every(number => number.reserved), 'Safe: no company holds the numbers');
  assert.ok(['measured', 'modelled', 'filled'].includes(built.evidence.industry));
  assert.equal(JSON.stringify(await firm('generateCompanySeeded', smith)), JSON.stringify(built), 'A seed replays');
  const headed = await firm('generateCompanySeeded', ['US', '', '', '40', '', 'employment', false, false, '2025-07-01', '3']);
  assert.equal(headed.company.employees, 40);
  assert.equal(headed.company.size, 'small', 'A head count sets the size');
  assert.ok((await firm('generateCompany', ['XX', '', '', '', '', 'enterprises', false, true, ''])).error, 'An unknown country reports an error');
  assert.ok((await firm('generateCompany', ['DE', '', 'small', '7', '', 'enterprises', false, true, ''])).error, 'A size and a head count together report an error');
  assert.ok((await firm('generateCompany', ['DE', '', '', '', '', 'both', false, true, ''])).error, 'Unknown counts report an error');
  await evaluate("byId('cp-country').value = 'FR'; byId('cp-country').dispatchEvent(new Event('change')); byId('cp-date').value = '2025-07-01'; byId('cp-generate').click()");
  await waitFor(() => evaluate("byId('cp-output').textContent.includes('Evidence for FR')"), 'company tables');
  assert.ok(await evaluate("byId('cp-output').textContent.includes('Fictional company in FR') && byId('cp-output').textContent.includes('Registration numbers') && byId('cp-form').options.length > 2"));
  assert.ok(await evaluate("byId('companygen-card').textContent.includes('may belong to a real company')"));

  // pet-generator: the lists are the library's, forced fields are honoured, safe gives the test chip code, a seed
  // replays, a household may keep none, and the card renders a pet, a household and the evidence.
  const animal = (method, args) => evaluate(`JSON.parse(peMod.${method}(...${JSON.stringify(args)}))`);
  const petCountries = await evaluate('JSON.parse(peMod.supportedCountries())');
  assert.ok(petCountries.includes('DE') && petCountries.length >= 190, 'The pet module lists its countries');
  assert.ok((await evaluate("JSON.parse(peMod.breeds('dog'))")).some(breed => breed.key === 'labrador_retriever'), "The dog breeds are the library's");
  assert.ok((await evaluate("JSON.parse(peMod.kinds('small_mammal'))")).includes('rabbit'), "The kinds are the library's");
  const rex = ['DE', 'dog', '', '', 'female', '4', 'rural', 'fr', true, '2025-07-01', '2a'];
  const dog = await animal('generatePetSeeded', rex);
  assert.equal(dog.pet.country_code, 'DE');
  assert.deepEqual([dog.pet.species, dog.pet.sex, dog.pet.age, dog.pet.area], ['dog', 'female', 4, 'rural']);
  assert.ok(!dog.pet.chip || (dog.pet.chip.prefix === 999 && dog.pet.chip.reserved), 'Safe: the test chip code');
  assert.ok(['measured', 'curated', 'modelled'].includes(dog.evidence.ownership));
  assert.equal(JSON.stringify(await animal('generatePetSeeded', rex)), JSON.stringify(dog), 'A seed replays');
  const bunny = await animal('generatePetSeeded', ['GB', '', 'rabbit', '', '', '', '', '', false, '2025-07-01', '3']);
  assert.deepEqual([bunny.pet.species, bunny.pet.kind], ['small_mammal', 'rabbit'], 'A kind sets the species');
  const lab = await animal('generatePetSeeded', ['US', '', '', 'labrador_retriever', '', '', '', '', false, '2025-07-01', '3']);
  assert.equal(lab.pet.breed_key, 'labrador_retriever', 'A breed sets the species');
  const homes = [];
  for (const seed of ['1', '2', '3', '4', '5', '6', '7', '8'])
    homes.push((await animal('generateHouseholdSeeded', ['US', 'city', 'flat_small', 'one_person', '1', '0', '30', true, '2025-07-01', seed])).household);
  assert.ok(homes.every(home => home.country_code === 'US' && home.area === 'city' && Array.isArray(home.pets)));
  assert.ok(homes.some(home => home.pets.length === 0), 'A household may keep no pet');
  assert.ok((await animal('generatePet', ['XX', '', '', '', '', '', '', '', false, ''])).error, 'An unknown country reports an error');
  assert.ok((await animal('generatePet', ['DE', 'cat', '', 'beagle', '', '', '', '', false, ''])).error, "A breed of another species reports an error");
  assert.ok((await animal('generateHousehold', ['DE', '', '', '', '', '', '12', false, ''])).error, 'A reference person under 16 reports an error');
  await evaluate("byId('pe-country').value = 'FR'; byId('pe-species').value = 'dog'; byId('pe-species').dispatchEvent(new Event('change')); byId('pe-date').value = '2025-07-01'; byId('pe-generate').click()");
  await waitFor(() => evaluate("byId('pe-output').textContent.includes('Evidence for FR')"), 'pet tables');
  assert.ok(await evaluate("byId('pe-output').textContent.includes('Fictional pet in FR') && byId('pe-kind').options.length > 10"));
  await evaluate("byId('pe-mode').value = 'household'; byId('pe-mode').dispatchEvent(new Event('change')); byId('pe-generate').click()");
  await waitFor(() => evaluate("byId('pe-output').textContent.includes('Fictional household in FR')"), 'household tables');
  assert.ok(await evaluate("byId('pe-dwelling').closest('.field').style.display === '' && byId('pe-species').closest('.field').style.display === 'none'"));
  assert.ok(await evaluate("byId('petgen-card').textContent.includes('may belong to a real animal')"));

  // esports-team-name-generator: a league has no two names or tags alike and is in tier order, a seed replays, forced
  // inputs are honoured, a real name is refused, and the card renders a league, a team and a name check.
  const esports = (method, args) => evaluate(`JSON.parse(etMod.${method}(...${JSON.stringify(args)}))`);
  const leagueArgs = ['', '', '', true, '16', '25', '2a'];
  const league = (await esports('generateLeagueSeeded', leagueArgs)).teams;
  const leagueMains = league.filter(team => team.division === 'main');
  assert.deepEqual([league.length, leagueMains.length], [20, 16], 'Sixteen teams and four academies');
  assert.equal(new Set(leagueMains.map(team => team.tag.toUpperCase())).size, 16, 'No two tags alike');
  assert.equal(new Set(leagueMains.map(team => team.short_name.toLowerCase())).size, 16, 'No two names alike');
  const tierOrder = leagueMains.map(team => ['elite', 'pro', 'challenger', 'amateur'].indexOf(team.tier));
  assert.deepEqual(tierOrder, [...tierOrder].sort((x, y) => x - y), 'Elite first');
  assert.ok(league.slice(16).every(team => team.division === 'academy' && leagueMains.some(main => main.short_name === team.parent)));
  assert.equal(JSON.stringify((await esports('generateLeagueSeeded', leagueArgs)).teams), JSON.stringify(league), 'A seed replays');
  assert.ok((await esports('generateLeagueSeeded', ['BR', '', '', false, '8', '0', '1'])).teams
    .every(team => team.region === 'americas' && team.shape !== 'joke'), 'A country sets the region; jokes left out');
  const forced = await esports('generateTeamSeeded', ['', 'asia', 'ja', true, 'elite', 'local', '', '', '3']);
  assert.deepEqual([forced.region, forced.language, forced.tier, forced.shape, forced.evidence.shape],
    ['asia', 'ja', 'elite', 'local', 'request']);
  const kestrel = await esports('generateTeamSeeded', ['', '', '', true, '', '', 'academy', 'Kestrel', '3']);
  assert.deepEqual([kestrel.division, kestrel.parent], ['academy', 'Kestrel']);
  assert.equal((await esports('checkName', ['Natus Vincere', '3'])).real, true, 'A real team is refused');
  const wolves = await esports('checkName', ['Iron Wolves', '2']);
  assert.deepEqual([wolves.real, wolves.tag], [false, 'IW']);
  for (const [method, args] of [['generateTeam', ['XX', '', '', true, '', '', '', '']],
    ['generateLeague', ['', 'mars', '', true, '16', '0']], ['generateLeague', ['', '', '', true, '1', '0']],
    ['generateTeam', ['', '', '', true, '', '', '', 'Kestrel']],
    ['generateTeam', ['', '', '', true, '', '', 'academy', 'Natus Vincere']], ['checkName', ['!!', '3']]])
    assert.ok((await esports(method, args)).error, `${method} ${JSON.stringify(args)} reports an error`);
  await evaluate("byId('et-region').value = 'europe'; byId('et-academies').value = '25'; byId('et-generate').click()");
  await waitFor(() => evaluate("byId('et-output').textContent.includes('Fictional league')"), 'league table');
  assert.equal(await evaluate("document.querySelectorAll('#et-output tbody tr').length"), 20);
  await evaluate("byId('et-mode').value = 'team'; byId('et-mode').dispatchEvent(new Event('change')); byId('et-shape').value = 'acronym'; byId('et-generate').click()");
  await waitFor(() => evaluate("byId('et-output').textContent.includes('Fictional team')"), 'team table');
  assert.ok(await evaluate("byId('et-output').textContent.includes('Acronym') && byId('et-tier').closest('.field').style.display === '' && byId('et-count').closest('.field').style.display === 'none'"));
  await evaluate("byId('et-name').value = 'NAVI'; byId('et-check').click()");
  await waitFor(() => evaluate("byId('et-output').textContent.includes('Name check')"), 'name check');
  assert.ok(await evaluate("byId('et-output').textContent.includes('Yes: a real team')"));
  assert.ok(await evaluate("byId('esportsgen-card').textContent.includes('a list is never complete')"));

  // vehicle-generator: the lists are the library's, seeds replay its known answers, VINs carry valid check digits,
  // regions are honoured and safe gives unheld WMIs.
  const vehicle = (method, args) => evaluate(`JSON.parse(vhMod.${method}(...${JSON.stringify(args)}))`);
  const vehicleCountries = await evaluate('JSON.parse(vhMod.supportedCountries())');
  assert.ok(vehicleCountries.length >= 190, 'The vehicle module lists the countries it has data for');
  assert.deepEqual(await evaluate(`Array.from(byId('vh-country').options, option => option.value).filter(Boolean).sort()`),
    [...vehicleCountries].sort(), "The vehicle country list must be the library's own");
  assert.equal((await vehicle('plateRegions', ['US'])).length, 51, 'Fifty states and DC');
  assert.ok((await vehicle('makes', ['DE', ''])).includes('Volkswagen'));
  assert.ok((await vehicle('makes', ['JP', 'motorcycle'])).includes('Honda'));
  assert.ok(!(await vehicle('makes', ['DE', 'motorcycle'])).includes('Volkswagen'), 'A make list is of one kind');
  assert.equal(JSON.stringify(await vehicle('generateVehicleSeeded', ['DE', '', '', '', '', '', '2023-07-01', 'country', false, '1'])),
    '{"country_code":"DE","kind":"car","make":"Mercedes-Benz","model":"GLC","model_key":"mercedes-glc","trim":"GLC 200","body":"suv","fuel":"petrol","model_year":2018,"first_registration":"2018-12-10","engine_cc":1991,"power_kw":150,"transmission":"automatic","drive":"rwd","doors":5,"seats":5,"colour":"Polar White","colour_family":"white","odometer":31790,"odometer_unit":"km","plate":"EU-RI 23","plate_region":"EU","plate_format":"de","vin":"WDCJGRDP4JR152138","wmi":"WDC","reserved":false,"signature":{"seed":"0000000000000001","data":"7e53b64e7b4b9c2c"}}',
    "A seed replays the library's known answer");
  const usSafe = await vehicle('generateVehicleSeeded', ['US', '', '', '', '', '', '2015-03-01', 'country', true, '2']);
  assert.equal(usSafe.plate, 'RIB 3891');
  assert.equal(usSafe.vin, 'GZ9JAAYF250743579');
  const vinLetters = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9,
    S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9 };
  const vinValue = c => /\d/.test(c) ? Number(c) : vinLetters[c];
  const vinValid = vin => {
    const weights = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
    const sum = [...vin].reduce((total, c, i) => total + vinValue(c) * weights[i], 0) % 11;
    return /^[0-9A-HJ-NPR-Z]{17}$/.test(vin) && vin[8] === (sum === 10 ? 'X' : String(sum));
  };
  const reservedWmis = (await readFile(path.join(libraries, 'vehicle-generator', 'resources', 'lite', 'wmis.tsv'), 'utf8'))
    .split('\n').filter(line => /^[0-9A-Z]{3}\t1/.test(line)).map(line => line.slice(0, 3));
  assert.ok(reservedWmis.length > 0);
  for (const country of ['DE', 'GB', 'ES', 'US', 'JP', 'BR']) {
    for (const safe of [false, true]) {
      const v = await vehicle('generateVehicleSeeded', [country, '', '', '', '', '', '2024-06-01', 'country', safe, '7f']);
      assert.equal(v.error, undefined, v.error);
      assert.equal(v.country_code, country);
      assert.ok(vinValid(v.vin), 'A valid VIN: ' + v.vin);
      assert.ok(v.plate.length > 0);
      if (safe) assert.ok(reservedWmis.includes(v.wmi), 'A safe VIN has a reserved WMI: ' + v.wmi);
    }
  }
  const munich = await vehicle('generateVehicleSeeded', ['DE', 'M', '', '', '', 'electric', '2024-06-01', 'country', false, '3']);
  assert.match(munich.plate, /^M-[A-Z]{1,2} [1-9]\d{0,3}E?$/, 'A Munich plate, with E for some electric cars');
  const california = await vehicle('generateVehicleSeeded', ['', 'CA', '', '', '', '', '2024-06-01', 'country', false, '4']);
  assert.ok((await vehicle('plateRegions', [california.country_code])).includes('CA'), 'Without a country, one with the region is drawn');
  const imperial = await vehicle('generateVehicleSeeded', ['DE', '', '', '', '', '', '2024-06-01', 'imperial', false, '5']);
  assert.equal(imperial.odometer_unit, 'mi');
  // Motorcycles: the kind is honoured, has no doors, and a body implies its kind.
  const bike = await vehicle('generateVehicleSeeded', ['JP', '', '', 'motorcycle', '', '', '2024-06-01', 'country', false, '8']);
  assert.equal(JSON.stringify(bike),
    '{"country_code":"JP","kind":"motorcycle","make":"Honda","model":"CBR","model_key":"honda-cbr","trim":"CBR600F","body":"sport","fuel":"petrol","model_year":2001,"first_registration":"2001-04-06","engine_cc":599,"power_kw":74,"transmission":"manual","drive":"chain","doors":0,"seats":2,"colour":"Grand Prix Red","colour_family":"red","odometer":80290,"odometer_unit":"km","plate":"京都 め 60-05","plate_region":"京都","plate_format":"jp-moto","vin":"MLHDFJY7910636745","wmi":"MLH","reserved":false,"signature":{"seed":"0000000000000008","data":"7e53b64e7b4b9c2c"}}',
    "A motorcycle replays the library's known answer");
  const cruiser = await vehicle('generateVehicleSeeded', ['US', '', '', '', 'cruiser', '', '2024-06-01', 'country', false, '9']);
  assert.equal(cruiser.kind, 'motorcycle', 'A motorcycle body implies the kind');
  assert.equal(cruiser.doors, 0);
  const vehicleSeedCountries = await vehicle('compareCountries', ['', '', '', '2024-06-01', false]);
  assert.deepEqual(vehicleSeedCountries.map(v => v.country_code), ['DE', 'GB', 'ES', 'US', 'JP']);
  assert.equal(new Set(vehicleSeedCountries.map(v => v.signature.seed)).size, 1, 'One seed in every country');
  for (const args of [['XX', '', '', '', '', '', '', 'country', false], ['DE', 'ZZZ', '', '', '', '', '', 'country', false],
    ['', '', 'Trabant', '', '', '', '', 'country', false], ['', '', '', '', 'tank', '', '', 'country', false],
    ['', '', '', '', '', 'steam', '', 'country', false], ['', '', '', '', '', '', '1999-12-31', 'country', false],
    ['', '', '', '', '', '', '', 'leagues', false], ['', '', '', 'boat', '', '', '', 'country', false],
    ['', '', '', 'car', 'sport', '', '', 'country', false]]) {
    assert.ok((await vehicle('generateVehicle', args)).error, 'Invalid vehicle input must report an error: ' + JSON.stringify(args));
  }
  await evaluate("byId('vh-country').value = 'JP'; byId('vh-country').dispatchEvent(new Event('change'))");
  assert.ok(await evaluate("byId('vh-region').options.length > 1 && !byId('vh-region').disabled"), 'Japan lists its offices');
  assert.ok(await evaluate("Array.from(byId('vh-make').options, option => option.value).includes('Toyota')"));
  await evaluate("byId('vh-generate').click()");
  assert.match(await evaluate('byId("vh-status").textContent'), /Generated a (car|motorcycle) in JP/);
  await evaluate("byId('vh-body').value = 'suv'; byId('vh-kind').value = 'motorcycle'; byId('vh-kind').dispatchEvent(new Event('change'))");
  assert.equal(await evaluate("byId('vh-body').value"), '', 'Changing the kind clears a body of the other kind');
  assert.ok(await evaluate("byId('vh-make').options.length > 1 && !Array.from(byId('vh-make').options, option => option.value).includes('Volkswagen')"));
  await evaluate("byId('vh-generate').click()");
  assert.match(await evaluate('byId("vh-status").textContent'), /Generated a motorcycle in JP/);
  await evaluate("byId('vh-kind').value = ''; byId('vh-kind').dispatchEvent(new Event('change'))");
  assert.match(await evaluate('byId("vh-output").textContent'), /VIN/);
  await evaluate("byId('vh-compare').click()");
  assert.match(await evaluate('byId("vh-output").textContent'), /one seed in five countries/);
  await evaluate("byId('vh-date').value = '1999-01-01'; byId('vh-generate').click()");
  assert.match(await evaluate('byId("vh-status").textContent'), /Generation failed:.*2000-01-01/);
  await evaluate("byId('vh-date').value = byId('bg-reference').value; byId('vh-country').value = ''; byId('vh-country').dispatchEvent(new Event('change'))");
  assert.ok(await evaluate("byId('vh-region').disabled"), 'No regions without a country');

  for (const mode of ['full', 'first', 'surname']) {
    const names = await evaluate(`JSON.parse(ngMod.generateNameOptions('female', 'br', '${mode}', 10))`);
    assert.equal(names.length, 10);
    assert.ok(names.every(name => name.name.length > 0 && name.parts.length === (mode === 'full' ? 2 : 1)));
    assert.ok(names.every(name => name.culture === 'brazilian'));
    await evaluate(`byId('ng-mode').value = '${mode}'; byId('ng-mode').dispatchEvent(new Event('change'));
      byId('ng-generate').click()`);
    assert.equal(await evaluate('byId("ng-gender").disabled'), mode === 'surname');
    assert.equal(await evaluate('document.querySelectorAll("#ng-output li").length'), 5);
  }
  for (const count of [0, 11]) {
    assert.match(await evaluate(`JSON.parse(ngMod.generateNameOptions('', '', 'full', ${count})).error`), /alternatives/);
    assert.match(await evaluate(`JSON.parse(nngMod.generateNicknameOptions('', ${count})).error`), /alternatives/);
  }
  assert.match(await evaluate(`JSON.parse(ngMod.generateNameOptions('', '', 'fake-mode', 1)).error`), /name/);
  for (const name of ['', 'José García', '<img src=x onerror=alert(1)>']) {
    const values = await evaluate(`JSON.parse(nngMod.generateNicknameOptions(${JSON.stringify(name)}, 10))`);
    assert.equal(values.length, 10);
    assert.ok(values.every(value => value.nickname && value.source));
    await evaluate(`byId('nng-name').value = ${JSON.stringify(name)}; byId('nng-generate').click()`);
    assert.equal(await evaluate('document.querySelectorAll("#nng-output li").length'), 5);
    assert.equal(await evaluate('document.querySelector("#nng-output img")'), null);
  }

  for (const reference of ['1900-01-01', '2024-02-29', '2023-12-31', '2024-01-01', '2100-12-31']) {
    const births = await evaluate(`Array.from({length: 30}, () => JSON.parse(bgMod.generateBirthAt('US', 'female', '${reference}')))`);
    for (const birth of births) {
      assert.equal(birth['Reference Date'], reference);
      assert.equal(birth.Country, 'US');
      assert.equal(birth.Sex, 'Female');
      const [year, month, day] = birth.Date.split('-').map(Number);
      const [ry, rm, rd] = reference.split('-').map(Number);
      assert.equal(birth.Age, ry - year - Number(month > rm || (month === rm && day > rd)));
      const date = new Date(Date.UTC(year, month - 1, day));
      assert.equal(date.toISOString().slice(0, 10), birth.Date);
    }
  }
  for (const date of ['', '2023-02-29', '2024-02-30', '1899-12-31', '2101-01-01', '2024-13-01', '2024-0x-01']) {
    assert.match(await evaluate(`JSON.parse(bgMod.generateBirthAt('US', '', ${JSON.stringify(date)})).error`), /date/);
  }
  await evaluate(`byId('bg-reference').value = '2024-02-29'; byId('bg-generate').click()`);
  assert.match(await evaluate('byId("bg-output").textContent'), /2024-02-29/);
  await evaluate(`byId('bg-reference').value = ''; byId('bg-generate').click()`);
  assert.match(await evaluate('byId("bg-status").textContent'), /Generation failed/);
  await evaluate(`byId('bg-reference').value = '2024-02-29'; byId('bg-generate').click()`);

  for (const country of ['', 'US', 'BR']) {
    const biodata = await evaluate(`JSON.parse(bdMod.compareBiodata('${country}'))`);
    assert.deepEqual(biodata.map(value => value.sex), ['male', 'female']);
    assert.equal(biodata[0].country_code, biodata[1].country_code);
    if (country) assert.equal(biodata[0].country_code, country);
    assert.equal(biodata[0].signature.seed, biodata[1].signature.seed);
    assert.ok(biodata.every(value => Number.isFinite(value.height_cm) && Number.isFinite(value.weight_kg)));
    for (const sex of ['', 'male', 'female']) {
      const interests = await evaluate(`JSON.parse(igMod.compareAges('${country}', '${sex}'))`);
      assert.deepEqual(interests.map(value => value.age), [8, 30, 72]);
      assert.equal(new Set(interests.map(value => value.interest.country_code)).size, 1);
      if (country) assert.equal(interests[0].interest.country_code, country);
      assert.equal(new Set(interests.map(value => value.interest.signature.seed)).size, 1);
      assert.equal(new Set(interests.map(value => value.interest.religion)).size, 1);
      for (const value of interests) {
        for (const list of ['hobbies', 'films', 'games', 'books', 'music']) {
          assert.equal(new Set(value.interest[list].map(item => item.key)).size, value.interest[list].length);
        }
      }
    }
  }
  for (const country of ['', 'US', 'ET']) {
    for (const sex of ['', 'male', 'female']) {
      const jobs = await evaluate(`JSON.parse(ogMod.compareEducation('${country}', '${sex}'))`);
      assert.deepEqual(jobs.map(value => value.education), ['less_than_basic', 'basic', 'intermediate', 'advanced']);
      for (const field of ['country_code', 'sex']) {
        assert.equal(new Set(jobs.map(value => value.occupation[field])).size, 1);
      }
      if (country) assert.equal(jobs[0].occupation.country_code, country);
      assert.equal(new Set(jobs.map(value => value.occupation.signature.seed)).size, 1);
      assert.ok(jobs.every(value => value.occupation.status === 'employed' && value.occupation.age === 35 && value.occupation.job));
      assert.deepEqual(jobs.map(value => value.occupation.education), ['less_than_basic', 'basic', 'intermediate', 'advanced']);
    }
  }
  const child = await evaluate(`JSON.parse(ogMod.generateOccupation('BR', 'female', 8, ''))`);
  assert.equal(child.Status, 'student');
  assert.equal(child.Job, '-');
  assert.equal(child.Income, '-');
  const worker = await evaluate(`JSON.parse(ogMod.generateOccupation('DE', 'male', 42, 'advanced'))`);
  assert.equal(worker.Education, 'advanced');
  assert.equal(worker.Country, 'DE');
  if (worker.Status === 'employed') assert.match(worker.Income, /^EUR [0-9][0-9,]* a year$/);
  for (const [select, mod] of [['ph-country', 'phMod'], ['em-country', 'emMod']]) {
    const listed = await evaluate(`JSON.parse(${mod}.supportedCountries())`);
    assert.equal(listed.length, 195);
    assert.deepEqual(await evaluate(`Array.from(byId('${select}').options, option => option.value).filter(Boolean).sort()`),
      [...listed].sort(), "The country list must be the library's own");
    assert.equal(await evaluate(`byId('${select}').options[0].value`), '');
    assert.equal(await evaluate(`Array.from(byId('${select}').options).find(option => option.value === 'BR').textContent`), 'Brazil');
  }
  for (const country of ['', 'US', 'GB', 'BR', 'DE']) {
    for (const type of ['', 'mobile', 'fixed']) {
      const phone = await evaluate(`JSON.parse(phMod.generatePhone('${country}', '${type}', false))`);
      assert.equal(phone.error, undefined, phone.error);
      assert.match(phone['E.164'], /^\+\d{8,15}$/);
      assert.equal(phone['International'].replace(/\D/g, ''), phone['E.164'].slice(1));
      assert.equal(phone['Reserved for fiction'], false);
      if (country) assert.equal(phone.Country, country);
      if (type) assert.equal(phone.Type, type === 'mobile' ? 'mobile' : 'fixed line');
    }
  }
  for (const country of ['US', 'CA']) {
    const safe = await evaluate(`JSON.parse(phMod.generatePhone('${country}', '', true))`);
    assert.equal(safe['Reserved for fiction'], true);
    assert.match(safe['E.164'], /^\+1\d{3}55501\d\d$/);
  }
  const pair = await evaluate(`JSON.parse(phMod.compareSafe('US', ''))`);
  assert.deepEqual(pair.map(item => item.safe), [false, true]);
  assert.equal(pair[0].phone.signature.seed, pair[1].phone.signature.seed);
  assert.equal(pair[1].phone.reserved, true);
  const reserved = new Set(['example.com', 'example.net', 'example.org']);
  for (const country of ['', 'US', 'DE', 'JP']) {
    const mail = await evaluate(`JSON.parse(emMod.generateEmail('${country}', 'Zoë', 'Müller', 'zm', 1988, true))`);
    assert.equal(mail.error, undefined, mail.error);
    assert.ok(reserved.has(mail.Domain));
    assert.equal(mail['Reserved for fiction'], true);
    assert.equal(mail['Domain kind'], '-');
    assert.match(mail['Local part'], /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/);
    if (country) assert.equal(mail.Country, country);
  }
  const countries = await evaluate(`JSON.parse(emMod.compareCountries('Ana', 'da Silva', '', 1990, false))`);
  assert.deepEqual(countries.map(item => item.country), ['US', 'DE', 'BR', 'JP', 'CN', 'RU', 'FR', 'EG']);
  assert.equal(new Set(countries.map(item => item.email.signature.seed)).size, 1);
  assert.ok(countries.every(item => item.email.country_code === item.country));
  for (const expression of ["phMod.generatePhone('XX', '', false)", "phMod.compareSafe('XX', '')",
    "phMod.generatePhone('US', 'cell', false)", "emMod.generateEmail('XX', '', '', '', 0, false)"]) {
    assert.ok(await evaluate(`JSON.parse(${expression}).error`), 'Invalid phone or email input must report an error');
  }
  // device-generator: the lists are the library's, the parts agree, safe gives documentation addresses.
  const deviceCountries = await evaluate('JSON.parse(dvMod.supportedCountries())');
  assert.ok(deviceCountries.length >= 190, 'The device module lists the countries it has data for');
  assert.deepEqual(await evaluate(`Array.from(byId('dv-country').options, option => option.value).filter(Boolean).sort()`),
    [...deviceCountries].sort(), "The device country list must be the library's own");
  const devicePlatforms = await evaluate('JSON.parse(dvMod.supportedPlatforms())');
  assert.deepEqual(await evaluate(`Array.from(byId('dv-platform').options, option => option.value).filter(Boolean)`), devicePlatforms);
  const device = args => evaluate(`JSON.parse(dvMod.generateDevice(${args}))`);
  for (const platform of devicePlatforms) {
    const result = await device(`'DE', '${platform}', '', '', '', '2025-06-01', false`);
    assert.equal(result.error, undefined, result.error);
    assert.equal(result.Country, 'DE');
    if (platform === 'other') assert.equal(result['User-Agent'], '-');
    else assert.match(result['User-Agent'], /^Mozilla\/5\.0 \(/, 'A browser platform sends a user agent: ' + platform);
  }
  const hinted = await device(`'BR', 'windows-desktop', 'chrome', 'v4', 'pt-BR', '2024-06-01', false`);
  assert.match(hinted['Sec-CH-UA'], /"Google Chrome";v="\d+"/);
  assert.equal(hinted['Sec-CH-UA-Platform'], '"Windows"');
  assert.equal(hinted['Accept-Language'], 'pt-BR,pt;q=0.9,en;q=0.8');
  assert.match(hinted['IP address'], /^\d+\.\d+\.\d+\.\d+$/);
  const iphone = await device(`'US', 'ios-phone', '', '', '', '2024-06-01', false`);
  assert.equal(iphone.Engine, 'WebKit', 'Every iOS browser is WebKit');
  assert.equal(iphone['Sec-CH-UA'], '-', 'No client hints on iOS');
  for (const ip of ['v4', 'v6']) {
    const safe = await device(`'US', '', '', '${ip}', '', '', true`);
    assert.equal(safe['Documentation address'], true);
    assert.match(safe['IP address'], ip === 'v4' ? /^(192\.0\.2|198\.51\.100|203\.0\.113)\./ : /^2001:db8:/);
  }
  assert.equal(JSON.parse(await evaluate("dvMod.generateDeviceSeeded('DE', '', '', '', '', '2023-07-01', false, '1')")).os_version, '16.5',
    "A seed replays the library's known answer");
  const dated = await evaluate("JSON.parse(dvMod.compareDates('', '', ''))");
  assert.equal(dated.length, 5);
  assert.equal(new Set(dated.map(item => item.device.signature.seed)).size, 1);
  assert.equal(new Set(dated.map(item => item.device.ip)).size, 1, 'Only the date varies');
  assert.equal(new Set(dated.map(item => item.device.platform)).size, 1);
  for (const args of ["'XX', '', '', '', '', '', false", "'', 'toaster', '', '', '', '', false", "'', '', 'netscape', '', '', '', false",
    "'', '', '', 'v5', '', '', false", "'', '', '', '', 'pt-', '', false", "'', '', '', '', '', '2019-01-01', false"]) {
    assert.ok((await device(args)).error, 'Invalid device input must report an error: ' + args);
  }
  // The address data pack: tables at start, a country's streets on demand.
  const addressCountries = await evaluate('JSON.parse(adMod.supportedCountries())');
  assert.ok(addressCountries.length >= 200, 'The address module lists the countries it has data for');
  assert.equal(await evaluate("adMod.streetsLoaded('PT')"), false, 'No street file is read before it is asked for');
  assert.ok((await evaluate('JSON.parse(adMod.generateAddress("PT", "local"))')).error,
    'A country whose street file was not fetched must report an error, not invent streets');
  for (const [country, script] of [['PT', 'local'], ['US', 'local'], ['JP', 'latin'], ['BR', 'local']]) {
    const address = await evaluate(`(async () => { await adEnsure('${country}');
      return JSON.parse(adMod.generateAddress('${country}', '${script}')); })()`);
    assert.equal(address.error, undefined, address.error);
    assert.equal(address.Country, country);
    assert.equal(address['Real street'], true);
    assert.ok(address.Street && address.City && address.Address.includes(address.Street));
  }
  assert.equal(await evaluate('adFetched.size'), 4, 'Only the countries asked for were fetched');
  assert.equal(await evaluate("adMod.streetsLoaded('DE')"), false);
  const scripts = await evaluate(`(async () => { await adEnsure('JP'); return JSON.parse(adMod.compareScripts('JP')); })()`);
  assert.deepEqual(scripts.map(item => item.script), ['local', 'latin']);
  assert.equal(scripts[0].address.signature.seed, scripts[1].address.signature.seed);
  assert.ok((await evaluate('JSON.parse(adMod.generateAddress("XX", "local"))')).error);
  assert.ok((await evaluate('JSON.parse(adMod.generateAddress("PT", "cyrillic"))')).error);
  await evaluate(`byId('ad-country').value = 'PT'; byId('ad-generate').click()`);
  await waitFor(() => evaluate('byId("ad-output").querySelectorAll("tbody tr").length > 0'), 'address table');
  assert.match(await evaluate('byId("ad-status").textContent'), /Generated an address in PT/);
  // The user page: seven libraries' data compiled in, addresses from the pack.
  const userCountries = await evaluate('JSON.parse(usMod.supportedCountries())');
  assert.ok(userCountries.length >= 50 && ['PT', 'US', 'JP', 'BR'].every(code => userCountries.includes(code)));
  assert.ok(userCountries.every(code => addressCountries.includes(code)), 'Users are only offered for countries with addresses');
  assert.ok((await evaluate('JSON.parse(usMod.generateUser("PT", "", true, "", false))')).error,
    'A country whose street file was not fetched must report an error');
  for (const [country, sex] of [['PT', 'female'], ['US', 'male'], ['JP', ''], ['BR', '']]) {
    const user = await evaluate(`(async () => { await usEnsure('${country}');
      return JSON.parse(usMod.generateUser('${country}', '${sex}', true, '', true)); })()`);
    assert.equal(user.error, undefined, user.error);
    assert.ok(user.Name && user.Username && user.Password && user.Address && user.Locale);
    assert.match(user.Email, /@example\.(com|net|org)$/, 'Safe users get a reserved email domain');
    if (sex) assert.equal(user.Sex, sex);
    assert.ok(user.Device && user['Accept-Language'].startsWith(user.Locale), 'The device follows the account: ' + user.Device);
    assert.match(user.Device, /(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$|2001:db8:/, 'A safe device has a documentation address');
  }
  assert.equal((await evaluate(`JSON.parse(usMod.generateUser('PT', '', true, '', false))`)).Device, undefined,
    'No device unless asked for');
  assert.equal(await evaluate('usFetched.size'), 4, 'Only the countries asked for were fetched');

  // One person, everywhere (after the street-file counts above: it fetches Germany's): seven libraries in one country on one seed, replayed exactly.
  const everywhere = async () => {
    await evaluate("byId('ev-output').textContent = ''; byId('ev-status').className = 'status'; byId('ev-country').value = 'DE'; byId('ev-seed').value = '1'; byId('ev-generate').click()");
    await waitFor(() => evaluate('byId("ev-status").classList.contains("ready") && byId("ev-output").textContent.length > 0'), 'one person, everywhere');
    return evaluate('byId("ev-output").textContent');
  };
  const firstPerson = await everywhere();
  assert.match(await evaluate('byId("ev-status").textContent'), /Generated a person in Germany/);
  for (const row of ['Address · Address', 'Phone · Number', 'Email · Address', 'Device · Device', 'Vehicle · Vehicle', 'Weather · Today at home'])
    assert.ok(firstPerson.includes(row), 'The row ' + row + ' is present');
  assert.ok(!firstPerson.includes('not available'), 'Germany has data for every part');
  assert.ok(firstPerson.includes('Call seed (hex): 1.'));
  assert.equal(await everywhere(), firstPerson, 'The same seed and country replay every part');
  const seededUser = device => evaluate(`JSON.parse(usMod.generateUserSeeded('PT', 'female', true, 'active', ${device}, '2a'))`);
  const first = await seededUser(false);
  assert.deepEqual(await seededUser(false), first, 'A seed replays the same user');
  const withDevice = await seededUser(true);
  assert.deepEqual(await seededUser(true), withDevice, 'A seed replays the same user and device');
  assert.equal(withDevice.device.platform, withDevice.account.platform);
  const { device: _, signature: __, ...rest } = withDevice;
  const { signature: ___, ...plainRest } = first;
  assert.deepEqual(rest, plainRest, 'Asking for the device changes nothing else');
  assert.equal(first.account.status, 'active');
  assert.equal(first.address.country_code, 'PT');
  assert.equal(first.country.code, 'PT');
  const safePair = await evaluate(`JSON.parse(usMod.compareSafe('PT', '', '', true))`);
  assert.deepEqual(safePair.map(item => item.safe), [false, true]);
  assert.equal(safePair[0].user.name, safePair[1].user.name);
  assert.equal(safePair[0].user.address.formatted, safePair[1].user.address.formatted);
  assert.equal(safePair[0].user.signature.seed, safePair[1].user.signature.seed);
  assert.match(safePair[1].user.email.address, /@example\.(com|net|org)$/);
  assert.equal(safePair[0].user.device.reserved, false);
  assert.equal(safePair[1].user.device.reserved, true);
  for (const expression of ["usMod.generateUser('XX', '', true, '', true)", "usMod.generateUser('PT', 'robot', true, '', true)",
    "usMod.generateUser('', '', true, '', true)", "usMod.generateUser('PT', '', true, 'banned', true)"]) {
    assert.ok(await evaluate(`JSON.parse(${expression}).error`), 'Invalid user input must report an error: ' + expression);
  }
  await evaluate(`byId('us-country').value = 'PT'; byId('us-generate').click()`);
  await waitFor(() => evaluate('byId("us-output").querySelectorAll("tbody tr").length > 0'), 'user table');
  assert.match(await evaluate('byId("us-status").textContent'), /Generated a user in PT/);
  assert.match(await evaluate('byId("us-output").textContent'), /User-Agent/, 'The page shows the device by default');
  // The relationship page: families from the module's own lite tier.
  const familyCountries = await evaluate('JSON.parse(rlMod.supportedCountries())');
  assert.ok(familyCountries.length >= 100 && ['PT', 'US', 'JP', 'BR', 'ES'].every(code => familyCountries.includes(code)));
  const family = request => evaluate(`JSON.parse(rlMod.generateFamily(${request}))`);
  const lisbon = await family("'PT', 'female', 30, 2, 2, false, false, '2a'");
  assert.equal(lisbon.error, undefined, lisbon.error);
  assert.deepEqual(await family("'PT', 'female', 30, 2, 2, false, false, '2a'"), lisbon, 'A seed replays the same family');
  assert.equal(lisbon.country, 'PT');
  assert.equal(lisbon.members[0].role, 'anchor');
  assert.equal(lisbon.members[0].sex, 'female');
  assert.equal(lisbon.members[0].age, 30);
  assert.ok(lisbon.members.some(member => member.role === 'father') && lisbon.members.some(member => member.role === 'mother'));
  assert.ok(lisbon.members.every(member => member.name && member.name.full), 'Everyone is named');
  const plainHome = lisbon.household;
  assert.equal(plainHome, undefined, 'No household unless asked');
  const homed = await family("'PT', 'female', 30, 2, 2, true, true, '2a'");
  assert.equal(homed.error, undefined, homed.error);
  assert.equal(homed.household.members[0], 0);
  assert.deepEqual(await family("'PT', 'female', 30, 2, 2, true, true, '2a'"), homed, 'A seed replays the household');
  const lonely = await family("'PT', 'male', 40, 0, 0, false, false, '1'");
  assert.ok(lonely.members.every(member => ['anchor', 'partner'].includes(member.role)), 'No generations, only the person and partners');
  for (const expression of ["'XX', '', -1, 1, 1, false, false, ''", "'PT', 'robot', -1, 1, 1, false, false, ''", "'PT', '', -1, 3, 1, false, false, ''",
    "'PT', '', 101, 1, 1, false, false, ''", "'PT', '', -1, 1, 1, false, false, 'zz'"]) {
    assert.ok((await family(expression)).error, 'Invalid family input must report an error: ' + expression);
  }
  await evaluate(`byId('rl-country').value = 'PT'; byId('rl-seed').value = '2a'; byId('rl-generate').click()`);
  await waitFor(() => evaluate('byId("rl-output").querySelectorAll(".family-tree li").length > 0'), 'family tree');
  assert.match(await evaluate('byId("rl-status").textContent'), /Generated a family in PT/);
  assert.match(await evaluate('byId("rl-output").textContent'), /Parents/);
  await evaluate(`byId('rl-step').value = 'yes'; byId('rl-home').value = 'yes'; byId('rl-generate').click()`);
  await waitFor(() => evaluate('byId("rl-output").textContent.includes("Lives with")'), 'household');
  await evaluate(`byId('em-given').value = 'Zoë'; byId('em-family').value = 'Müller'; byId('em-year').value = '1988';
    byId('ph-country').value = 'GB'; byId('ph-compare').click(); byId('em-compare').click()`);
  assert.match(await evaluate('byId("ph-output").textContent'), /only the safe option varies/);
  assert.match(await evaluate('byId("em-output").textContent'), /only the country varies/);
  await evaluate(`byId('em-year').value = '88'; byId('em-generate').click()`);
  assert.match(await evaluate('byId("em-status").textContent'), /four digits/);
  await evaluate(`byId('em-year').value = ''; byId('em-generate').click(); byId('ph-generate').click()`);
  assert.match(await evaluate('byId("em-output").textContent'), /Local part/);
  assert.match(await evaluate('byId("ph-output").textContent'), /RFC 3966/);
  await evaluate(`byId('dv-country').value = 'JP'; byId('dv-compare').click()`);
  assert.match(await evaluate('byId("dv-output").textContent'), /in JP · only the date varies/);
  await evaluate(`byId('dv-locale').value = 'ja'; byId('dv-generate').click()`);
  assert.match(await evaluate('byId("dv-output").textContent'), /User-Agent/);
  assert.match(await evaluate('byId("dv-status").textContent'), /Generated a device in JP/);
  await evaluate(`byId('dv-locale').value = 'not a tag'; byId('dv-generate').click()`);
  assert.match(await evaluate('byId("dv-status").textContent'), /Generation failed:.*BCP 47/);
  await evaluate(`byId('dv-locale').value = ''`);
  for (const expression of ["bdMod.compareBiodata('XX')", "igMod.compareAges('XX', '')", "ogMod.compareEducation('XX', '')",
    "ctgMod.sampleCountry('invalid-region', true, 1)", "cgMod.sampleCity('XX', false, 1)"]) {
    assert.ok(await evaluate(`JSON.parse(${expression}).error`), 'Invalid filter must report an error');
  }
  await evaluate(`byId('bd-compare').click(); byId('ig-compare').click(); byId('og-compare').click(); byId('eg-generate').click();
    byId('pg-country').value = 'BR'; byId('pg-generate').click()`);
  assert.match(await evaluate('byId("bd-output").textContent'), /only sex input varies/);
  assert.match(await evaluate('byId("ig-output").textContent'), /only age input varies/);
  assert.match(await evaluate('byId("og-output").textContent'), /only education input varies/);
  assert.equal(await evaluate('document.querySelectorAll("#eg-output tbody tr").length'), 10);
  assert.match(await evaluate('byId("eg-output").textContent'), /weighted_choice_component/);
  const personaKeys = await evaluate(`Object.keys(JSON.parse(pgMod.generatePersona('BR', '', true, true, true)))`);
  assert.deepEqual(await evaluate(`Array.from(byId('pg-country').options, option => option.value).filter(Boolean)`),
    await evaluate('JSON.parse(pgMod.supportedCountries())'), "The persona country list must be persona-generator's");
  assert.deepEqual(await evaluate('Object.keys(personaSources).sort()'), personaKeys.sort());
  assert.equal(await evaluate('document.querySelectorAll("#pg-provenance tbody tr").length'), personaKeys.length);
  assert.match(await evaluate('byId("pg-output").textContent'), /Fictional persona/);
  assert.match(await evaluate('byId("pg-output").textContent'), /Home · property-generator/, 'The persona card shows its home');
  const countryButton = '#pg-output button[aria-controls="pg-country-details"]';
  await evaluate(`document.querySelector('${countryButton}').focus()`);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  assert.equal(await evaluate(`document.querySelector('${countryButton}').getAttribute('aria-expanded')`), 'true');
  await evaluate(`byId('pg-provenance').open = true; document.querySelector('#tg-output details').open = true`);

  for (const [mod, method, filter, library, filename, id, filterKey] of [
    ['ctgMod', 'sampleCountry', 'Europe', 'country-generator', 'countries.tsv', 'CCA2', 'region'],
    ['cgMod', 'sampleCity', 'BR', 'city-generator', 'cities.tsv', 'GeoNames ID', 'country_code']
  ]) {
    const eligible = (await catalogue(library, filename)).filter(row => row[filterKey] === filter);
    const n = 6000;
    const counts = await evaluate(`(() => {
      const counts = [Object.create(null), Object.create(null)];
      for (let seed = 0; seed < ${n}; ++seed) {
        for (let mode = 0; mode < 2; ++mode) {
          const value = JSON.parse(${mod}.${method}('${filter}', mode === 0, seed));
          counts[mode][value[${JSON.stringify(id)}]] = (counts[mode][value[${JSON.stringify(id)}]] || 0) + 1;
        }
      }
      return counts;
    })()`);
    const totalWeight = eligible.reduce((sum, row) => sum + Math.max(Number(row.population), 1), 0);
    const keys = new Set(eligible.map(row => id === 'CCA2' ? row.cca2 : row.geonameid));
    for (let mode = 0; mode < 2; ++mode) {
      assert.equal(Object.values(counts[mode]).reduce((sum, value) => sum + value, 0), n);
      assert.ok(Object.keys(counts[mode]).every(key => keys.has(key)));
      for (const row of eligible) {
        const probability = mode === 0 ? Math.max(Number(row.population), 1) / totalWeight : 1 / eligible.length;
        const observed = (counts[mode][id === 'CCA2' ? row.cca2 : row.geonameid] || 0) / n;
        const tolerance = 6 * Math.sqrt(probability * (1 - probability) / n) + .004;
        assert.ok(Math.abs(observed - probability) < tolerance, `${library} distribution differs from pinned model`);
      }
    }
    assert.notDeepEqual(counts[0], counts[1]);
  }
  for (const [prefix, filterId, filter] of [['cg', 'cg-country', 'BR'], ['ctg', 'ctg-region', 'Europe']]) {
    for (const count of [100, 500, 2000]) {
      await evaluate(`byId('${filterId}').value = '${filter}'; byId('${prefix}-count').value = '${count}';
        byId('${prefix}-compare').click()`);
      const distribution = await evaluate(`Array.from(document.querySelectorAll('#${prefix}-output tbody tr'),
        row => Array.from(row.cells, cell => cell.textContent))`);
      assert.deepEqual(distribution.at(-1).slice(2), [String(count), '100%', String(count), '100%']);
      assert.equal(distribution.slice(0, -1).reduce((sum, row) => sum + Number(row[2]), 0), count);
      assert.equal(distribution.slice(0, -1).reduce((sum, row) => sum + Number(row[4]), 0), count);
      assert.ok(distribution.slice(0, -1).every(row => Math.abs(parseFloat(row[3]) - 100 * Number(row[2]) / count) <= .051));
    }
  }
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('select,input')).every(control =>
    document.querySelector('label[for="' + control.id + '"]'))`), true);
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('.status')).every(status =>
    status.getAttribute('role') === 'status')`), true);
  await capture('desktop-persona', '#personagen-card');
  await capture('desktop-persona-home', '#pg-home-title');
  await capture('desktop-trait', '#traitgen-card');
  await capture('desktop-sampling', '#countrygen-card');
  await capture('desktop-occupation', '#occupationgen-card');
  await capture('desktop-persona-occupation', '#pg-provenance');
  for (const width of [375, 320, 640]) {
    await send('Emulation.setDeviceMetricsOverride', {
      width, height: 812, deviceScaleFactor: 1, mobile: true
    });
    assert.ok(await evaluate(`Array.from(document.querySelectorAll('.demo-card, .controls, .table-scroll, #tg-output > table'),
      element => element.getBoundingClientRect()).every(rect => rect.left >= 0 && rect.right <= innerWidth)`),
    `Demo content overflows at ${width}px`);
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'), `Page overflows at ${width}px`);
    if (width === 375) {
      await capture('mobile-persona', '#personagen-card');
      await capture('mobile-trait', '#traitgen-card');
      await capture('mobile-sampling', '#countrygen-card');
      await capture('mobile-occupation', '#occupationgen-card');
    }
  }
  // 640 CSS pixels also covers a 1280px viewport at 200% zoom.
  await evaluate(`byId('cg-generate').click(); byId('ctg-generate').click();
    byId('bd-generate').click(); byId('ig-generate').click(); byId('og-generate').click()`);
  for (const prefix of ['cg', 'ctg', 'bd', 'ig', 'og']) {
    assert.match(await evaluate(`byId('${prefix}-status').className`), /ready/);
    assert.ok(await evaluate(`document.querySelectorAll('#${prefix}-output tbody tr').length > 0`));
  }
  await send('Fetch.enable', { patterns: [{ urlPattern: '*traitgen_demo.wasm*' }] });
  await send('Page.reload', { ignoreCache: true });
  await waitFor(() => evaluate('document.getElementById("tg-status")?.classList.contains("error")'), 'module failure status');
  assert.equal(await evaluate('document.getElementById("tg-generate").disabled'), true);
  assert.match(await evaluate('document.getElementById("tg-status").textContent'), /Reload the page/);
  assert.equal(await evaluate('document.getElementById("tg-output").textContent.trim()'), 'Trait generator unavailable.');
  await send('Fetch.disable');
  await send('Fetch.enable', { patterns: [{ urlPattern: '*namegen_demo.js*' }] });
  await send('Page.reload', { ignoreCache: true });
  await waitFor(() => evaluate('document.getElementById("ng-status")?.classList.contains("error")'), 'missing name script');
  assert.equal(await evaluate('byId("ng-generate").disabled'), true);
  assert.match(await evaluate('byId("ng-status").textContent'), /Reload the page/);
  await waitFor(() => evaluate('igMod !== null && pgMod !== null && cgMod !== null'), 'independent modules after script failure');
  await send('Fetch.disable');
  mockBiodata = true;
  await send('Fetch.enable', { patterns: [{ urlPattern: '*biodatagen_demo.js*' }] });
  await send('Page.reload', { ignoreCache: true });
  await waitFor(() => evaluate('document.getElementById("bd-status")?.classList.contains("error")'), 'embedded data initialization failure');
  assert.equal(await evaluate('byId("bd-generate").disabled && byId("bd-compare").disabled'), true);
  assert.match(await evaluate('byId("bd-status").textContent'), /embedded data.*Reload the page/);
  assert.equal(await evaluate('bdMod'), null);
  console.log('PASS: all real Wasm demos, request-first filters/options and 64-bit replay across ten libraries and persona, pinned distributions/loadings, comparisons, provenance, names/nicknames, reference dates, input/load errors, keyboard, labels and responsive layouts.');
} finally {
  if (browser?.pid && browser.exitCode === null) {
    const exited = new Promise(resolve => browser.once('exit', resolve));
    // Chrome may exit before replying to Browser.close, so don't wait for the
    // reply; fall back to killing it if it hasn't exited shortly after.
    if (socket?.readyState === WebSocket.OPEN) send('Browser.close').catch(() => {});
    else browser.kill();
    const killTimer = setTimeout(() => browser.kill(), 5000);
    await exited;
    clearTimeout(killTimer);
  }
  socket?.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
