import rehypeParse from "rehype-parse";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified } from "unified";
import { detectEmbed } from "@/lib/embeds/detect";
import { previewSanitizeSchema } from "@/lib/markdown/sanitize-schema";
import { withWs } from "@/lib/workspace-client";

// Canonical wiki-link regex (llm-wiki-pm ground truth).
// Groups: 1=slug  2=alias  3=anchor
const WIKI_LINK_RE = /\[\[([^\]|#]+)(?:\|([^\]]*)|#([^\]]*))?\]\]/g;
const SLUG_VALID_RE = /^[a-z0-9-]+$/;

/**
 * Pre-process markdown to convert wiki-links to HTML anchors
 * before the remark pipeline (which treats [[ as plain text).
 *
 * Handles three forms:
 *   [[slug]]          - bare
 *   [[slug|alias]]    - aliased
 *   [[slug#anchor]]   - anchored
 *
 * Slugs that fail ^[a-z0-9-]+$ validation are left as plain text.
 */
function convertWikiLinks(markdown: string): string {
	return markdown.replace(
		WIKI_LINK_RE,
		(
			_match: string,
			rawSlug: string,
			alias: string | undefined,
			anchor: string | undefined,
		): string => {
			const slug = rawSlug.trim();
			if (!SLUG_VALID_RE.test(slug)) return _match;
			const visibleText = alias ?? (anchor ? `${slug}#${anchor}` : slug);
			const href = anchor ? `#wiki:${slug}#${anchor}` : `#wiki:${slug}`;
			const aliasAttr = alias !== undefined ? ` data-alias="${alias}"` : "";
			const anchorAttr = anchor !== undefined ? ` data-anchor="${anchor}"` : "";
			return `<a data-wiki-link="true" data-slug="${slug}"${aliasAttr}${anchorAttr} href="${href}" class="wiki-link">${visibleText}</a>`;
		},
	);
}

/**
 * Post-process HTML to fix task list structure for Tiptap compatibility.
 * remark-gfm outputs: <li><input type="checkbox" ...> text</li>
 * Tiptap expects:     <li data-type="taskItem" data-checked="..."><label><input ...></label><div><p>text</p></div></li>
 * And the parent <ul> needs class="task-list" and data-type="taskList".
 */
function fixTaskListHtml(html: string): string {
	// Convert task list <ul> with contains-task-list class
	html = html.replace(
		/<ul class="contains-task-list">/g,
		'<ul data-type="taskList" class="task-list">',
	);

	// Convert each task list item to Tiptap's expected structure
	html = html.replace(
		/<li class="task-list-item">\s*<input type="checkbox"([^>]*)>\s*([\s\S]*?)(?=<\/li>)/g,
		(_match, attrs: string, content: string) => {
			const checked = attrs.includes("checked");
			const cleanContent = content.trim();
			return `<li data-type="taskItem" data-checked="${checked}"><label><input type="checkbox"${checked ? " checked" : ""}></label><div><p>${cleanContent}</p></div>`;
		},
	);

	return html;
}

/**
 * Upgrade broken `<video src="https://youtu.be/...">` (or any non-file video URL
 * that points at a known embed provider) into a real iframe embed block.
 *
 * This heals content written before we had proper embed support, and also any
 * time the TipTap schema round-trip collapsed an iframe into a video tag.
 */
function upgradeProviderVideos(html: string): string {
	return html.replace(
		/<video\b([^>]*)\bsrc="([^"]+)"([^>]*)><\/video>/gi,
		(match, _before: string, src: string, _after: string) => {
			const detected = detectEmbed(src);
			if (!detected || detected.provider === "video") return match;

			const aspect = detected.aspectRatio
				? ` data-aspect-ratio="${detected.aspectRatio}"`
				: "";
			return (
				`<div data-embed="true" data-provider="${detected.provider}"` +
				` data-src="${detected.embedUrl}"` +
				` data-original-url="${detected.originalUrl}"${aspect}>` +
				`<iframe src="${detected.embedUrl}"` +
				` data-embed-provider="${detected.provider}"` +
				` allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen"` +
				` allowfullscreen loading="lazy" frameborder="0"></iframe>` +
				`</div>`
			);
		},
	);
}

/**
 * Rewrite relative URLs (./file.pdf, ../image.png) to /api/assets/{dir}/file
 * where {dir} is the page's directory (dirname of pagePath), and convert PDF
 * links to inline embedded viewers.
 * Applies to href, src, and data-src attributes (the last is used by embed blocks).
 *
 * With `bases` (public share views) links point at the share's own routes —
 * `bases.page` for href, `bases.asset` for src and data-src — each carrying the
 * target as `?path=`. An anonymous visitor has no session, so /api/assets would
 * refuse them. `pagePath` must then be relative to the share root.
 */
function resolveRelativeUrls(
	html: string,
	pagePath: string,
	bases?: { asset: string; page: string },
): string {
	// Base directory is the page's parent dir, not the page file itself.
	const slash = pagePath.lastIndexOf("/");
	const dirPath = slash === -1 ? "" : pagePath.slice(0, slash);

	// Any relative URL, with or without a leading ./ — "img/x.svg" as well as
	// "./img/x.svg" and "../x.pdf". Not absolute paths, not URLs with a scheme
	// (http:, data:, mailto:), not fragments or queries.
	const REL = '((?![a-zA-Z][a-zA-Z0-9+.-]*:|/|#|\\?)[^"]+)';
	const relAttr = (attr: string) => new RegExp(`(?<![-\\w])${attr}="${REL}"`, "g");

	const join = (file: string): string => {
		const parts = (dirPath ? dirPath.split("/") : []).concat(file.split("/"));
		const out: string[] = [];
		for (const seg of parts) {
			if (seg === "" || seg === ".") continue;
			if (seg === "..") out.pop();
			else out.push(seg);
		}
		return out.join("/");
	};

	if (bases) {
		const target = (file: string, base: string): string =>
			`${base}?path=${encodeURIComponent(join(file))}`;
		html = html.replace(
			relAttr("href"),
			(_match, file: string) => `href="${target(file, bases.page)}"`,
		);
		html = html.replace(
			relAttr("src"),
			(_match, file: string) => `src="${target(file, bases.asset)}"`,
		);
		html = html.replace(
			relAttr("data-src"),
			(_match, file: string) => `data-src="${target(file, bases.asset)}"`,
		);
		return html;
	}

	const toAbs = (file: string): string => {
		// Deliberately unprefixed. The workspace-scoping pass below matches on a
		// bare /api/assets/ prefix and calls withWs(), which applies the URL
		// prefix itself. Prefixing here would stop that regex matching, so the
		// asset would ship without ?root= and fail to resolve behind the proxy.
		return `/api/assets/${join(file)}`;
	};

	html = html.replace(
		relAttr("href"),
		(_match, file: string) => `href="${toAbs(file)}"`,
	);

	html = html.replace(
		relAttr("src"),
		(_match, file: string) => `src="${toAbs(file)}"`,
	);

	html = html.replace(
		relAttr("data-src"),
		(_match, file: string) => `data-src="${toAbs(file)}"`,
	);

	// Mark PDF links with a data attribute so the editor can handle them
	html = html.replace(
		/<a([^>]*?)href="([^"]*\/api\/assets\/[^"]+\.pdf)"([^>]*?)>/gi,
		(_match, before: string, url: string, after: string) => {
			return `<a${before}href="${url}"${after} data-pdf-link="true">`;
		},
	);

	return html;
}

// GitHub alerts: a blockquote whose first line is [!NOTE], [!TIP], [!IMPORTANT],
// [!WARNING] or [!CAUTION] becomes the editor's callout node
// (div[data-callout] with data-callout-type = the lowercased kind).
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n)?/i;
type MdNode = { type: string; value?: string; children?: MdNode[]; data?: Record<string, unknown> };
function remarkGithubAlerts() {
	const walk = (node: MdNode): void => {
		for (const child of node.children ?? []) walk(child);
		if (node.type !== "blockquote") return;
		const first = node.children?.[0];
		const text = first?.type === "paragraph" ? first.children?.[0] : undefined;
		if (!text || text.type !== "text" || typeof text.value !== "string") return;
		const m = ALERT_RE.exec(text.value);
		if (!m) return;
		text.value = text.value.slice(m[0].length);
		if (text.value === "") first!.children!.shift();
		if (first!.children!.length === 0) node.children!.shift();
		const kind = m[1]!.toLowerCase();
		node.data = {
			...(node.data ?? {}),
			hName: "div",
			hProperties: { dataCallout: "true", dataCalloutType: kind },
		};
	};
	return (tree: MdNode) => walk(tree);
}

// ```html preview fences become the HtmlPreview node (a sandboxed iframe).
function remarkHtmlPreview() {
	const walk = (node: MdNode & { lang?: string; meta?: string }): void => {
		const kids = node.children ?? [];
		for (let i = 0; i < kids.length; i++) {
			const c = kids[i] as MdNode & { lang?: string; meta?: string };
			if (c.type === "code" && c.lang === "html" && (c.meta ?? "").trim() === "preview") {
				kids[i] = {
					type: "htmlPreview",
					data: {
						hName: "div",
						hProperties: { dataHtmlPreview: "true", dataSrcdoc: c.value ?? "" },
					},
				};
			} else walk(c);
		}
	};
	return (tree: MdNode) => walk(tree);
}

// $…$ and $$…$$ become the Mathematics extension's nodes, which render KaTeX.
const mathHandlers = {
	math: (_state: unknown, node: { value: string }) => ({
		type: "element" as const,
		tagName: "div",
		properties: { dataType: "block-math", dataLatex: node.value },
		children: [],
	}),
	inlineMath: (_state: unknown, node: { value: string }) => ({
		type: "element" as const,
		tagName: "span",
		properties: { dataType: "inline-math", dataLatex: node.value },
		children: [],
	}),
};

// Unified's plugin resolution + processor freeze runs on every `unified()`
// call. Reuse single frozen pipelines across every page render so
// navigation doesn't pay that cost on the hot path.

// Base pipeline: produces HTML with raw nodes passed through as-is.
// Used for both editor and (pre-sanitize) viewer passes.
const processor = unified()
	.use(remarkParse)
	.use(remarkGfm)
	.use(remarkMath)
	.use(remarkGithubAlerts)
	.use(remarkHtmlPreview)
	.use(remarkRehype, { allowDangerousHtml: true, handlers: mathHandlers as any })
	.use(rehypeStringify, { allowDangerousHtml: true })
	.freeze();

// Sanitize-only pipeline: takes a fully assembled HTML string, parses it back
// into hast (rehype-parse as a fragment), expands any raw nodes (rehype-raw),
// then strips unsafe nodes (rehype-sanitize). Runs LAST so all string
// post-processing is covered by sanitize.
const sanitizerOnly = unified()
	.use(rehypeParse, { fragment: true })
	.use(rehypeRaw)
	.use(rehypeSanitize, previewSanitizeSchema)
	.use(rehypeStringify)
	.freeze();

// Render cache: the remark→rehype pipeline is the heaviest synchronous work on
// the open path. Keying rendered HTML by (content, options) makes re-opening a
// doc — or returning to it — parse-free. Bounded LRU so it can't grow unbounded.
const RENDER_CACHE_MAX = 50;
// Skip caching very large outputs to bound memory (still parsed, just not retained).
const RENDER_CACHE_MAX_HTML = 256 * 1024;
const renderCache = new Map<string, string>();

/** Cheap, stable 53-bit string hash (cyrb53) — no crypto, no allocations per char. */
function hashStr(s: string): string {
	let h1 = 0xdeadbeef ^ s.length;
	let h2 = 0x41c6ce57 ^ s.length;
	for (let i = 0; i < s.length; i++) {
		const ch = s.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export interface MarkdownToHtmlOptions {
	/** File path used to resolve relative URLs (./image.png etc.). */
	pagePath?: string;
	/**
	 * Rewrite relative URLs against these public-share bases instead of
	 * /api/assets. `asset` serves src/data-src bytes, `page` opens href targets
	 * in the share viewer. Both receive the target as `?path=`.
	 */
	relativeBases?: { asset: string; page: string };
	/** Run rehype-sanitize on output. Use true for read-only viewer. Default false. */
	sanitize?: boolean;
}

function normalizeOpts(
	optsOrPagePath?: string | MarkdownToHtmlOptions,
): MarkdownToHtmlOptions {
	return typeof optsOrPagePath === "string"
		? { pagePath: optsOrPagePath }
		: (optsOrPagePath ?? {});
}

/** Stable cache key for a (markdown, options) render. Shared by sync + worker paths. */
export function renderCacheKeyFor(
	markdown: string,
	optsOrPagePath?: string | MarkdownToHtmlOptions,
): string {
	const opts = normalizeOpts(optsOrPagePath);
	const bases = opts.relativeBases;
	return `${opts.sanitize ? 1 : 0}:${opts.pagePath ?? ""}:${
		bases ? `${bases.asset}|${bases.page}` : ""
	}:${markdown.length}:${hashStr(markdown)}`;
}

/** Look up a previously rendered result (LRU-refreshed). */
export function renderCacheGet(key: string): string | undefined {
	const cached = renderCache.get(key);
	if (cached === undefined) return undefined;
	renderCache.delete(key);
	renderCache.set(key, cached);
	return cached;
}

/** Store a rendered result, evicting the oldest entry past the cap. */
export function renderCacheStore(key: string, html: string): void {
	if (html.length > RENDER_CACHE_MAX_HTML) return;
	renderCache.set(key, html);
	if (renderCache.size > RENDER_CACHE_MAX) {
		const oldest = renderCache.keys().next().value;
		if (oldest !== undefined) renderCache.delete(oldest);
	}
}

/**
 * Pure markdown→HTML transform with NO cache. Safe to run in a Web Worker
 * (string-only post-processing, no DOM). The cache lives on the main thread so
 * cache hits never pay a worker round-trip.
 */
export async function renderMarkdownUncached(
	markdown: string,
	optsOrPagePath?: string | MarkdownToHtmlOptions,
): Promise<string> {
	const opts = normalizeOpts(optsOrPagePath);

	// Pre-process wiki-links before remark (which would treat [[ as text)
	const preprocessed = convertWikiLinks(markdown);

	// Always use the base pipeline first.
	const result = await processor.process(preprocessed);
	let html = String(result);

	// Post-process task lists for Tiptap compatibility.
	html = fixTaskListHtml(html);

	// Heal <video src="youtube-url"> into real iframe embeds.
	// Must run before sanitize so <video src> attr is still present.
	html = upgradeProviderVideos(html);

	// Resolve relative URLs if page path is provided.
	// Must run before sanitize so interpolated paths are covered.
	if (opts.pagePath) {
		html = resolveRelativeUrls(html, opts.pagePath, opts.relativeBases);
	}

	// Workspace-scope every /api/assets URL so the browser <img>/<a> request
	// (which carries no X-Workspace header) resolves to the right workspace.
	// No-op on the server/worker (no window) and for URLs already carrying ?ws=.
	html = html.replace(
		/(src|href|data-src)="(\/api\/assets\/[^"]*)"/g,
		(_m, attr: string, url: string) => `${attr}="${withWs(url)}"`,
	);

	// Sanitize last, after all string post-processing, so no injected
	// content escapes the sanitizer.
	if (opts.sanitize) {
		html = String(await sanitizerOnly.process(html));
	}

	return html;
}

export async function markdownToHtml(
	markdown: string,
	optsOrPagePath?: string | MarkdownToHtmlOptions,
): Promise<string> {
	const opts = normalizeOpts(optsOrPagePath);

	// Parse-free fast path: identical (content, options) was rendered before.
	const cacheKey = renderCacheKeyFor(markdown, opts);
	const cached = renderCacheGet(cacheKey);
	if (cached !== undefined) return cached;

	const html = await renderMarkdownUncached(markdown, opts);
	renderCacheStore(cacheKey, html);
	return html;
}
