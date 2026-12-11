/* The catalog browser: <das-catalog-tree> on the left, and a details pane
 * that shows a data source's request form, <das-source-form>.
 *
 * The two elements are the shippable parts, src/das-catalog-tree.mjs and
 * src/das-source-form.mjs.  This file is what an application would write
 * around them: make a catalog, hand it to the tree, hand the selected
 * source to the form, and act on the requests the form builds.
 *
 * Query parameters, so a view can be bookmarked:
 *
 *   seed=URL     start from this node instead of START below
 *   flat=1       set the tree's no-collapse attribute
 *   internal=1   read the catalog from the internal test catalog, a
 *                partial copy in test/catalog/, instead of the network
 *   check=1      also click through the tree once and report the result
 *                to the node runner (make headless_test); implies internal
 *   url=1        show each request's URL under the form (on for check=1)
 *   check=live   plot real sources from the real servers and report the
 *                result (make live_test), see LIVE_PLOTS
 */

import {load, DasError} from '../build/das3js.mjs';
import '../build/das-catalog-tree.mjs';     /* defines <das-catalog-tree> */
import '../build/das-source-form.mjs';      /* defines <das-source-form> */
import {QuickPlot} from './QuickPlot.mjs';

const tree = document.getElementById('tree');
const info = document.getElementById('info');
const status = document.getElementById('status');
const seedBox = document.getElementById('seed');
const internalNote = document.getElementById('internal');
const flatBox = document.getElementById('flat');

/* See Inspect.mjs: verdicts go to the node runner when one is listening */
/* The node runner listens on 127.0.0.1 only; elsewhere there is no /log */
const RUNNER = location.hostname === '127.0.0.1';

function report(line, pass)
{
	if(!RUNNER) return;
	fetch('/log', {method: 'POST', body: line}).catch(() => {});
	if(pass !== undefined)
		fetch('/done', {method: 'POST', body: JSON.stringify({pass})}).catch(() => {});
}

/* Map the real https URLs a walk asks for onto the internal test catalog,
 * ../catalog/ under make server and make dist alike */
function testCatalogFetch(url, init)
{
	return fetch(url.replace(/^https:\/\//, '../catalog/'), init);
}

/* Text through textContent only: catalog strings come from remote servers */
function el(tag, props = {}, ...kids)
{
	const e = Object.assign(document.createElement(tag), props);
	for(const k of kids) e.append(k);
	return e;
}

const das = await load({progName: 'catalog'});

/* Without a seed: das2C's compiled in root, opened at U. Iowa */
const START = 'tag:das2.org,2012:site:/uiowa';

/* Request types the structure inspector can read; anything else, a CDF
 * file for instance, is offered as a download */
const STREAM_MIME = new Set([
	'application/vnd.das2.das2stream', 'text/vnd.das2.das2stream',
	'application/vnd.das.stream', 'text/vnd.das.stream',
]);

let cat = null;        /* the DasCatalog shown */
let src = null;        /* the DasCatSource in the details pane, freed on change */

/* One quick look for the page, full width under the panes, with its own
 * Stop button.  It outlives the source it was asked from: browsing on
 * leaves it up, and any source's Plot replaces it. */
const plot = new QuickPlot(das, document.getElementById('plot'));
let t0 = 0;

/* ************************************************************************ */
/* Details pane */

/* A link for an http(s) URL, plain text for anything else: the URL comes
 * from a catalog, and a javascript: link would run on click */
function link(url, text = url)
{
	if(!/^https?:\/\//i.test(url || '')) return text;
	return el('a', {href: url, target: '_blank', rel: 'noopener'}, text);
}

function field(dl, name, value)
{
	if(value === null || value === undefined || value === '') return;
	dl.append(el('dt', {}, name), el('dd', {}, value));
}

function freeSource()
{
	if(src){ src.free(); src = null; }
}

/* What the pane says when no source is selected */
function placeholder()
{
	info.replaceChildren(el('p', {className: 'placeholder'}, 'Select a stream source'));
}

/* Only data sources fill the pane.  Containers leave the placeholder: the
 * tree already says what is in them. */
function showNode(node)
{
	freeSource();
	placeholder();
	if(!node.isSource) return;
	info.replaceChildren();

	info.append(el('h3', {}, node.title || node.label || node.name || '(untitled)'));
	if(node.uri) info.append(el('p', {className: 'uri'}, node.uri));
	if(node.description) info.append(el('p', {}, node.description));
	showSource(node);

	/* Where it came from, for the curious, out of the way */
	const dl = el('dl', {className: 'foot'});
	field(dl, 'loaded from', link(node.url));
	info.append(dl);
}

/* A data source: a <das-source-form> drawn from its interface, and two
 * actions on the request it builds.  The form only builds and checks
 * requests; what happens to one is this page's business. */
function showSource(node)
{
	try{ src = node.source(); }
	catch(e){
		info.append(el('p', {className: 'err'}, e.message));
		return;
	}
	if(src.needsAuth)
		info.append(el('p', {}, el('span', {className: 'badge'},
				'login may be required' + (src.authRealm ? ` (${src.authRealm})` : '')),
			'  The catalog marks this source as protected; the server decides per request.'));

	const form = el('das-source-form');
	form.toggleAttribute('show-url', showUrl);   /* a debugging aid, ?url=1 */
	/* Date pickers only where typing is awkward: a touch screen, no mouse */
	form.toggleAttribute('pickers', matchMedia('(pointer: coarse)').matches);

	/* The page's buttons replace the form's own, through its actions slot */
	const draw = el('button', {type: 'button', disabled: true}, 'Plot');
	const view = el('button', {type: 'button', disabled: true}, 'View Structure');
	const save = el('button', {type: 'button', disabled: true}, 'Download');
	const note = el('span', {className: 'muted'});
	const actions = el('span', {}, draw, ' ', view, ' ', save, ' ', note);
	actions.setAttribute('slot', 'actions');
	form.append(actions);

	/* No type given: older das2 nodes, whose output is a das2 stream */
	const isStream = mime => !mime || STREAM_MIME.has(mime);
	form.addEventListener('das-change', ev => {
		const {ok, mime} = ev.detail;
		const streamOk = ok && isStream(mime);
		draw.disabled = !streamOk;
		view.disabled = !streamOk;
		save.disabled = !ok;
	});
	const title = node.title || node.label || node.name || '';
	draw.addEventListener('click', () => {
		if(plot.running){ plot.stop(); return; }
		const res = form.submit();
		if(!res || !res.ok) return;
		/* A copy of the source of its own: the plot builds pan requests
		 * from it after this page has moved on to another node */
		plot.start(node.source(), res.settings, title);
	});
	view.addEventListener('click', () => {
		const res = form.submit();
		if(res && res.ok)
			window.open('Inspect.html?url=' + encodeURIComponent(res.url), '_blank', 'noopener');
	});
	save.addEventListener('click', async () => {
		const res = form.submit();
		if(!res || !res.ok) return;
		note.textContent = 'downloading...';
		try{ note.textContent = await download(res.url); }
		catch(e){ note.textContent = `download failed: ${e.message}`; }
	});

	info.append(el('h3', {}, 'Request'), form);
	form.source = src;
}

/* Fetch a URL into memory and hand it to the browser as a file to save.
 * The name is the server's, from Content-Disposition, else the last part
 * of the URL path.  Returns a line for the page to show. */
async function download(url)
{
	const resp = await fetch(url);
	if(!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
	const m = /filename="?([^";]+)"?/i.exec(resp.headers.get('Content-Disposition') || '');
	const name = m ? m[1] : (new URL(url).pathname.split('/').pop() || 'das_data');
	const blob = await resp.blob();

	/* An object URL names the in-memory bytes; a link with a download
	 * attribute pointed at it saves them instead of navigating */
	const href = URL.createObjectURL(blob);
	const a = el('a', {href, download: name});
	document.body.append(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(href), 10000);
	return `saved ${name}, ${blob.size} bytes`;
}

/* An entry das2C can't load: the listing is all there is */
function showEntry(parent, entry)
{
	freeSource();
	const dl = el('dl');
	field(dl, 'node type', `${entry.stub.type || '?'} (not a type this das2C loads)`);
	field(dl, 'listed in', link(parent.url, parent.uri ?? parent.url));
	if(entry.urls.length)
		field(dl, 'urls', el('div', {}, ...entry.urls.map(u => el('div', {}, link(u)))));
	field(dl, 'provides', entry.provides.join(', '));
	field(dl, 'about', entry.description);
	info.replaceChildren(el('h3', {}, entry.title || entry.label), dl);
}

function showError(title, e)
{
	freeSource();
	info.replaceChildren(el('h3', {}, title),
		el('p', {className: 'err'}, (e instanceof DasError) ? e.message : `${e.name}: ${e.message}`));
}

/* ************************************************************************ */
/* The tree's events */

tree.addEventListener('das-open', ev => {
	const top = ev.detail.node;
	const ms = (performance.now() - t0).toFixed(0);
	status.textContent = `${top.uri ?? top.url}: ${top.children.length} children, ${ms} ms`;
	showNode(top);
});

tree.addEventListener('das-select', ev => {
	const {node, parent, entry} = ev.detail;
	if(node) showNode(node);
	else showEntry(parent, entry);
});

tree.addEventListener('das-error', ev => {
	const {entry, error} = ev.detail;
	if(entry === null) status.textContent = '';
	showError(entry ? (entry.title || entry.label) : 'catalog failed to open', error);
});

function open(seed, internal)
{
	freeSource();
	placeholder();
	tree.catalog = null;   /* never free a catalog the tree still holds */
	if(cat) cat.free();

	const opts = {};
	if(seed) opts.seed = seed;
	else opts.start = START;
	if(internal) opts.fetch = testCatalogFetch;
	cat = das.newCatalog(opts);

	status.textContent = 'loading...';
	t0 = performance.now();
	tree.catalog = cat;   /* the element loads and draws it */
}

/* ************************************************************************ */
/* Headless check, on the internal test catalog: open the tree, then click
 * down to the TRACERS-1 L2 MSC BAC SourceSet.  Of its flex and das2 DSDF
 * sources das2C loads only flex, so its row should collapse into that.
 * With no-collapse, the Voyager 1 PWS SpecAnalyzer-4s-Efield Collection
 * must open as a container.
 * Done the way a user would, through the shadow root's rows and click(). */

function next(type)
{
	return new Promise(resolve => tree.addEventListener(type, ev => resolve(ev), {once: true}));
}

/* Click the row labeled lbl among the rows under 'under' (a <ul>) and
 * return its das-select detail.  :scope > li pins it to that one level. */
function findRow(under, lbl)
{
	const row = Array.from(under.querySelectorAll(':scope > li > [part=row]'))
		.find(r => r.querySelector('[part=label]').textContent === lbl);
	if(!row) throw new Error(`no row '${lbl}'`);
	return row;
}

/* A leaf: no aria-expanded and no twisty painted */
function drawnAsLeaf(row)
{
	return !row.hasAttribute('aria-expanded') && row.querySelector('.twisty').textContent === '';
}

async function clickRow(under, lbl)
{
	const row = findRow(under, lbl);
	const picked = Promise.race([next('das-select'), next('das-error')]);
	row.click();
	const ev = await picked;
	if(ev.type === 'das-error') throw ev.detail.error;
	return {row, ...ev.detail};
}

/* The MSC BAC request form, as a user would drive it: examples, a typed
 * time das2C rejects, then a day-of-year time it reads */
function checkForm()
{
	const form = info.querySelector('das-source-form');
	if(!form) throw new Error('no request form for MSC BAC');
	const fr = form.shadowRoot;
	const btn = lbl => [...info.querySelectorAll('[slot=actions] button')].find(b => b.textContent === lbl);
	const [draw, view, save] = ['Plot', 'View Structure', 'Download'].map(btn);

	const exBtns = [...fr.querySelectorAll('[part=examples] button')].filter(b => b.textContent !== 'Defaults');
	if(exBtns.length !== 2) throw new Error(`${exBtns.length} example buttons`);
	exBtns[1].click();   /* asks for CDF, which can only be downloaded */
	if(!form.current.ok || form.current.mime !== 'application/x-cdf')
		throw new Error(`CDF example: ok ${form.current.ok}, mime '${form.current.mime}'`);
	if(!draw.disabled || !view.disabled || save.disabled) throw new Error('CDF example: want Download only');
	const fmtNow = fr.querySelector('[data-section=formats] summary .now').textContent;
	if(fmtNow !== ': CDF file') throw new Error(`format heading '${fmtNow}'`);
	exBtns[0].click();
	if(view.disabled) throw new Error('das stream example: View Structure is off');

	/* 'change' is what a browser fires when a typed value is committed */
	const tmin = fr.getElementById('f-coords.time.min');
	const type = text => { tmin.value = text; tmin.dispatchEvent(new Event('change')); };
	const row = tmin.parentElement;

	type('Tuesday');
	const why = row.querySelector('[part=why]').textContent;
	if(!why.includes('Tuesday') || tmin.getAttribute('aria-invalid') !== 'true' || !save.disabled)
		throw new Error(`bad time: why '${why}', download ${save.disabled ? 'off' : 'on'}`);

	type('2026-195T22:11');
	const echo = row.querySelector('.echo').textContent;
	if(echo !== '= 2026-07-14T22:11:00') throw new Error(`day of year echo '${echo}'`);
	if(!form.current.ok || row.querySelector('[part=why]').textContent !== '')
		throw new Error('day of year time refused');
	/* The URL line reads decoded but links to the real URL */
	const urlA = fr.querySelector('[part=url] a');
	if(!urlA || urlA.href !== form.current.url || !form.current.url.includes('read.time.min=2026-195T22:11')
	   || !urlA.textContent.includes('read.time.min=2026-195T22:11'))
		throw new Error(`url line '${urlA?.textContent}' -> ${urlA?.href}`);

	/* Defaults: back to the source's own, which has no times */
	const defs = [...fr.querySelectorAll('[part=examples] button')].find(b => b.textContent === 'Defaults');
	defs.click();
	if(tmin.value !== '' || form.current.ok || !save.disabled)
		throw new Error(`Defaults left time '${tmin.value}', ok ${form.current.ok}`);
	return `form: 2 examples, a bad time flagged, 2026-195T22:11 read as 2026-07-14T22:11:00, `
		+ `decoded URL linked, Defaults clears`;
}

async function selfCheck()
{
	const opened = await Promise.race([next('das-open'), next('das-error')]);
	if(opened.type === 'das-error') throw opened.detail.error;

	const top = opened.detail.node;
	if(top.uri !== START) throw new Error(`opened ${top.uri}`);
	const ul = tree.shadowRoot.querySelector('ul');
	const n = ul.querySelectorAll(':scope > li > [part=row]').length;
	if(n !== top.children.length) throw new Error(`${n} rows for ${top.children.length} children`);

	let at = ul, sel;
	for(const lbl of ['Tracers', 'TRACERS-1', 'L2']){
		sel = await clickRow(at, lbl);
		if(sel.row.getAttribute('aria-expanded') !== 'true') throw new Error(`${lbl} did not open`);
		const kids = sel.row.parentElement.querySelectorAll(':scope > ul > li > [part=row]').length;
		if(kids !== sel.node.children.length) throw new Error(`${kids} rows under ${lbl}, ${sel.node.children.length} children`);
		at = sel.row.parentElement.querySelector(':scope > ul');
	}
	if(info.querySelector('.placeholder') === null || info.childElementCount !== 1)
		throw new Error('a container filled the details pane');

	if(!drawnAsLeaf(findRow(at, 'MSC BAC'))) throw new Error('MSC BAC drawn as a container before opening');
	sel = await clickRow(at, 'MSC BAC');
	if(!sel.node.isSource) throw new Error(`MSC BAC gave a ${sel.node.kind}, not a source`);
	if(sel.parent.kind !== 'srcset' || sel.entry.name !== 'flex')
		throw new Error(`MSC BAC collapsed to ${sel.parent.kind} / ${sel.entry.name}`);
	if(sel.row.hasAttribute('aria-expanded') || sel.row.parentElement.querySelector('ul'))
		throw new Error('MSC BAC row still drawn as a container');
	const srcUri = sel.node.uri;

	const formMsg = checkForm();
	const SA = 'SpecAnalyzer-4s-Efield';

	/* no-collapse redraws the tree; the Collection must then open as one */
	const redrawn = next('das-open');
	tree.noCollapse = true;
	await redrawn;
	at = tree.shadowRoot.querySelector('ul');
	for(const lbl of ['Voyager', '1', 'PWS', SA]){
		if(lbl === SA && drawnAsLeaf(findRow(at, lbl)))
			throw new Error(`with no-collapse ${SA} drawn as a source`);
		sel = await clickRow(at, lbl);
		at = sel.row.parentElement.querySelector(':scope > ul');
	}
	if(sel.node.kind !== 'collection' || sel.row.getAttribute('aria-expanded') !== 'true')
		throw new Error(`with no-collapse ${SA} gave a ${sel.node.kind}`);
	const nColl = at.querySelectorAll(':scope > li > [part=row]').length;

	/* An entry das2C can't load: its pane links the listing and each URL */
	at = tree.shadowRoot.querySelector('ul');
	for(const lbl of ['Tracers', 'TRACERS-1', 'L2', 'MSC BAC']){
		sel = await clickRow(at, lbl);
		at = sel.row.parentElement.querySelector(':scope > ul');
	}
	sel = await clickRow(at, 'Das2 DSDF');
	if(sel.node !== null) throw new Error(`Das2 DSDF loaded as a ${sel.node.kind}`);
	const hrefs = Array.from(info.querySelectorAll('a'), a => a.href);
	if(!hrefs.some(h => h.endsWith('/l2/msc_bac.json')) || !hrefs.some(h => h.endsWith('/l2/msc_bac/das2.d2t')))
		throw new Error(`entry pane links: ${hrefs.join(' ')}`);

	/* The rare case, from the hand-made test/catalog/local/srcsets.json: a
	 * SourceSet with two usable sources is drawn as a source until opened,
	 * then gets its twisty and opens as a container.  Detach first so the
	 * attribute change has no catalog to redraw, see open(). */
	tree.catalog = null;
	tree.noCollapse = false;
	const reopened = next('das-open');
	open('https://local/srcsets.json', true);
	await reopened;
	at = tree.shadowRoot.querySelector('ul');
	for(const lbl of ['MSC BAC', 'Two das2'])
		if(!drawnAsLeaf(findRow(at, lbl))) throw new Error(`${lbl} drawn as a container before opening`);

	sel = await clickRow(at, 'Two das2');
	if(sel.node.kind !== 'srcset' || sel.row.getAttribute('aria-expanded') !== 'true')
		throw new Error(`'Two das2' gave a ${sel.node.kind}, expanded ${sel.row.getAttribute('aria-expanded')}`);
	const nTwo = sel.row.parentElement.querySelectorAll(':scope > ul > li > [part=row]').length;
	if(nTwo !== 2) throw new Error(`${nTwo} rows under 'Two das2'`);
	sel = await clickRow(at, 'MSC BAC');
	if(!sel.node.isSource || sel.entry.name !== 'flex')
		throw new Error(`seeded MSC BAC gave a ${sel.node.kind} / ${sel.entry.name}`);

	const plotMsg = await checkPlot();

	return `opened ${top.uri}, ${n} rows; down to L2, MSC BAC collapsed to ${srcUri}; ${formMsg}; `
		+ `with no-collapse ${SA} opened with ${nColl} row(s), the DSDF entry linked; `
		+ `a two-source set drawn as a source opened with ${nTwo}; ${plotMsg}`;
}

/* Plot one source's example the way a user would: show the source, press
 * its example button, press Plot, wait for the run.  exLabel null takes
 * the first example.  minLit is the share of the canvas that must be
 * painted brighter than the background.  Returns the run's result. */
/* change, if given, adjusts the example before plotting: property
 * spellings to values, {'time.res': '60'}, looked up through the source
 * since full keys follow each node's own spelling */
async function plotExample(node, exLabel, minLit, change = null)
{
	showNode(node);
	const form = info.querySelector('das-source-form');
	const exs = [...form.shadowRoot.querySelectorAll('[part=examples] button')]
		.filter(b => b.textContent !== 'Defaults');
	const ex = exLabel ? exs.find(b => b.textContent === exLabel) : exs[0];
	if(!ex) throw new Error(`${node.uri}: no example '${exLabel ?? 'any'}'`);
	ex.click();
	if(change){
		const set = {...form.settings};
		for(const [k, v] of Object.entries(change)){
			const key = form.source.key(k);
			if(key === null) throw new Error(`${node.uri}: no property '${k}'`);
			set[key] = v;
		}
		form.settings = set;
	}
	const draw = [...info.querySelectorAll('[slot=actions] button')].find(b => b.textContent === 'Plot');
	if(!draw || draw.disabled) throw new Error(`${node.uri}: Plot button missing or off`);

	draw.click();
	const stop = document.querySelector('#plot .qp-stop');
	if(!stop || stop.hidden) throw new Error('no Stop button on the plot while running');
	const r = await plot.done;
	if(r.state !== 'done' || r.kind !== 'spectrogram')
		throw new Error(`${node.uri}: plot ${r.state}, ${r.kind}: ${r.message}`);
	if(!stop.hidden) throw new Error('Stop button still showing after the plot finished');

	const share = litShare();
	if(share < minLit)
		throw new Error(`${node.uri}: ${(100 * share).toFixed(1)}% of the canvas painted, want ${100 * minLit}%`);
	return {...r, share, draw};
}

/* Share of the plot canvas brighter than the background */
function litShare()
{
	const cv = document.querySelector('#plot .qp-canvas');
	const px = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height).data;
	let lit = 0;
	for(let i = 0; i < px.length; i += 4) if(px[i] + px[i + 1] + px[i + 2] > 60) ++lit;
	return lit / (cv.width * cv.height);
}

/* Drag the plot right by frac of the data area's width, as a mouse
 * would, and wait for the exposed span to be fetched and painted.  The
 * x range must move back in time by that fraction (to a pixel's worth),
 * and at least one gap fetch must have run and finished. */
async function dragPlot(frac)
{
	const cv = document.querySelector('#plot .qp-canvas');
	const box = cv.getBoundingClientRect();
	const before = plot.range;
	/* The color range, as the caption gives it, must survive the pan:
	 * old and new columns share one scale */
	const color = () => document.querySelector('#plot .qp-caption').textContent.match(/color [^,;]+/)?.[0];
	const color0 = color();
	/* Data area width: the canvas less QuickPlot's side margins, which
	 * a synthesized drag mid-canvas doesn't need exactly */
	const dx = (box.width - 80) * frac;
	const x0 = box.left + box.width / 2, y = box.top + box.height / 3;
	const send = (type, x) => cv.dispatchEvent(new PointerEvent(type, {
		clientX: x, clientY: y, button: 0, buttons: type === 'pointerup' ? 0 : 1,
		pointerId: 1, isPrimary: true, bubbles: true,
	}));
	send('pointerdown', x0);
	send('pointermove', x0 + dx / 2);
	send('pointermove', x0 + dx);
	send('pointerup', x0 + dx);
	const r = await plot.done;
	const after = plot.range;
	const span = before.t1 - before.t0;
	const moved = (before.t0 - after.t0) / span;
	if(Math.abs(moved - frac) > 0.01)
		throw new Error(`drag of ${frac} moved the time axis by ${moved.toFixed(3)}`);
	if(Math.abs((after.t1 - after.t0) - span) > 1) throw new Error('drag changed the time span');
	if(color() !== color0) throw new Error(`pan changed the ${color0} to ${color()}`);
	if(r.state !== 'done' || !(r.gaps > 0))
		throw new Error(`pan fill ${r.state}, ${r.gaps} gap(s): ${r.message}`);
	const text = document.querySelector('#plot .qp-range').textContent;
	if(!text.startsWith(new Date(after.t0).toISOString().slice(0, 16)))
		throw new Error(`header range '${text}' doesn't follow the pan`);
	return {...r, moved, share: litShare()};
}

/* Pop the plot out over the page and back, by its button both ways.
 * Each is a new renderer at the new size and a fetch of the window on
 * screen, which must not move.  The return goes through history.back(),
 * so it is waited for by its popstate; QuickPlot's own listener, added
 * first, has queued the work by the time ours runs. */
async function popPlot()
{
	const wrap = document.querySelector('#plot .qp');
	const btn = wrap.querySelector('.qp-pop');
	const cv = wrap.querySelector('.qp-canvas');
	if(btn.hidden) throw new Error('no Pop out button on a painted plot');
	const range = plot.range, h0 = cv.height;

	btn.click();
	const r = await plot.done;
	if(!wrap.classList.contains('qp-out')) throw new Error('Pop out left the plot in the page');
	if(r.state !== 'done' || r.kind !== 'spectrogram') throw new Error(`popped out ${r.state}, ${r.kind}: ${r.message}`);
	const h1 = cv.height, share = litShare();
	if(h1 <= h0) throw new Error(`popped out canvas ${h1} px high, ${h0} in the page`);
	const bot = cv.getBoundingClientRect().bottom;
	if(bot > innerHeight + 1) throw new Error(`popped out canvas ends at ${bot}, viewport ${innerHeight}`);

	const back = new Promise(res => addEventListener('popstate', res, {once: true}));
	btn.click();
	await back;
	const s = await plot.done;
	if(wrap.classList.contains('qp-out')) throw new Error('Return left the plot popped out');
	if(s.state !== 'done') throw new Error(`returned ${s.state}: ${s.message}`);
	if(cv.height !== h0) throw new Error(`returned canvas ${cv.height} px high, ${h0} before`);
	const now = plot.range;
	if(now.t0 !== range.t0 || now.t1 !== range.t1) throw new Error('pop out moved the time range');
	return {h0, h1, share};
}

/* Zoom by Ctrl+wheel, then by a two finger pinch, as synthesized events.
 * Each must scale the span as asked, keep the time under the cursor (or
 * the first finger) where it was, keep the colors, and ask the server for
 * about one sample per column.  A plain wheel in the page must be left to
 * the page.  Geometry: QuickPlot's in-page margins, 66 px left and 14
 * right, are needed exactly here to find the time under a pointer. */
async function zoomPlot()
{
	const cv = document.querySelector('#plot .qp-canvas');
	const color = () => document.querySelector('#plot .qp-caption').textContent.match(/color [^,;]+/)?.[0];
	const color0 = color();
	const box = cv.getBoundingClientRect();
	const L = box.left + 66, W = box.width - 80;
	const y = box.top + box.height / 3;
	const s = window.devicePixelRatio || 1;
	const dw = cv.width - Math.round(66 * s) - Math.round(14 * s);
	const sleep = ms => new Promise(res => setTimeout(res, ms));

	/* Checks one zoom: span ratio k, time at fraction f held, the colors,
	 * and the resolution the request carried */
	const check = (what, before, k, f) => {
		const after = plot.range;
		const s0 = before.t1 - before.t0, s1 = after.t1 - after.t0;
		if(Math.abs(s1 / s0 - k) > 0.01) throw new Error(`${what}: span went ${(s1 / s0).toFixed(3)}, want ${k.toFixed(3)}`);
		const drift = Math.abs((after.t0 + f * s1) - (before.t0 + f * s0)) / s0;
		if(drift > 0.002) throw new Error(`${what}: the time under the pointer moved ${drift.toFixed(4)} of the span`);
		if(color() !== color0) throw new Error(`${what}: the ${color0} became ${color()}`);
		const res = new URL(plot.url, location.href).searchParams.get('resolution');
		const want = String(Number((s1 / 1e3 / dw).toPrecision(3)));
		if(res !== want) throw new Error(`${what}: resolution=${res} in the request, want ${want}`);
		return s1;
	};

	/* Plain wheel in the page: not ours */
	const plain = new WheelEvent('wheel', {clientX: L + W / 2, clientY: y, deltaY: 100, cancelable: true, bubbles: true});
	cv.dispatchEvent(plain);
	if(plain.defaultPrevented) throw new Error('a plain wheel in the page was taken from the page');

	/* Ctrl+wheel: 231 px of wheel is exp(0.003 * -231), half the span */
	let before = plot.range;
	const f = 0.25;
	cv.dispatchEvent(new WheelEvent('wheel', {clientX: L + f * W, clientY: y, deltaY: -231,
		ctrlKey: true, cancelable: true, bubbles: true}));
	await sleep(400);   /* the gesture settles after 250 ms */
	let r = await plot.done;
	if(r.state !== 'done') throw new Error(`wheel zoom ${r.state}: ${r.message}`);
	const sWheel = check('wheel', before, Math.exp(0.003 * -231), f);

	/* Pinch: fingers at 0.3 and 0.7, the second moves out to 0.9, so the
	 * span scales by 0.4 / 0.6 about the first finger's time */
	before = plot.range;
	const send = (type, id, fx) => cv.dispatchEvent(new PointerEvent(type, {
		clientX: L + fx * W, clientY: y, pointerId: id, pointerType: 'touch',
		isPrimary: id === 11, button: 0, buttons: type === 'pointerup' ? 0 : 1, bubbles: true,
	}));
	send('pointerdown', 11, 0.3);
	send('pointerdown', 12, 0.7);
	send('pointermove', 12, 0.8);
	send('pointermove', 12, 0.9);
	send('pointerup', 12, 0.9);
	send('pointerup', 11, 0.3);
	r = await plot.done;
	if(r.state !== 'done') throw new Error(`pinch zoom ${r.state}: ${r.message}`);
	const sPinch = check('pinch', before, 0.4 / 0.6, 0.3);

	return {sWheel, sPinch, share: litShare()};
}

/* Offline: test/catalog/local/plot.json, whose one source is the 2018
 * Voyager SA node answered by das2C's ex04 example stream.  2018 nodes
 * spell the time range coords.time.minimum, so this also covers reading
 * it back through DasCatSource.key().  The example is sparse; the live
 * check below is the one that shows a full picture. */
async function checkPlot()
{
	tree.catalog = null;
	const opened = next('das-open');
	open('https://local/plot.json', true);
	await opened;
	const sel = await clickRow(tree.shadowRoot.querySelector('ul'), 'Voyager 1 SA file');
	if(!sel.node || !sel.node.isSource) throw new Error('plot source did not load');

	const kMin = src.key('time.min');
	if(!/^coords\.time\.min(imum)?$/.test(kMin || '')) throw new Error(`time.min resolves to '${kMin}'`);

	const r = await plotExample(sel.node, 'The example day', 0.02);

	/* The Voyager SA stream marks no y scale, on bins from 10 Hz to 56 kHz
	 * in log steps: drawn log, said so in the caption, nothing flagged */
	const warn = document.querySelector('#plot .qp-warn');
	if(!warn.hidden) throw new Error(`Voyager SA flagged: ${warn.textContent}`);
	const cap = document.querySelector('#plot .qp-caption').textContent;
	if(!/log y from the bin spacing/.test(cap)) throw new Error(`Voyager SA caption: '${cap}'`);

	/* The static server ignores the query and sends the whole day again,
	 * which lands where the pan moved it: the lit share drops only by what
	 * slid off the right edge */
	const p = await dragPlot(0.25);
	if(p.share < r.share * 0.5) throw new Error(`after the pan ${(100 * p.share).toFixed(1)}% lit`);

	const o = await popPlot();
	if(o.share < p.share * 0.5) throw new Error(`popped out ${(100 * o.share).toFixed(1)}% lit`);

	const z = await zoomPlot();

	/* Stop before the first byte: the run must say so, not fail */
	r.draw.click();
	document.querySelector('#plot .qp-stop').click();
	const s = await plot.done;
	if(s.state !== 'stopped') throw new Error(`stopped run ended '${s.state}': ${s.message}`);
	if(r.draw.disabled) throw new Error('Plot off after Stop');

	return `plot: ${kMin} read back, ${r.bytes} bytes painted as a ${r.kind}, `
		+ `${(100 * r.share).toFixed(0)}% lit, panned ${p.moved.toFixed(2)} with `
		+ `${(100 * p.share).toFixed(0)}% lit, popped out ${o.h0} to ${o.h1} px high `
		+ `with ${(100 * o.share).toFixed(0)}% lit and back, zoomed by wheel to `
		+ `${(z.sWheel / 3600e3).toFixed(1)} h and by pinch to ${(z.sPinch / 3600e3).toFixed(1)} h `
		+ `with ${(100 * z.share).toFixed(0)}% lit, Stop honored`;
}

/* ************************************************************************ */
/* Live check (make live_test): plot real sources from the real catalog,
 * dense ones, so a broken painter or axis shows as a failure here and as
 * an odd picture to anyone watching.  Each is loaded by catalog URI; a
 * Collection is replaced by the source das2C can load in it, as the tree
 * does.  Examples are the catalogs' own, so they can change upstream. */
const LIVE_PLOTS = [
	/* Perijove 16 at the example's 86.4 s, about 1.75 MB; 83 MB at full
	 * resolution if the resolution parameter goes missing */
	['tag:das2.org,2012:site:/uiowa/juno/wav/survey', 'Perijove 16'],
	/* Voyager 1 wideband spectra, closest approach to Jupiter, from the
	 * 4-bit waveform receiver.  The example asks for 43.2 s, just under the
	 * server's 60 s cache, so it gets the 6 s one: 10 MB.  At 60 s it is
	 * 1.9 MB in well under a second. */
	['tag:das2.org,2012:site:/uiowa/voyager/1/pws/uncalibrated/highrate_spectrogram',
	 'Jupiter Encounter', {'time.res': '60'}],
];

async function liveCheck()
{
	/* The page opens the live root after starting this; wait for it */
	await next('das-open');
	const out = [];
	for(const [uri, exLabel, change] of LIVE_PLOTS){
		let node = await cat.resolve(uri);
		if(!node.isSource){
			const k = node.children.find(c => c.loadable);
			if(!k) throw new Error(`${uri}: nothing loadable in a ${node.kind}`);
			node = await node.child(k.name);
		}
		const r = await plotExample(node, exLabel, 0.25, change);
		/* Both live examples mark their y scale the way their bins look */
		const warn = document.querySelector('#plot .qp-warn');
		if(!warn.hidden) throw new Error(`${uri}: mis-marked note shown: ${warn.textContent}`);
		/* Pan back a quarter: only that quarter is requested, and the
		 * picture stays about as full */
		const p = await dragPlot(0.25);
		if(p.share < 0.25) throw new Error(`${uri}: after the pan ${(100 * p.share).toFixed(1)}% lit`);
		/* Then zoom in, by wheel and by pinch: about a third of the span.
		 * The floor is low on purpose: zoomed in, records spread apart and
		 * the gap fill covers only so much. */
		const z = await zoomPlot();
		if(z.share < 0.10) throw new Error(`${uri}: zoomed in ${(100 * z.share).toFixed(1)}% lit`);
		out.push(`${uri.slice(uri.indexOf('/uiowa/') + 7)}: ${r.bytes} bytes, ${(100 * r.share).toFixed(0)}% lit, `
			+ `pan fill ${p.bytes} bytes, ${(100 * p.share).toFixed(0)}% lit, `
			+ `zoomed to ${(z.sPinch / 3600e3).toFixed(2)} h, ${(100 * z.share).toFixed(0)}% lit`);
	}
	return out.join('; ');
}

/* ************************************************************************ */

document.getElementById('form').addEventListener('submit', ev => {
	ev.preventDefault();
	const q = new URLSearchParams();
	if(seedBox.value.trim()) q.set('seed', seedBox.value.trim());
	if(internal) q.set('internal', '1');
	if(flatBox.checked) q.set('flat', '1');
	history.replaceState(null, '', '?' + q);
	/* After open(): a no-collapse change redraws whatever catalog the tree
	 * holds, and the old one is freed by then */
	open(seedBox.value.trim(), internal);
	tree.noCollapse = flatBox.checked;
});

const q = new URLSearchParams(location.search);
seedBox.value = q.get('seed') || '';
const check = q.get('check') === '1';
const live = q.get('check') === 'live';
const showUrl = check || q.get('url') === '1';
const internal = check || q.get('internal') === '1';
internalNote.hidden = !internal;
flatBox.checked = q.get('flat') === '1';
tree.noCollapse = flatBox.checked;

if(check)
	selfCheck().then(
		msg => report(`INFO: catalog tree: ${msg}`, true),
		e => report(`ERROR: catalog tree: ${e.message}`, false));
else if(live)
	liveCheck().then(
		msg => report(`INFO: live plots: ${msg}`, true),
		e => report(`ERROR: live plots: ${e.message}`, false));
open(seedBox.value, internal);
