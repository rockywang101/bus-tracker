"""重新產生 stops.js（925 往蘆洲的站牌）。站牌有異動時執行：python3 update_stops.py"""
import gzip
import json
import pathlib
import urllib.request

BASE_URL = "https://tcgbusfs.blob.core.windows.net/ntpcbus/"
ROUTE_NAME = "925"
GO_BACK = "0"  # 0：林口往蘆洲
TARGET_STOP = "厚德派出所"


def load(name):
    raw = urllib.request.urlopen(f"{BASE_URL}{name}.gz", timeout=60).read()
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    return json.loads(raw.decode("utf-8-sig"))["BusInfo"]


routes = [route for route in load("GetRoute") if route["nameZh"] == ROUTE_NAME]
route_id = str(routes[0]["Id"])
stops = sorted(
    (stop for stop in load("GetStop") if str(stop["routeId"]) == route_id and stop["goBack"] == GO_BACK),
    key=lambda stop: stop["seqNo"],
)
target = next(stop for stop in stops if stop["nameZh"] == TARGET_STOP)
config = {
    "routeName": ROUTE_NAME,
    "routeId": route_id,
    # 車輛資料用的是「附屬路線」代碼，一條路線會有好幾個
    "pathIds": sorted({str(route["pathAttributeId"]) for route in routes}),
    "goBack": GO_BACK,
    "destination": routes[0]["destinationZh"],
    "targetStopId": str(target["Id"]),
    "stops": [
        {
            "id": str(stop["Id"]),
            "seq": stop["seqNo"],
            "name": stop["nameZh"],
            "lat": float(stop["latitude"]),
            "lon": float(stop["longitude"]),
        }
        for stop in stops
    ],
}
output = pathlib.Path(__file__).with_name("stops.js")
output.write_text("window.ROUTE = " + json.dumps(config, ensure_ascii=False, indent=1) + ";\n", encoding="utf-8")
print(f"{ROUTE_NAME} 往{config['destination']}：{len(stops)} 站，目標 {TARGET_STOP}")
