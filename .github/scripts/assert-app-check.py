#!/usr/bin/env python3
"""Accept only CRM's deliberately hosted-only v1 compatibility refusals.

The pinned native checker validates the bundle and reports compatibility separately.
Only the two known hosted-only contracts below may be unsupported. Hosted
installation still needs to verify and admit the exact package.

Usage: assert-app-check.py [report.json]
"""
import json
import sys

HOSTED_ONLY = {"app-storage", "crm-customer-360"}
path = sys.argv[1] if len(sys.argv) > 1 else "/tmp/app-check.json"
try:
    report = json.load(open(path, encoding="utf-8"))
except (OSError, ValueError) as error:
    print(f"app check report is unreadable: {error}", file=sys.stderr)
    sys.exit(1)
if not isinstance(report, dict):
    print("app check report is not an object", file=sys.stderr)
    sys.exit(1)
if report.get("ok") is True:
    print("app check passed")
    sys.exit(0)

compatibility = report.get("compatibility") or {}
checks = compatibility.get("checks") or []
bad = [check for check in checks if check.get("ok") is not True]
refusal = report.get("refusal") or {}
message = refusal.get("message") or ""
digest = report.get("digest")
files = report.get("files")
if (
    len(bad) == len({check.get("contract") for check in bad})
    and "app-storage" in {check.get("contract") for check in bad}
    and all(
        check.get("kind") == "contract"
        and check.get("contract") in HOSTED_ONLY
        and check.get("required") == [1]
        and check.get("supported") == []
        for check in bad
    )
    and refusal.get("code") == "app_check_content"
    and any(
        compatibility.get("unmet")
        == f"app requires host contract '{check['contract']}' major 1 — this host supports none (unknown contract)"
        == message.removeprefix("app is not installable — ")
        for check in bad
    )
    and isinstance(digest, str)
    and digest.startswith("sha256:")
    and isinstance(files, list)
    and files
):
    print("CRM's hosted-only contracts are unsupported by the native checker; report is metadata only")
    sys.exit(0)
print("app check refused for an unaccepted reason: " + (message or repr(report)), file=sys.stderr)
sys.exit(1)
