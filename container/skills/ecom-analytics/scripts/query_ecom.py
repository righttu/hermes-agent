#!/usr/bin/env python3
"""Query the edge e-commerce data API via the egress intercept.

Usage: query_ecom.py <endpoint> key=value ...
  e.g. query_ecom.py products/top platform=tiktok country=US category=home_living

No credentials live in the container: the intercept injects the tenant's
API key and plan tier.
"""

import json
import sys
import urllib.parse
import urllib.request

BASE = "http://ecom.internal/api/v1"


def main() -> int:
	if len(sys.argv) < 2 or sys.argv[1] in {"-h", "--help"}:
		print(__doc__)
		return 2
	endpoint = sys.argv[1].lstrip("/")
	params = dict(arg.split("=", 1) for arg in sys.argv[2:] if "=" in arg)
	url = f"{BASE}/{endpoint}"
	if params:
		url += "?" + urllib.parse.urlencode(params)
	try:
		with urllib.request.urlopen(url, timeout=60) as resp:
			print(json.dumps(json.loads(resp.read()), indent=2, ensure_ascii=False))
		return 0
	except urllib.error.HTTPError as error:
		print(json.dumps({"error": f"HTTP {error.code}", "body": error.read().decode("utf-8", "replace")[:2000]}))
		return 1
	except Exception as error:  # noqa: BLE001 - surface to the agent
		print(json.dumps({"error": str(error)}))
		return 1


if __name__ == "__main__":
	sys.exit(main())
