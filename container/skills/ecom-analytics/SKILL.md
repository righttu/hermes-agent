---
name: ecom-analytics
description: Cross-border e-commerce analysis for sellers on TikTok Shop, Shopee and Amazon. Use for product opportunity discovery, competitor teardown, cross-platform comparison, negative-review insight mining, creator tiering/budgeting, and short-video or live-stream script generation. Always respect personal rules stored in user memory (brand positioning, target price band, custom SAB script format).
---

# E-commerce Analytics

Workflow for market/competitor questions. Data comes ONLY from the edge API —
never invent numbers.

## 1. Query the data API

Scripts live next to this SKILL.md. Call them with the shell tool:

```bash
python /root/.hermes/skills/ecom-analytics/scripts/query_ecom.py <endpoint> key=value ...
```

Endpoints (all under `/api/v1`):

- `categories/trends` — `platform` (tiktok|shopee|amazon), `country` (US|ID|TH|VN|JP), `category` (home_living|beauty|fitness), `days` (7|30|90)
- `products/top` — `platform`, `country`, `category`, `min_price`, `max_price`, `limit`
- `products/<product_id>/reviews` — `sentiment` (all|positive|negative), `limit`
- `creators/search` — `country`, `category`, `min_followers`, `sort_by` (gmv_30d|video_revenue|engagement_rate)

Product ids from `products/top` feed the `reviews` endpoint. Use several calls
for multi-step analysis (e.g. trends → top products → reviews of the top
competitor → creators).

## 2. Analyse

Use python (pandas is installed) to clean data, compute price-band stats and
top-brand concentration. Respect user memory rules: brand positioning, target
price band and the user's SAB tiered hook script format when they ask for
scripts.

## 3. Write ONE self-contained HTML report

Single `.html` file in `/tmp` with ECharts from CDN
(`https://cdn.jsdelivr.net/npm/echarts@5/dist/echarts.min.js`), containing:

- GMV trend line chart (daily series)
- price-band bar chart
- channel split pie chart (video / live / mall)
- key findings cards, competitor table, actionable recommendation list
- responsive layout readable on mobile and desktop

## 4. Publish

```bash
python /root/.hermes/skills/ecom-analytics/scripts/publish.py /tmp/<file>.html
```

It prints the share URL for your confirmation only. The system attaches the
real link to the final card, so you never have to copy it.

## 5. Final answer

Concise Chinese summary of findings only. Do NOT repeat the report URL in
your answer — the system attaches it for you.
