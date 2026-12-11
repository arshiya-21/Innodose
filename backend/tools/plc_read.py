"""Read tags from an Allen-Bradley SLC/MicroLogix PLC (pycomm3).
Usage: python plc_read.py '{"ip":"192.168.0.12","reads":[["N7:10","integer"],["B3:0/1","boolean"]]}'
Each read is [tag, type] with type = "boolean" (default) | "integer" | "float".
Prints one JSON line: {"ok":bool,"results":[{"tag":..,"value":..,"ok":..,"error":..}],"error":str|null}
"""
import json
import sys

from pycomm3 import SLCDriver


def convert(value, dtype):
    if value is None:
        return None
    if dtype == "integer":
        return int(value)
    if dtype == "float":
        return float(value)
    return 1 if value else 0  # boolean (default): shown as 1 / 0


def main():
    req = json.loads(sys.argv[1])
    out = {"ok": False, "results": [], "error": None}
    try:
        with SLCDriver(req["ip"]) as plc:
            for r in req["reads"]:
                tag = r[0]
                dtype = r[1] if len(r) > 1 else "boolean"
                t = plc.read(tag)
                err = getattr(t, "error", None)
                val = None if err else convert(getattr(t, "value", None), dtype)
                out["results"].append({"tag": tag, "value": val, "type": dtype, "ok": not err, "error": err})
        out["ok"] = all(r["ok"] for r in out["results"])
    except Exception as e:  # connection refused, bad tag, etc.
        out["error"] = str(e)
    print(json.dumps(out))


if __name__ == "__main__":
    main()
