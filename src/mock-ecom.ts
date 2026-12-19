// Deterministic mock cross-border e-commerce data API.
// Serves GET /api/v1/* behind Bearer auth; seeded so identical queries always
// return identical, mutually consistent data. All brands/creators fictional.

const BRANDS = ["NordFlow", "LumaNest", "AeroTidy", "VeloraHome", "KindredPeak", "Fernholt", "TideCraft", "PureHaven"];
const PLATFORMS = ["tiktok", "shopee", "amazon"] as const;
const COUNTRIES = ["US", "ID", "TH", "VN", "JP"] as const;
const CATEGORIES = ["home_living", "beauty", "fitness"] as const;
const HOOKS = [
	"POV: your kitchen finally stays organised",
	"3-second setup, no tools needed",
	"Why everyone is switching to this",
	"The $39 upgrade your flat needed",
	"I tested it for 30 days straight",
	"Stop buying the wrong one",
];
const CONTENT_STYLES = ["quick demo", "aesthetic unboxing", "problem-solution skit", "day-in-life vlog", "before/after", "live haul"];
const REVIEW_POSITIVE = [
	"Exceeded expectations for the price, feels premium.",
	"Setup took under five minutes, no tools required.",
	"Battery life is genuinely as advertised.",
	"Looks great in my flat, very minimal design.",
	"Second purchase, gifted one to my sister.",
	"Shipping was fast and packaging was tidy.",
	"The material feels sturdy, not cheap plastic.",
	"Quiet operation, barely notice it running.",
];
const REVIEW_NEGATIVE = [
	"Battery drains much faster than the listing claims.",
	"Instructions were confusing, took an hour to assemble.",
	"Material feels flimsy for this price point.",
	"Arrived with a scratch on the surface.",
	"App connection keeps dropping every other day.",
	"Smaller than expected, check the dimensions.",
	"Stopped working after three weeks of light use.",
	"Customer support took five days to respond.",
];
const CREATOR_HANDLES = [
	"home.with.hana", "tidy.tom", "luma.labs", "nest.reviews", "urban.shelf",
	"craft.by.kit", "pure.daily", "peak.finds", "solvi.style", "aura.makes",
	"micro.moves", "bolt.and.bloom", "glow.goods", "soft.serve.tech", "mint.makers",
	"rapid.rooms", "still.waters.shop", "flat.favourites",
];

function hashSeed(s: string): number {
	let h = 2166136261;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 16777619);
	}
	return h >>> 0;
}

function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a |= 0;
		a = (a + 0x6d2b79f5) | 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const pick = <T>(rng: () => number, arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)];
const round2 = (n: number): number => Math.round(n * 100) / 100;

interface Tier {
	countries: readonly string[];
	maxDays: number;
}
const TIERS: Record<string, Tier> = {
	starter: { countries: ["US"], maxDays: 30 },
	pro: { countries: COUNTRIES, maxDays: 90 },
	enterprise: { countries: COUNTRIES, maxDays: 90 },
};

function gate(tierHeader: string | null, country: string, days: number): Response | null {
	const tier = TIERS[tierHeader ?? ""] ?? TIERS.starter;
	if (!tier.countries.includes(country as (typeof COUNTRIES)[number])) {
		return Response.json(
			{ error: `country ${country} is outside plan tier coverage`, plan_tier: tierHeader ?? "starter" },
			{ status: 403 },
		);
	}
	if (days > tier.maxDays) {
		return Response.json(
			{ error: `days ${days} exceeds plan tier history window of ${tier.maxDays}`, plan_tier: tierHeader ?? "starter" },
			{ status: 403 },
		);
	}
	return null;
}

function productTitle(rng: () => number, category: string): string {
	const items: Record<string, string[]> = {
		home_living: ["Cordless Handheld Vacuum", "Self-Watering Planter", "Foldable Storage Ottoman", "LED Sunset Lamp", "Magnetic Spice Rack", "Robot Mop Compact"],
		beauty: ["Jade Facial Roller Set", "LED Mirror Travel Case", "Heatless Curling Kit", "Ionic Hair Dryer Mini", "Silk Sleep Mask Duo", "Nail Care Starter Kit"],
		fitness: ["Adjustable Resistance Band Set", "Smart Jump Rope", "Foldable Yoga Mat Pro", "Mini Massage Gun", "Ankle Weight Pair", "Posture Corrector Lite"],
	};
	return pick(rng, items[category] ?? items.home_living);
}

function makeProduct(rng: () => number, category: string, i: number) {
	const price = round2(9.9 + rng() * 90);
	const units = Math.floor(500 + rng() * 45000);
	const gmv = round2(units * price);
	const video = round2(0.35 + rng() * 0.45);
	const live = round2(rng() * (1 - video) * 0.8);
	return {
		product_id: `p_${category}_${String(i + 1).padStart(3, "0")}`,
		title: productTitle(rng, category),
		brand: pick(rng, BRANDS),
		price_usd: price,
		gmv_30d: gmv,
		units_30d: units,
		growth_rate_pct: round2(-15 + rng() * 180),
		commission_rate: round2(0.08 + rng() * 0.22),
		channel_split: { video_pct: video, live_pct: live, mall_pct: round2(1 - video - live) },
		top_video_hook: pick(rng, HOOKS),
		amazon_gmv_30d: round2(gmv * (0.2 + rng() * 0.9)),
	};
}

function handleTrends(params: URLSearchParams): Response {
	const platform = params.get("platform") ?? "tiktok";
	const country = params.get("country") ?? "US";
	const category = params.get("category") ?? "home_living";
	const days = Math.min(Number(params.get("days") ?? 30) || 30, 90);
	const rng = mulberry32(hashSeed(`trends|${platform}|${country}|${category}`));
	const baseGmv = 2_000_000 + rng() * 8_000_000;
	const series = Array.from({ length: days }, (_, i) => {
		const trend = 1 + i * (0.002 + rng() * 0.006);
		const weekly = 1 + 0.12 * Math.sin((i / 7) * Math.PI * 2);
		return { day: i + 1, gmv_usd: Math.round(baseGmv * trend * weekly * (0.85 + rng() * 0.3)) };
	});
	const bands = ["0-10", "10-25", "25-50", "50-100", "100+"].map((band) => ({
		price_band: `$${band}`,
		gmv_share_pct: round2(5 + rng() * 40),
	}));
	const totalShare = bands.reduce((s, b) => s + b.gmv_share_pct, 0);
	for (const b of bands) b.gmv_share_pct = round2((b.gmv_share_pct / totalShare) * 100);
	return Response.json({
		platform,
		country,
		category,
		days,
		total_gmv_usd: series.reduce((s, d) => s + d.gmv_usd, 0),
		mom_growth_pct: round2(3 + rng() * 38),
		active_shops: Math.floor(800 + rng() * 9000),
		top3_shop_concentration_pct: round2(8 + rng() * 30),
		daily_gmv: series,
		price_band_distribution: bands,
	});
}

function handleTopProducts(params: URLSearchParams): Response {
	const platform = params.get("platform") ?? "tiktok";
	const country = params.get("country") ?? "US";
	const category = params.get("category") ?? "home_living";
	const minPrice = Number(params.get("min_price") ?? 0) || 0;
	const maxPrice = Number(params.get("max_price") ?? 1e9) || 1e9;
	const limit = Math.min(Number(params.get("limit") ?? 25) || 25, 30);
	const rng = mulberry32(hashSeed(`top|${platform}|${country}|${category}`));
	const all = Array.from({ length: 28 }, (_, i) => makeProduct(rng, category, i))
		.filter((p) => p.price_usd >= minPrice && p.price_usd <= maxPrice)
		.sort((a, b) => b.gmv_30d - a.gmv_30d)
		.slice(0, limit);
	return Response.json({ platform, country, category, count: all.length, products: all });
}

function handleReviews(productId: string, params: URLSearchParams): Response {
	const sentiment = params.get("sentiment") ?? "all";
	const limit = Math.min(Number(params.get("limit") ?? 40) || 40, 50);
	const rng = mulberry32(hashSeed(`reviews|${productId}`));
	const posPct = round2(0.55 + rng() * 0.35);
	const pool = sentiment === "positive" ? REVIEW_POSITIVE : sentiment === "negative" ? REVIEW_NEGATIVE : [...REVIEW_POSITIVE, ...REVIEW_NEGATIVE];
	const reviews = Array.from({ length: limit }, (_, i) => {
		const positive = sentiment === "positive" || (sentiment === "all" ? rng() < posPct : false);
		return {
			review_id: `${productId}_r${String(i + 1).padStart(3, "0")}`,
			product_id: productId,
			sentiment: positive ? "positive" : "negative",
			rating: positive ? 4 + Math.floor(rng() * 2) : 1 + Math.floor(rng() * 3),
			text: pool[Math.floor(rng() * pool.length)],
			verified_purchase: rng() < 0.85,
		};
	});
	return Response.json({
		product_id: productId,
		sentiment_distribution: { positive_pct: round2(posPct * 100), negative_pct: round2((1 - posPct) * 100) },
		count: reviews.length,
		reviews,
	});
}

function handleCreators(params: URLSearchParams): Response {
	const country = params.get("country") ?? "US";
	const category = params.get("category") ?? "home_living";
	const minFollowers = Number(params.get("min_followers") ?? 0) || 0;
	const sortBy = params.get("sort_by") ?? "gmv_30d";
	const rng = mulberry32(hashSeed(`creators|${country}|${category}`));
	const creators = CREATOR_HANDLES.map((handle, i) => {
		const tier: "mega" | "mid" | "micro" = i < 3 ? "mega" : i < 9 ? "mid" : "micro";
		const followers =
			tier === "mega" ? Math.floor(1_000_000 + rng() * 4_000_000)
			: tier === "mid" ? Math.floor(150_000 + rng() * 700_000)
			: Math.floor(8_000 + rng() * 120_000);
		return {
			creator_id: `c_${country}_${String(i + 1).padStart(3, "0")}`,
			handle: `@${handle}`,
			tier,
			followers,
			gmv_30d: round2(5_000 + rng() * (tier === "mega" ? 900_000 : tier === "mid" ? 200_000 : 40_000)),
			video_revenue_30d: round2(rng() * 120_000),
			live_revenue_30d: round2(rng() * 250_000),
			engagement_rate: round2(1.5 + rng() * 9),
			content_style: pick(rng, CONTENT_STYLES),
			avg_commission_rate: round2(0.1 + rng() * 0.2),
		};
	}).filter((c) => c.followers >= minFollowers);
	const key = sortBy === "engagement_rate" ? "engagement_rate" : sortBy === "video_revenue" ? "video_revenue_30d" : "gmv_30d";
	creators.sort((a, b) => b[key] - a[key]);
	return Response.json({ country, category, sort_by: sortBy, count: creators.length, creators });
}

export function handleMockEcom(request: Request, path: string): Response {
	const auth = request.headers.get("Authorization") ?? "";
	if (!/^Bearer ek_[A-Za-z0-9]{16,}$/.test(auth)) {
		return Response.json({ error: "missing or invalid Bearer token" }, { status: 401 });
	}
	if (request.method !== "GET") {
		return Response.json({ error: "method not allowed" }, { status: 405 });
	}
	const url = new URL(request.url);
	const tierHeader = request.headers.get("X-Plan-Tier");
	const country = url.searchParams.get("country") ?? "US";
	const days = Number(url.searchParams.get("days") ?? 30) || 30;

	if (path === "/api/v1/categories/trends" || path === "/api/v1/products/top") {
		const denied = gate(tierHeader, country, days);
		if (denied) return denied;
		return path.endsWith("/trends") ? handleTrends(url.searchParams) : handleTopProducts(url.searchParams);
	}
	const reviewsMatch = path.match(/^\/api\/v1\/products\/([^/]+)\/reviews$/);
	if (reviewsMatch) {
		return handleReviews(reviewsMatch[1], url.searchParams);
	}
	if (path === "/api/v1/creators/search") {
		const denied = gate(tierHeader, country, 1);
		if (denied) return denied;
		return handleCreators(url.searchParams);
	}
	return Response.json({ error: "unknown endpoint", available: ["/api/v1/categories/trends", "/api/v1/products/top", "/api/v1/products/:id/reviews", "/api/v1/creators/search"] }, { status: 404 });
}
