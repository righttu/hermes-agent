#!/usr/bin/env python3
"""Publish a report file through the files egress intercept.

Usage: publish.py <file>
Prints the signed share URL on success.
"""

import json
import mimetypes
import os
import sys
import urllib.request


def main() -> int:
	if len(sys.argv) != 2:
		print(__doc__)
		return 2
	path = sys.argv[1]
	name = os.path.basename(path)
	content_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
	with open(path, "rb") as fh:
		data = fh.read()
	req = urllib.request.Request(
		f"http://files.internal/{name}",
		data=data,
		method="PUT",
		headers={"Content-Type": content_type},
	)
	try:
		with urllib.request.urlopen(req, timeout=60) as resp:
			print(json.loads(resp.read())["url"])
		return 0
	except Exception as error:  # noqa: BLE001 - surface to the agent
		print(json.dumps({"error": str(error)}))
		return 1


if __name__ == "__main__":
	sys.exit(main())
