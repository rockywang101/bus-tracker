"""重新產生 stops.js（925 往蘆洲的站牌與站間道路距離）。站牌有異動時執行：python3 update_stops.py"""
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


def road_meters_between(stops):
    """相鄰兩站之間沿著道路的公尺數（OpenStreetMap 路網，OSRM 公開服務）"""
    points = ";".join(f"{stop['longitude']},{stop['latitude']}" for stop in stops)
    request = urllib.request.Request(
        f"https://router.project-osrm.org/route/v1/driving/{points}?overview=false",
        headers={"User-Agent": "bus-tracker"},
    )
    legs = json.load(urllib.request.urlopen(request, timeout=60))["routes"][0]["legs"]
    return [round(leg["distance"]) for leg in legs]


routes = [route for route in load("GetRoute") if route["nameZh"] == ROUTE_NAME]
route_id = str(routes[0]["Id"])
stops = sorted(
    (stop for stop in load("GetStop") if str(stop["routeId"]) == route_id and stop["goBack"] == GO_BACK),
    key=lambda stop: stop["seqNo"],
)
target = next(stop for stop in stops if stop["nameZh"] == TARGET_STOP)
meters_to_next = road_meters_between(stops) + [0]  # 最後一站沒有下一站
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
            "metersToNext": meters,
        }
        for stop, meters in zip(stops, meters_to_next)
    ],
}
output = pathlib.Path(__file__).with_name("stops.js")
output.write_text("window.ROUTE = " + json.dumps(config, ensure_ascii=False, indent=1) + ";\n", encoding="utf-8")
print(f"{ROUTE_NAME} 往{config['destination']}：{len(stops)} 站，目標 {TARGET_STOP}")
